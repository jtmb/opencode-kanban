/**
 * Repository-contained boards: the local `.kanban/` snapshot.
 *
 * One board per project lives at `<repo>/.kanban/<board-key>.json`. This module
 * owns only the safe local primitive: resolving the real repository top level,
 * deriving an unambiguous file name, validating the board document, and the
 * atomic read and write. It never adopts repository data into a live board and
 * never seeds one: opening is read-only, and the caller opts in by calling
 * `read` or `write` itself.
 *
 * Safety rules:
 * - The repository root comes from `git rev-parse --show-toplevel`, run with an
 *   argument array (never a shell), and the caller's real path must be inside
 *   the resolved real root.
 * - `.kanban/` is fixed and the file name is derived from the whole board key
 *   (a readable slug plus its SHA-256), so two projects can never share a file.
 * - Every path component the plugin touches must be a plain directory or
 *   regular file. Symlinks and Windows reparse points are refused, never
 *   followed, and a file opened for reading is verified against the entry that
 *   was inspected.
 * - Opening requires an existing ignore rule. Only an explicit prepareExclude
 *   call may append the root rule to this checkout's Git-local exclude file.
 * - Reads and writes share the board codec and the sync board size limit.
 * - A write goes to a unique temporary file in the same directory and is
 *   renamed over the target; a failure removes the temporary file and leaves
 *   the previous board untouched.
 */
import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import * as defaultFs from "node:fs/promises"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { BOARD_VERSION, decodeBoard, encodeBoard, type Board } from "../model"
import { MAX_REMOTE_BYTES } from "./github"

export const KANBAN_DIR = ".kanban"
/** A repository board may never be larger than a board the sync envelope accepts. */
export const MAX_BOARD_BYTES = MAX_REMOTE_BYTES
const MAX_KEY_LENGTH = 4096
const SLUG_MAX = 40
const READ_BLOCK = 64 * 1024

export type RepoLocalErrorCode =
  | "unsafe_key"
  | "caller_missing"
  | "git_unavailable"
  | "not_a_repository"
  | "outside_repository"
  | "not_ignored"
  | "unsafe_path"
  | "oversize"
  | "corrupt"
  | "unsafe_board"
  | "io"

const messages: Record<RepoLocalErrorCode, string> = {
  unsafe_key: "The board key cannot name a repository board file.",
  caller_missing: "The project directory does not exist.",
  git_unavailable: "Git is not available, so the repository root cannot be verified.",
  not_a_repository: "The project directory is not inside a Git working tree.",
  outside_repository: "The project directory is outside the Git repository that contains it.",
  not_ignored: "Git must ignore the repository's .kanban/ directory and board file.",
  unsafe_path: "The checkout, Git metadata or .kanban/ path is unsafe for repository boards.",
  oversize: "The repository board is larger than the board size limit.",
  corrupt: "The repository board is not a readable board document.",
  unsafe_board: "The board cannot be written as a safe repository board document.",
  io: "The repository board could not be read or written.",
}

export class RepoLocalError extends Error {
  constructor(readonly code: RepoLocalErrorCode, options?: { cause?: unknown }) {
    super(messages[code], options)
    this.name = "RepoLocalError"
  }
}

export type GitResult = { code: number; stdout: string; stderr: string }
/** Injected by tests; the default runs the real Git executable without a shell. */
export type GitRunner = (args: readonly string[], cwd: string) => Promise<GitResult>

/**
 * A failed Git launch: a timeout or a killed process is an I/O failure, while a
 * missing or unexecutable Git means the check itself cannot run.
 */
export function gitFailure(error: unknown): RepoLocalError {
  const failed = error as { code?: number | string | null; killed?: boolean; signal?: string | null } | null
  if (failed?.killed || failed?.signal) return new RepoLocalError("io", { cause: error })
  const code = failed?.code
  return new RepoLocalError(code === "ENOENT" || code === "EACCES" ? "git_unavailable" : "io", { cause: error })
}

export const runGit: GitRunner = (args, cwd) => new Promise((resolve, reject) => {
  execFile("git", [...args], {
    cwd, windowsHide: true, timeout: 15_000, maxBuffer: 1024 * 1024, encoding: "utf8",
  }, (error, stdout, stderr) => {
    const code = (error as (Error & { code?: number | string | null }) | null)?.code
    // A number is Git's own exit status. Anything else (timeout, signal, spawn
    // failure, output cap) is a failure to run, never a repository answer.
    if (error && typeof code !== "number") {
      reject(gitFailure(error))
      return
    }
    resolve({
      code: typeof code === "number" ? code : 0,
      stdout: String(stdout ?? ""),
      stderr: String(stderr ?? ""),
    })
  })
})

