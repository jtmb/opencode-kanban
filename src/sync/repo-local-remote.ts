/**
 * Repo-local remote boundary for `.kanban/` persistence. The rules below
 * describe repoLocalTransport. The separate movedLayoutTransport shares its
 * path mapper but uses ordinary main and verifies an existing registration;
 * it carries a private moved identity for the worker registry, never the
 * repository-local scope read by `repoLocalScope`.
 *
 * This module decorates an existing `GitHubTransport`; it never touches the Git
 * working tree, never creates a branch and never configures a live target. The
 * caller must already have approved one numeric repository identity and the
 * dedicated `kanban/data` branch. Everything the Kanban layout addresses
 * (`boards/...`, `receipts/...` and the legacy `board.json`) is forwarded under
 * the fixed `.kanban/` namespace, and nothing else is.
 *
 * Refusals happen before forwarding: a different repository, a code/default
 * branch, a traversing path, or an unrelated logical path never reaches the
 * wrapped transport. Writes additionally re-read repository metadata and fail
 * closed unless the repository is private and `kanban/data` is not its default
 * branch. The expected-head compare-and-set guard is preserved: the commit
 * request keeps its exact `expectedHead`, and a returned head must be a new
 * commit ID.
 *
 * Documented limitations:
 * - `locate` and `createBackupBranch` are intentionally absent. The target is
 *   already approved, and this boundary never discovers repositories or creates
 *   branches/backups.
 * - `list` is present only when the wrapped transport offers it. Entries must
 *   live below `.kanban/` and below the requested logical directory; anything
 *   else is refused rather than filtered. Directory paths are limited to
 *   `boards`, `boards/archive`, `receipts` and one receipt fingerprint.
 * - Reads check the exact approved branch string but do not fetch repository
 *   metadata; only writes re-check privacy and the default branch.
 * - `board.json` is the supported legacy single-document path. Any other
 *   legacy path must be translated by the caller or is unsupported.
 */
import { GitHubError, type CommitRequest, type GitHubTransport } from "./github"
import { entryById, INDEX_PATH, parseIndex } from "./layout"
import { fingerprint } from "./projection"

export const KANBAN_ROOT = ".kanban"
export const KANBAN_DATA_BRANCH = "kanban/data"

/** The identity the caller approved. `id` is GitHub's numeric repository ID. */
export type RepoIdentity = { id: string; nameWithOwner: string }

/** The immutable approved scope of one wrapped transport. */
export type RepoLocalScope = {
  readonly repo: RepoIdentity
  readonly branch: string
  /** The default branch the target declared, when it declared one. */
  readonly defaultBranch?: string
}

// Module-private. Only `repoLocalTransport` writes it, and it is never exposed:
// a caller can ask about an exact object but cannot register one.
const scopes = new WeakMap<object, RepoLocalScope>()

/**
 * Read-only verification of an already-wrapped transport: the approved
 * repository identity and dedicated branch for the exact object returned by
 * `repoLocalTransport`, or undefined for anything else. There is no way to
 * register a transport through this function.
 */
export function repoLocalScope(transport: object): RepoLocalScope | undefined {
  const scope = scopes.get(transport)
  if (!scope) return undefined
  return Object.freeze({
    repo: Object.freeze({ ...scope.repo }),
    branch: scope.branch,
    ...(scope.defaultBranch !== undefined && { defaultBranch: scope.defaultBranch }),
  })
}

/** The immutable approved identity of one moved-layout transport. */
export type MovedLayoutScope = {
  readonly repo: RepoIdentity
  readonly branch: "main"
  readonly boardId: string
  readonly migrationCommit: string
}

// Separate from `scopes`: a moved transport is on ordinary main and must never
// be mistaken for the repository-local checkout authority.
const movedScopes = new WeakMap<object, MovedLayoutScope>()

/**
 * Read-only verification of an already-wrapped moved-layout transport: the
 * approved repository, branch, board and migration commit for the exact object
 * returned by `movedLayoutTransport`, or undefined for anything else. It never
 * grants the repository-local branch exception.
 */
export function movedLayoutScope(transport: object): MovedLayoutScope | undefined {
  const scope = movedScopes.get(transport)
  if (!scope) return undefined
  return Object.freeze({
    repo: Object.freeze({ ...scope.repo }),
    branch: scope.branch,
    boardId: scope.boardId,
    migrationCommit: scope.migrationCommit,
  })
}

export type RepoLocalTarget = {
  /** Existing transport to decorate. It is never replaced or reconfigured. */
  transport: GitHubTransport
  /** Approved repository identity. */
  repo: RepoIdentity
  /** Dedicated data branch. Must be exactly `kanban/data`. */
  branch: string
  /** Optional already-known default branch; it must not be the data branch. */
  defaultBranch?: string
}