export type RepoLocalFileSystem = Pick<typeof defaultFs,
  "lstat" | "realpath" | "mkdir" | "open" | "rename" | "rm">

export type RepoLocalOptions = {
  /** The caller's project directory; it must be inside the Git working tree. */
  cwd: string
  /** Stable per-project key. Different keys always produce different files. */
  boardKey: string
  /** Tests may lower the size limit; it can never be raised above the sync limit. */
  maxBytes?: number
  git?: GitRunner
  fs?: RepoLocalFileSystem
}

export type RepoLocalRead =
  | { state: "absent" }
  | { state: "board"; board: Board; bytes: number }
  | { state: "invalid"; code: "oversize" | "corrupt"; message: string }

export type RepoLocalSnapshot = {
  /** The real Git working-tree top level. */
  readonly root: string
  /** `<root>/.kanban`, never created by opening. */
  readonly directory: string
  /** The one board file for this key. */
  readonly file: string
  /** Read the repository board without adopting it into any local state. */
  read(): Promise<RepoLocalRead>
  /** Replace the repository board atomically. `.kanban/` is created only here. */
  write(board: Board): Promise<{ bytes: number }>
}
/*
 * Writer contract: read and write calls are serialized inside one snapshot
 * instance, in call order. This is not a cross-process lock. Two snapshots or
 * two processes writing the same board replace each other whole (the last
 * rename wins) but can never produce a partial file; a process that needs a
 * read-modify-write must keep one authoritative writer and share the snapshot.
 * The threat model is an untrusted repository layout (links, reparse points,
 * odd file types), not a local attacker racing the directory between checks.
 */

const isCode = (error: unknown, code: string) => (error as NodeJS.ErrnoException | undefined)?.code === code
const ioError = (error: unknown) => new RepoLocalError("io", { cause: error })

/**
 * A readable slug plus the full SHA-256 of the key. The slug makes the file
 * recognisable; the hash keeps distinct projects separate even when their
 * slugs collide. The result is always one plain file name.
 */
export function boardFileName(boardKey: string): string {
  if (typeof boardKey !== "string" || !boardKey.trim() || boardKey.length > MAX_KEY_LENGTH ||
      /[\x00-\x1f\x7f]/.test(boardKey) || /[\uD800-\uDFFF]/u.test(boardKey)) {
    throw new RepoLocalError("unsafe_key")
  }
  const ascii = boardKey.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
  const slug = ascii.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, SLUG_MAX).replace(/-+$/, "") || "board"
  const digest = createHash("sha256").update(boardKey, "utf8").digest("hex")
  return `${slug}-${digest}.json`
}