/** What a logical path addresses in the Kanban layout. */
export type KanbanPathKind = "manifest" | "board" | "archive" | "receipt" | "legacy"

const numericId = /^[1-9]\d*$/
const repoName = /^[a-z0-9]+(?:-[a-z0-9]+)*\/(?!\.{1,2}$)[a-z0-9_.-]+$/i
const oid = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{40}$/.test(value)

const SLUG = "[a-z0-9]+(?:-[a-z0-9]+)*"
const STAMP = "\\d{4}-\\d\\d-\\d\\dT\\d\\d-\\d\\d-\\d\\d\\.\\d{3}Z"
const INDEX_FILE = /^boards\/index\.json$/
const BOARD_FILE = new RegExp(`^boards/(${SLUG})\\.json$`)
const ARCHIVE_FILE = new RegExp(`^boards/archive/(${SLUG})-${STAMP}\\.json$`)
const RECEIPT_FILE = /^receipts\/([a-z0-9][a-z0-9_-]{0,127})\/epoch-([1-9]\d*)\.json$/i
const LEGACY_FILE = /^board\.json$/
const RECEIPT_DIR = /^receipts\/([a-z0-9][a-z0-9_-]{0,127})$/i

/** A relative Git path with no empty, dot or dot-dot segment. */
function safeRelative(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024) return false
  if (value.startsWith("/") || value.includes("\\") || /[\x00-\x1f\x7f]/.test(value)) return false
  return value.split("/").every((part) => part.length > 0 && part !== "." && part !== "..")
}

/**
 * Classify a namespace-free Kanban logical path. Anything else is `undefined`,
 * including paths that already carry `.kanban/`, traversal, and files outside
 * the board/manifest/receipt layout.
 */
export function kanbanPathKind(path: string): KanbanPathKind | undefined {
  if (!safeRelative(path)) return undefined
  if (INDEX_FILE.test(path)) return "manifest"
  const board = BOARD_FILE.exec(path)
  if (board) return board[1] === "index" || board[1] === "archive" ? undefined : "board"
  if (ARCHIVE_FILE.test(path)) return "archive"
  if (RECEIPT_FILE.test(path)) return "receipt"
  if (LEGACY_FILE.test(path)) return "legacy"
  return undefined
}

/** Translate one logical Kanban file path into its fixed `.kanban/` location. */
export function repoLocalPath(path: string): string {
  if (kanbanPathKind(path) === undefined) throw new GitHubError("unsafe")
  return `${KANBAN_ROOT}/${path}`
}

/** Directory paths that may be listed through the boundary. */
export function isKanbanDirectory(path: string): boolean {
  if (!safeRelative(path)) return false
  return path === "boards" || path === "boards/archive" || path === "receipts" || RECEIPT_DIR.test(path)
}

/** Translate one logical Kanban directory into its fixed `.kanban/` location. */
export function repoLocalDirectory(path: string): string {
  if (!isKanbanDirectory(path)) throw new GitHubError("unsafe")
  return `${KANBAN_ROOT}/${path}`
}

/**
 * Decorate `target.transport` so that only the approved repository, branch and
 * `.kanban/` namespace can cross the boundary.
 */
export function repoLocalTransport(target: RepoLocalTarget): GitHubTransport {
  if (target.branch !== KANBAN_DATA_BRANCH || target.defaultBranch === target.branch) throw new GitHubError("unsafe")
  return mappedTransport(target)
}

/**
 * Existing ordinary binding only. Never grants the repo-local branch exception.
 *
 * `authorizeWrite` is the required write authorizer; reads use it unless
 * `authorizeRead` supplies a narrower bootstrap check. A fresh Join passes a
 * read-only bootstrap for reads and the strict bound-client check for writes,
 * so a read approval can never become a write approval.
 *
 * `readOnly` keeps the same approved scope and verification but refuses every
 * commit. Setup uses it for a fresh Join bootstrap, which must install a
 * verified snapshot locally and can never publish or Seed.
 */
export function movedLayoutTransport(transport: GitHubTransport, approval: {
  repo: RepoIdentity; branch: "main"; boardId: string; migrationCommit: string
}, authorizeWrite: () => Promise<void>,
options: { readOnly?: boolean; authorizeRead?: () => Promise<void> } = {}): GitHubTransport {
  if (approval.branch !== "main" || !oid(approval.migrationCommit)) throw new GitHubError("unsafe")
  const wrapped = mappedTransport({ transport, repo: approval.repo, branch: "main" },
    { ...approval, authorize: options.authorizeRead ?? authorizeWrite, authorizeCommit: authorizeWrite,
      ...(options.readOnly && { readOnly: true }) })
  // Identity of the exact wrapped object, for the worker registry only. It is
  // deliberately absent from `scopes`: ordinary main is not a checkout.
  movedScopes.set(wrapped, Object.freeze({
    repo: Object.freeze({ ...approval.repo }),
    branch: "main",
    boardId: approval.boardId,
    migrationCommit: approval.migrationCommit,
  }))
  return wrapped
}