/** Containment on the platform's path rules, including case-insensitive Windows drives. */
export function isInside(root: string, candidate: string, platform: NodeJS.Platform = process.platform): boolean {
  const paths = platform === "win32" ? path.win32 : path.posix
  const relative = paths.relative(paths.resolve(root), paths.resolve(candidate))
  return relative === "" || (!paths.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${paths.sep}`))
}

/** Git prints one absolute path. CRLF is accepted; anything ambiguous is refused. */
export function parseGitTopLevel(stdout: string, platform: NodeJS.Platform = process.platform): string {
  const raw = stdout.replace(/\r?\n$/, "")
  const paths = platform === "win32" ? path.win32 : path.posix
  if (!paths.isAbsolute(raw) || /[\0\r\n]/.test(raw)) throw new RepoLocalError("not_a_repository")
  return paths.normalize(raw)
}

async function plainDirectory(fs: RepoLocalFileSystem, target: string, allowMissing: boolean) {
  let info
  try {
    info = await fs.lstat(target)
  } catch (error) {
    if (allowMissing && isCode(error, "ENOENT")) return undefined
    throw ioError(error)
  }
  if (info.isSymbolicLink() || !info.isDirectory()) throw new RepoLocalError("unsafe_path")
  return info
}

async function plainFile(fs: RepoLocalFileSystem, target: string) {
  let info
  try {
    info = await fs.lstat(target)
  } catch (error) {
    if (isCode(error, "ENOENT")) return undefined
    throw ioError(error)
  }
  if (info.isSymbolicLink() || !info.isFile()) throw new RepoLocalError("unsafe_path")
  return info
}

async function realDirectory(fs: RepoLocalFileSystem, target: string, code: RepoLocalErrorCode): Promise<string> {
  let real: string
  try {
    real = await fs.realpath(target)
  } catch (error) {
    if (isCode(error, "ENOENT") || isCode(error, "ENOTDIR")) throw new RepoLocalError(code, { cause: error })
    throw ioError(error)
  }
  const info = await fs.lstat(real)
  if (info.isSymbolicLink() || !info.isDirectory()) throw new RepoLocalError(code)
  return real
}

const boardDocument = (value: unknown): value is Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const board = value as Record<string, unknown>
  return board.version === BOARD_VERSION && Array.isArray(board.columns) && board.columns.length > 0 &&
    ["customFieldDefs", "cards", "comments", "activity", "links", "notifications"].every((key) => Array.isArray(board[key]))
}

const oversize = (): RepoLocalRead =>
  ({ state: "invalid", code: "oversize", message: messages.oversize })
const corrupt = (message: string): RepoLocalRead =>
  ({ state: "invalid", code: "corrupt", message })

function decodeSnapshot(bytes: Buffer, size: number): RepoLocalRead {
  let text: string
  // A board is UTF-8 JSON. Invalid bytes are corrupt, never silently repaired
  // into replacement characters.
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes) } catch { return corrupt(messages.corrupt) }
  let value: unknown
  try { value = JSON.parse(text) } catch { return corrupt(messages.corrupt) }
  if (!boardDocument(value)) return corrupt(messages.corrupt)
  const decoded = decodeBoard(text)
  if (decoded.error) return corrupt(decoded.error)
  return { state: "board", board: decoded.board, bytes: size }
}

async function readSnapshot(fs: RepoLocalFileSystem, root: string, directory: string, file: string, maxBytes: number): Promise<RepoLocalRead> {
  await plainDirectory(fs, root, false)
  if (!(await plainDirectory(fs, directory, true))) return { state: "absent" }
  const before = await plainFile(fs, file)
  if (!before) return { state: "absent" }
  if (before.nlink !== 1) throw new RepoLocalError("unsafe_path")
  if (before.size > maxBytes) return oversize()
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
  let handle
  try {
    handle = await fs.open(file, flags)
  } catch (error) {
    if (isCode(error, "ENOENT")) return { state: "absent" }
    if (isCode(error, "ELOOP")) throw new RepoLocalError("unsafe_path", { cause: error })
    throw ioError(error)
  }
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || opened.nlink !== 1 ||
        (before.ino !== 0 && opened.ino !== 0 && (before.dev !== opened.dev || before.ino !== opened.ino))) {
      throw new RepoLocalError("unsafe_path")
    }
    if (opened.size > maxBytes) return oversize()
    const chunks: Buffer[] = []
    let total = 0
    while (total <= maxBytes) {
      const size = Math.min(READ_BLOCK, maxBytes + 1 - total)
      if (size <= 0) break
      const buffer = Buffer.alloc(size)
      const { bytesRead } = await handle.read(buffer, 0, size, total)
      if (!bytesRead) break
      chunks.push(buffer.subarray(0, bytesRead))
      total += bytesRead
    }
    if (total > maxBytes) return oversize()
    return decodeSnapshot(Buffer.concat(chunks, total), total)
  } catch (error) {
    if (error instanceof RepoLocalError) throw error
    throw ioError(error)
  } finally {
    await handle.close().catch(() => {})
  }
}

async function syncDirectory(fs: RepoLocalFileSystem, directory: string) {
  // Windows cannot open a directory for fsync; the rename is still atomic there.
  if (process.platform === "win32") return
  let handle
  try {
    handle = await fs.open(directory, "r")
    await handle.sync()
  } catch {
    // Durability is best-effort; the rename already made the board visible.
  } finally {
    if (handle) await handle.close().catch(() => {})
  }
}

// A Windows virus scanner or another writer can hold the target briefly.
// The retry is bounded and only for lock codes, aligned with `identity.ts`.
const LOCK_CODES = new Set(["EPERM", "EBUSY", "EACCES"])
const RENAME_ATTEMPTS = 10

async function renameIntoPlace(fs: RepoLocalFileSystem, from: string, to: string, verify: () => Promise<void>) {
  for (let attempt = 0; ; attempt++) {
    await verify()
    try {
      await fs.rename(from, to)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code ?? ""
      if (!LOCK_CODES.has(code) || attempt >= RENAME_ATTEMPTS - 1) throw error
      await delay(Math.min(25 * (attempt + 1), 100))
    }
  }
}

async function writeSnapshot(fs: RepoLocalFileSystem, root: string, directory: string, file: string, board: Board, maxBytes: number,
  verifyIgnored: () => Promise<void>) {
  let text: string
  try { text = encodeBoard(board) } catch (error) { throw new RepoLocalError("unsafe_board", { cause: error }) }
  const bytes = Buffer.byteLength(text, "utf8")
  if (bytes > maxBytes) throw new RepoLocalError("oversize")
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { throw new RepoLocalError("unsafe_board") }
  if (!boardDocument(parsed) || decodeBoard(text).error) throw new RepoLocalError("unsafe_board")

  await plainDirectory(fs, root, false)
  if (!(await plainDirectory(fs, directory, true))) {
    try {
      await fs.mkdir(directory, { mode: 0o700 })
    } catch (error) {
      if (!isCode(error, "EEXIST")) throw ioError(error)
    }
    await plainDirectory(fs, directory, false)
  }
  await plainFile(fs, file)

  const temporary = path.join(directory, `.${path.basename(file)}.${randomUUID()}.tmp`)
  await verifyIgnored()
  let handle
  let renamed = false
  try {
    handle = await fs.open(temporary, "wx", 0o600)
    await handle.writeFile(text, "utf8")
    await handle.sync()
    await handle.close()
    handle = undefined
    // Re-check the directory and target immediately before the rename; a link
    // swapped in during the write is refused instead of being replaced.
    await renameIntoPlace(fs, temporary, file, async () => {
      await verifyIgnored()
      await plainDirectory(fs, directory, false)
      await plainFile(fs, file)
    })
    renamed = true
  } catch (error) {
    if (error instanceof RepoLocalError) throw error
    throw ioError(error)
  } finally {
    if (handle) await handle.close().catch(() => {})
    if (!renamed) await fs.rm(temporary, { force: true }).catch(() => {})
  }
  await syncDirectory(fs, directory)
  return { bytes }
}

async function singleFile(target: string) {
  const entry = await plainFile(defaultFs, target)
  if (entry && entry.nlink !== 1) throw new RepoLocalError("unsafe_path")
  return entry
}

async function excludePaths(root: string) {
  const git = path.join(root, ".git")
  const info = path.join(git, "info")
  const exclude = path.join(info, "exclude")
  await plainDirectory(defaultFs, root, false)
  if (!(await plainDirectory(defaultFs, git, true))) throw new RepoLocalError("not_a_repository")
  if (await singleFile(path.join(git, "commondir"))) throw new RepoLocalError("unsafe_path")
  for (const name of ["config", "HEAD", "index"]) await singleFile(path.join(git, name))
  if (await singleFile(path.join(git, "index.lock"))) throw new RepoLocalError("io")
  const ignore = await singleFile(path.join(root, ".gitignore"))
  const hasInfo = !!await plainDirectory(defaultFs, info, true)
  const entry = hasInfo ? await singleFile(exclude) : undefined
  return { git, info, hasInfo, exclude, entry, ignore, lock: `${exclude}.lock` }
}

/** Only the exact checkout can opt in. Never let Git redirect the edit to
 * another worktree, a shared metadata directory or an alternate index. */
export async function inspectCheckout(cwd: string, boardKey: string): Promise<{ root: string; needsExclude: boolean }> {
  boardFileName(boardKey)
  if (!path.isAbsolute(cwd) || /[\0\r\n]/.test(cwd) ||
      ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"].some(key => process.env[key] !== undefined)) {
    throw new RepoLocalError("unsafe_path")
  }
  const root = await realDirectory(defaultFs, cwd, "caller_missing")
  if (path.relative(root, cwd)) throw new RepoLocalError("unsafe_path")
  return checkCheckout(root, boardKey, false)
}

async function requirePrivateExclude(git: string) {
  // The main checkout has a real .git directory even when other worktrees
  // share its info/exclude. Even stale or empty metadata is ambiguous.
  if (await plainDirectory(defaultFs, path.join(git, "worktrees"), true)) throw new RepoLocalError("unsafe_path")
}

async function ruleText(file: string, entry: Awaited<ReturnType<typeof singleFile>>) {
  if (!entry) return ""
  const handle = await defaultFs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const opened = await handle.stat()
    if (opened.dev !== entry.dev || opened.ino !== entry.ino || opened.nlink !== 1 || !opened.isFile() ||
        opened.size > 1024 * 1024) throw new RepoLocalError("unsafe_path")
    const bytes = Buffer.alloc(opened.size)
    if ((await handle.read(bytes, 0, bytes.length, 0)).bytesRead !== bytes.length) throw new RepoLocalError("io")
    return bytes.toString().replace(/^\uFEFF/, "")
  } finally {
    await handle.close()
  }
}

function possibleDirectoryOverride(line: string) {
  // check-ignore can omit directory-only negations when the directory
  // doesn't exist. Only rule them out when the literal prefix cannot match.
  if (!line.startsWith("!") || !line.trimEnd().endsWith("/")) return false
  const pattern = line.trimEnd().slice(1, -1).replace(/^\//, "").toLowerCase()
  const special = pattern.search(/[\\*?[]/)
  return special < 0 ? pattern === KANBAN_DIR : KANBAN_DIR.startsWith(pattern.slice(0, special))
}

async function checkCheckout(root: string, boardKey: string, locked: boolean) {
  const name = boardFileName(boardKey)
  const { git, lock, ignore, exclude, entry } = await excludePaths(root)
  if (!locked && await singleFile(lock)) throw new RepoLocalError("io")
  const directory = path.join(root, KANBAN_DIR)
  const existing = await plainDirectory(defaultFs, directory, true)
  if (existing) await singleFile(path.join(directory, name))

  const layout = await runGit(["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"], root)
  if (layout.code !== 0) throw new RepoLocalError("not_a_repository")
  const lines = layout.stdout.replace(/\r?\n$/, "").split(/\r?\n/)
  if (layout.stderr || lines.length !== 3 ||
      [root, git, git].some((expected, i) => path.relative(expected, parseGitTopLevel(lines[i]!)))) {
    throw new RepoLocalError("unsafe_path")
  }
  const tracked = await runGit(["ls-files", "--cached", "-z", "--", KANBAN_DIR], root)
  if (tracked.code !== 0 || tracked.stderr) throw new RepoLocalError("io")
  if (tracked.stdout) throw new RepoLocalError("unsafe_path")
  try {
    await openRepoLocal({ cwd: root, boardKey })
    return { root, needsExclude: false }
  } catch (error) {
    if (!(error instanceof RepoLocalError) || error.code !== "not_ignored") throw error
    if (existing) throw new RepoLocalError("unsafe_path")
  }
  await requirePrivateExclude(git)
  const match = await runGit(["check-ignore", "-v", "--no-index", "--", KANBAN_DIR, `${KANBAN_DIR}/${name}`], root)
  if (match.stderr || (match.code !== 0 && match.code !== 1)) throw new RepoLocalError("io")
  if (/^\.gitignore:\d+:!/m.test(match.stdout) ||
      (await ruleText(path.join(root, ".gitignore"), ignore)).split("\n").some(possibleDirectoryOverride) ||
      /^\/\.kanban\/ *\r?$/m.test(await ruleText(exclude, entry))) {
    throw new RepoLocalError("not_ignored")
  }
  return { root, needsExclude: true }
}

/** Desktop calls this only after consent. Append through a checked handle:
 * never truncate, re-encode or replace the user's file, even on failure. */
export async function prepareExclude(cwd: string, boardKey: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  const { root, needsExclude } = await inspectCheckout(cwd, boardKey)
  signal.throwIfAborted()
  if (!needsExclude) return
  try {
    const paths = await excludePaths(root)
    await requirePrivateExclude(paths.git)
    signal.throwIfAborted()
    if (!paths.hasInfo) await defaultFs.mkdir(paths.info, { mode: 0o700 })
    await plainDirectory(defaultFs, paths.info, false)
    signal.throwIfAborted()
    const lock = await defaultFs.open(paths.lock, "wx", 0o600)
    try {
      const owner = await lock.stat()
      if (!(await checkCheckout(root, boardKey, true)).needsExclude) return
      const { entry, exclude } = await excludePaths(root)
      if (await plainDirectory(defaultFs, path.join(root, KANBAN_DIR), true)) throw new RepoLocalError("unsafe_path")
      const held = await singleFile(paths.lock)
      if (!held || held.dev !== owner.dev || held.ino !== owner.ino) throw new RepoLocalError("io")
      await requirePrivateExclude(paths.git)
      const flags = constants.O_RDWR | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0) |
        (entry ? 0 : constants.O_CREAT | constants.O_EXCL)
      signal.throwIfAborted()
      const file = await defaultFs.open(exclude, flags, 0o600)
      try {
        const opened = await file.stat()
        if (!opened.isFile() || opened.nlink !== 1 ||
            (entry && (opened.dev !== entry.dev || opened.ino !== entry.ino || opened.size !== entry.size))) {
          throw new RepoLocalError("unsafe_path")
        }
        const last = Buffer.alloc(1)
        if (opened.size && (await file.read(last, 0, 1, opened.size - 1)).bytesRead !== 1) throw new RepoLocalError("io")
        const prefix = opened.size && last[0] !== 10 ? "\n" : ""
        const current = await singleFile(exclude)
        if (!current || current.dev !== opened.dev || current.ino !== opened.ino || current.size !== opened.size) {
          throw new RepoLocalError("io")
        }
        signal.throwIfAborted()
        await file.writeFile(`${prefix}/${KANBAN_DIR}/\n`)
        await file.sync()
      } finally {
        await file.close()
      }
      await openRepoLocal({ cwd: root, boardKey })
    } finally {
      try {
        const owner = await lock.stat()
        const held = await singleFile(paths.lock)
        if (held && held.dev === owner.dev && held.ino === owner.ino) await defaultFs.unlink(paths.lock)
      } finally {
        await lock.close()
      }
    }
  } catch (error) {
    if (signal.aborted || error instanceof RepoLocalError) throw error
    throw ioError(error)
  }
}

/** Open one project's repository board. Nothing is created or adopted on open. */
export async function openRepoLocal(options: RepoLocalOptions): Promise<RepoLocalSnapshot> {
  const fs = options.fs ?? defaultFs
  const git = options.git ?? runGit
  const maxBytes = options.maxBytes === undefined
    ? MAX_BOARD_BYTES
    : !Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1
      ? (() => { throw new RangeError("maxBytes must be a positive safe integer") })()
      : Math.min(options.maxBytes, MAX_BOARD_BYTES)
  const name = boardFileName(options.boardKey)
  const caller = await realDirectory(fs, path.resolve(options.cwd), "caller_missing")

  const top = await git(["rev-parse", "--show-toplevel"], caller)
  if (top.code !== 0) throw new RepoLocalError("not_a_repository")
  const root = await realDirectory(fs, path.resolve(caller, parseGitTopLevel(top.stdout)), "not_a_repository")
  if (!isInside(root, caller)) throw new RepoLocalError("outside_repository")

  const directory = path.join(root, KANBAN_DIR)
  const file = path.join(directory, name)
  // Inspect the existing path before asking Git about it: check-ignore refuses
  // a pathspec beyond a symbolic link, and a link must be our explicit refusal.
  await plainDirectory(fs, root, false)
  if (await plainDirectory(fs, directory, true)) await plainFile(fs, file)

  const ignored = async (target: string) => {
    const result = await git(["check-ignore", "-q", "--", target], root)
    if (result.code === 0) return true
    if (result.code === 1) return false
    throw new RepoLocalError("io")
  }
  // Both the directory and the exact file must be ignored, so a narrower
  // pattern can never leave this board committable.
  const verifyIgnored = async () => {
    if (!(await ignored(`${KANBAN_DIR}/`)) || !(await ignored(`${KANBAN_DIR}/${name}`))) {
      throw new RepoLocalError("not_ignored")
    }
  }
  await verifyIgnored()

  let queue: Promise<unknown> = Promise.resolve()
  const exclusive = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.catch(() => {}).then(run)
    queue = next
    return next
  }
  return {
    root,
    directory,
    file,
    read: () => exclusive(() => readSnapshot(fs, root, directory, file, maxBytes)),
    write: (board) => exclusive(() => writeSnapshot(fs, root, directory, file, board, maxBytes, verifyIgnored)),
  }
}