function mappedTransport(target: RepoLocalTarget, moved?: {
  boardId: string; migrationCommit: string; authorize: () => Promise<void>
  authorizeCommit?: () => Promise<void>; readOnly?: boolean
}): GitHubTransport {
  const { transport } = target
  const branch = target.branch
  if (!target.repo || !numericId.test(target.repo.id) || !repoName.test(target.repo.nameWithOwner)) {
    throw new GitHubError("unsafe")
  }
  const approved: RepoIdentity = { id: target.repo.id, nameWithOwner: target.repo.nameWithOwner }

  const assertRef = (ref: RepoIdentity) => {
    if (!ref || ref.id !== approved.id || typeof ref.nameWithOwner !== "string" || !repoName.test(ref.nameWithOwner) ||
        ref.nameWithOwner.toLowerCase() !== approved.nameWithOwner.toLowerCase()) throw new GitHubError("unsafe")
  }
  const assertBranch = (value: string) => {
    if (value !== branch) throw new GitHubError("unsafe")
  }
  const assertTarget = (ref: RepoIdentity, value: string) => {
    assertRef(ref)
    assertBranch(value)
  }

  /**
   * Privacy and default-branch guard. This is the same information the GitHub
   * transport verifies before a write; a mismatch fails closed before commit.
   */
  async function metadata() {
    await moved?.authorize()
    const info = await transport.repo(approved)
    if (!info || info.id !== approved.id) throw new GitHubError("unsafe")
    if (info.private !== true) throw new GitHubError("private")
    const wrongBranch = moved ? info.defaultBranch !== branch : info.defaultBranch === branch
    if (wrongBranch || target.defaultBranch !== undefined && info.defaultBranch !== target.defaultBranch) {
      throw new GitHubError("unsafe")
    }
    return info
  }

  // Commit trees are immutable. Keep only the latest proof, shared by the
  // index, board and receipt reads and the expected-head write.
  let verified: { at: string; index: Awaited<ReturnType<GitHubTransport["read"]>>; file: string } | undefined
  async function snapshot(at?: string) {
    if (!moved || !oid(at) || !transport.proveAbsent) throw new GitHubError("unsafe")
    if (verified?.at === at) return verified
    await metadata()
    // The approved migration commit is an ancestry floor, not a pinned tree:
    // the head must descend from it, and the index, board and receipt files are
    // verified at `at`. The migration commit's own tree is deliberately not
    // re-read here.
    //
    // Commits are immutable, so one descendant proof at this exact `at` is
    // final: every read below is pinned to the same commit, and no later check
    // can observe a different tree for it.
    if (at !== moved.migrationCommit) await transport.assertDescendant(approved, moved.migrationCommit, at)
    const roots = ["boards", "receipts", "board.json"]
    if (transport.proveRootsAbsent) await transport.proveRootsAbsent(approved, roots, at)
    else for (const root of roots) await transport.proveAbsent(approved, root, at)
    const index = await transport.read(approved, branch, repoLocalPath(INDEX_PATH), at)
    const parsed = parseIndex(index.text)
    const entry = "value" in parsed && entryById(parsed.value, moved.boardId)
    if (index.commit !== at || !entry) throw new GitHubError("unsafe")
    return verified = { at, index, file: entry.file }
  }

  const list: GitHubTransport["list"] = transport.list
    ? async (ref, value, path, atCommit) => {
        assertTarget(ref, value)
        const remote = repoLocalDirectory(path)
        if (moved) await snapshot(atCommit)
        if (atCommit !== undefined && !oid(atCommit)) throw new GitHubError("unsafe")
        const result = await transport.list!(approved, branch, remote, atCommit)
        if (!result || atCommit !== undefined && result.commit !== atCommit) throw new GitHubError("unsafe")
        const entries = result.entries.map((entry) => {
          if (!entry || typeof entry.path !== "string" || !entry.path.startsWith(`${KANBAN_ROOT}/`)) {
            throw new GitHubError("unsafe")
          }
          const logical = entry.path.slice(KANBAN_ROOT.length + 1)
          if (!safeRelative(logical) || !(logical === path || logical.startsWith(`${path}/`)) ||
              entry.type !== "file" && entry.type !== "dir") {
            throw new GitHubError("unsafe")
          }
          return { path: logical, type: entry.type }
        })
        return { entries, commit: result.commit }
      }
    : undefined

  const proveAbsent: GitHubTransport["proveAbsent"] = transport.proveAbsent
    ? async (ref, path, commit) => {
        assertRef(ref)
        const remote = repoLocalPath(path)
        if (!oid(commit)) throw new GitHubError("unsafe")
        if (moved) await snapshot(commit)
        return transport.proveAbsent!(approved, remote, commit)
      }
    : undefined

  const probeHead: GitHubTransport["probeHead"] = transport.probeHead
    ? async (ref, value, etag, live) => {
        assertTarget(ref, value)
        const result = await transport.probeHead!(approved, branch, etag, live)
        if (!result.notModified && result.value.head !== null && !oid(result.value.head)) {
          throw new GitHubError("unsafe")
        }
        return result
      }
    : undefined

  const probeDocument: GitHubTransport["probeDocument"] = !moved && transport.probeDocument
    ? async (ref, value, path, atCommit, etag) => {
        assertTarget(ref, value)
        const remote = repoLocalPath(path)
        if (!oid(atCommit)) throw new GitHubError("unsafe")
        const result = await transport.probeDocument!(approved, branch, remote, atCommit, etag)
        if (!result.notModified && result.value.commit !== atCommit) throw new GitHubError("unsafe")
        return result
      }
    : undefined

  const wrapped: GitHubTransport = {
    async repo(ref) {
      assertRef(ref)
      return metadata()
    },
    async head(ref, value) {
      assertTarget(ref, value)
      const head = await transport.head(approved, branch)
      if (head !== null && !oid(head)) throw new GitHubError("unsafe")
      return head
    },
    async read(ref, value, path, atCommit) {
      assertTarget(ref, value)
      const remote = repoLocalPath(path)
      if (atCommit !== undefined && !oid(atCommit)) throw new GitHubError("unsafe")
      if (moved) {
        const proof = await snapshot(atCommit)
        if (path === INDEX_PATH) return { ...proof.index }
      }
      const result = await transport.read(approved, branch, remote, atCommit)
      if (!result || !oid(result.commit) || atCommit !== undefined && result.commit !== atCommit) {
        throw new GitHubError("unsafe")
      }
      return result
    },
    ...(list && { list }),
    ...(proveAbsent && { proveAbsent }),
    ...(probeHead && { probeHead }),
    ...(probeDocument && { probeDocument }),
    async commit(ref, request) {
      // A bootstrap transport may verify and read, but never publish.
      if (moved?.readOnly) throw new GitHubError("unsafe")
      assertRef(ref)
      assertBranch(request.branch)
      if (!oid(request.expectedHead)) throw new GitHubError("unsafe")
      const files = request.files ?? [{ path: request.path, text: request.text }]
      if (files.length < 1) throw new GitHubError("unsafe")
      // Translate every file before any access: one bad path rejects the whole
      // commit, so a multi-file board/index/receipt write stays atomic.
      const mapped = files.map((file) => ({ path: repoLocalPath(file.path), text: file.text }))
      if (new Set(mapped.map((file) => file.path)).size !== mapped.length) throw new GitHubError("unsafe")
      if (moved) {
        const { file } = await snapshot(request.expectedHead)
        const prefix = `receipts/${fingerprint(moved.boardId)}/`
        if (!files.some(item => item.path === file) ||
            files.some(item => item.path !== file && item.path !== INDEX_PATH && !item.path.startsWith(prefix))) {
          throw new GitHubError("unsafe")
        }
      }
      await metadata()
      if (moved) {
        if (await transport.head(approved, branch) !== request.expectedHead) throw new GitHubError("conflict")
        // Reads may bootstrap a fresh Join; a write always needs its own strict
        // bound-client authorization. Without one the transport refuses to
        // write rather than falling back to the read authorizer.
        const authorizeCommit = moved.authorizeCommit
        if (!authorizeCommit) throw new GitHubError("unsafe")
        await authorizeCommit()
      }
      const next: CommitRequest = request.files
        ? { branch, expectedHead: request.expectedHead, message: request.message, files: mapped }
        : { branch, expectedHead: request.expectedHead, message: request.message,
            path: mapped[0]!.path, text: mapped[0]!.text }
      const result = await transport.commit(approved, next)
      if (!result || !oid(result.head) || result.head === request.expectedHead) throw new GitHubError("unsafe")
      return { head: result.head }
    },
    async check(ref) {
      assertRef(ref)
      const result = await transport.check(approved)
      if (!result || result.private !== true) throw new GitHubError("private")
      return result
    },
    async assertDescendant(ref, previous, current) {
      assertRef(ref)
      if (!oid(previous) || !oid(current)) throw new GitHubError("unsafe")
      return transport.assertDescendant(approved, previous, current)
    },
  }
  // Only this exact object is verifiably scoped; a structurally similar one is not.
  if (!moved) scopes.set(wrapped, Object.freeze({
    repo: Object.freeze({ ...approved }),
    branch,
    ...(target.defaultBranch !== undefined && { defaultBranch: target.defaultBranch }),
  }))
  return wrapped
}
