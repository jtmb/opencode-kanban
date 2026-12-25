/**
 * Multi-project sync library: one private repository, one board file per project,
 * on the repository's default branch.
 *
 * The default-branch rule is the default, not the only rule: an internal
 * repo-local policy may explicitly place the same layout on the dedicated
 * `kanban/data` branch behind the fixed `.kanban/` transport. It is never
 * inferred from a branch name and never weakens the default for other callers.
 *
 * The file layout and its pure rules live in `layout.ts`. This module owns the
 * reading and writing: the schema-2 board document, the atomic index-plus-board
 * commit, and the conflict rule.
 *
 * Conflict rule (write refusal, not last-writer-wins): every write carries the
 * branch head it read (`expectedHead`, enforced by GitHub's createCommitOnBranch)
 * and the document `version` it read. Either mismatch refuses with
 * `version_conflict`; nothing is overwritten and the caller must re-read and
 * reapply. The local working copy and its queued operations stay untouched, so a
 * rejected publish can never lose a change.
 *
 * Migration is explicit. A repository written by the old one-file-per-branch
 * scheme is reported as `legacy_layout` on read and is never written to; an owner
 * runs `migrateLegacy` once, which copies the old document to the new layout and
 * leaves the old branch alone.
 */
import { randomUUID } from "node:crypto"
import { emptyBoard } from "../model"
import { validateConfig, type SyncConfig } from "./config"
import { GitHubError, MAX_REMOTE_BYTES, normalizeRemoteMoveNames, validateRemote, type CommitRequest, type GitHubTransport } from "./github"
import {
  ARCHIVE_DIR, BOARD_DIR, INDEX_PATH, LEGACY_PATH, addProject, archiveProject, archivedById, emptyIndex, encodeIndex, entryById, fileFor, isoStamp,
  migrateEntrySlug, parseIndex, renameProject, slugFromFile, takenSlugs, type ArchivedEntry, type BoardIndex,
  type IndexEntry, type ProjectRef,
} from "./layout"
import { NestedLayoutError, nestedLayoutPaths } from "./nested-layout"
import { isCleanJson, equal, order, projectBoard, stableStringify, type SharedBoard } from "./projection"
import { KANBAN_DATA_BRANCH, repoLocalScope } from "./repo-local-remote"
import type { Accepted } from "./receipts"
import type { Conflict } from "./changes"
import { allAccepted, loadBoardEpochs, MAX_BOARD_EPOCHS, preservesReceipts } from "./epochs"

// The board file and the wire document share one size rule; a file that the
// library accepts must also pass `validateRemote` and fit one atomic commit.
export const BOARD_FILE_MAX = MAX_REMOTE_BYTES
export { LEGACY_PATH }
export type BoardFile = {
  schema: 2
  projectId: string
  projectName: string
  /** Publish revision of this file; the conflict check compares it. */
  version: number
  updatedAt: string
  boardId: string
  board: SharedBoard
  accepted: Accepted
  conflicts: Conflict[]
  /** Required only when the index points to sealed history. Old codecs reject the extra key. */
  epochCount?: number
}

export type LibraryErrorCode =
  | "index_missing" | "index_invalid" | "legacy_layout" | "legacy_invalid" | "unknown_project"
  | "already_archived" | "archived" | "duplicate_name" | "duplicate_id" | "too_many"
  | "version_conflict" | "repository_changed" | "board_missing" | "board_invalid" | "inconsistent" | "unsafe" | "unsafe_file"
  | "not_default_branch" | "oversize"

const messages: Record<LibraryErrorCode, string> = {
  index_missing: "This repository has no Kanban board index on the selected branch.",
  index_invalid: "The Kanban board index is unreadable or inconsistent. Nothing was changed.",
  legacy_layout: "This repository still uses the old one-file-per-branch layout. Migrate it explicitly before syncing.",
  legacy_invalid: "The old shared board is missing or unreadable. Nothing was migrated.",
  unknown_project: "This project is not registered in the shared board index.",
  already_archived: "This project is archived. Restore it before syncing again.",
  archived: "This project is archived; its board is kept at the archive path.",
  duplicate_name: "Another project already uses this name in the shared board index.",
  duplicate_id: "This project is already registered (or archived) in the shared board index.",
  too_many: "The shared board index is full.",
  version_conflict: "The shared board changed since it was read. Nothing was overwritten; re-read and reapply.",
  repository_changed: "The shared repository moved while writing. Nothing was published; re-read before retrying.",
  not_default_branch: "Every board must live on the repository's default branch. Nothing was changed.",
  board_missing: "The shared board file for this project is missing. The index and files disagree.",
  board_invalid: "The shared board file is unreadable or unsafe. Nothing was changed.",
  inconsistent: "The index and the board file disagree. Nothing was changed.",
  unsafe: "The shared board data is unsafe to publish.",
  oversize: "This board is larger than the sync size limit. Nothing was published; queued edits are still saved locally.",
  unsafe_file: "The index names a file that is not a safe board path. Nothing was changed.",
}

export class BoardLibraryError extends Error {
  constructor(readonly code: LibraryErrorCode) { super(messages[code]) }
}

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
const exact = (value: Record<string, unknown>, keys: string) => {
  const expected = keys.split(" ")
  return Object.keys(value).length === expected.length && expected.every((key) => Object.hasOwn(value, key))
}
const FILE_KEYS = "schema projectId projectName version updatedAt boardId board accepted conflicts"
const validUnicode = (value: string) => !/[\uD800-\uDFFF]/u.test(value)
const safeLabel = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max && value === value.trim() &&
  validUnicode(value) && !/[\x00-\x1f\x7f]/.test(value)
const version = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value < Number.MAX_SAFE_INTEGER

/** The shareable part of a board file is exactly the old wire document, so it keeps the old checks. */
export function wireDocument(file: BoardFile) {
  return { schema: 2, boardId: file.boardId, board: file.board, accepted: file.accepted,
    conflicts: file.conflicts, updatedAt: file.updatedAt }
}

type FileError = "oversize" | "corrupt" | "schema" | "project" | "version" | "unsafe"
export function validateBoardFile(bytes: string | Uint8Array, expected: { projectId: string }):
  { value: BoardFile } | { error: FileError } {
  const size = typeof bytes === "string" ? Buffer.byteLength(bytes) : bytes.byteLength
  if (size > BOARD_FILE_MAX) return { error: "oversize" }
  let doc: unknown
  try {
    doc = JSON.parse(typeof bytes === "string" ? bytes : new TextDecoder("utf-8", { fatal: true }).decode(bytes))
  } catch { return { error: "corrupt" } }
  doc = normalizeRemoteMoveNames(doc)
  if (!object(doc) || !exact(doc, `${FILE_KEYS}${Object.hasOwn(doc, "epochCount") ? " epochCount" : ""}`)) return { error: "corrupt" }
  if (Object.hasOwn(doc, "epochCount") &&
      (!Number.isSafeInteger(doc.epochCount) || Number(doc.epochCount) < 1 || Number(doc.epochCount) > MAX_BOARD_EPOCHS)) return { error: "corrupt" }
  if (doc.schema !== 2) return { error: "schema" }
  if (doc.projectId !== expected.projectId) return { error: "project" }
  if (!safeLabel(doc.projectName, 200) || !version(doc.version) || !isoStamp(doc.updatedAt)) return { error: "version" }
  try { if (!isCleanJson(doc)) return { error: "unsafe" } } catch { return { error: "unsafe" } }
  const checked = validateRemote(stableStringify(wireDocument(doc as unknown as BoardFile)), { boardId: doc.boardId as string })
  if ("error" in checked) return { error: checked.error === "schema" ? "schema" : "unsafe" }
  if (checked.value.boardId !== doc.boardId) return { error: "unsafe" }
  return { value: {
    schema: 2, projectId: doc.projectId as string, projectName: doc.projectName as string,
    version: doc.version as number, updatedAt: doc.updatedAt as string, boardId: checked.value.boardId,
    board: checked.value.board, accepted: checked.value.accepted, conflicts: checked.value.conflicts,
    ...(typeof doc.epochCount === "number" && { epochCount: doc.epochCount }),
  } }
}

export function encodeBoardFile(file: BoardFile): string {
  const checked = validateBoardFile(stableStringify(file), { projectId: file.projectId })
  if ("error" in checked) throw new BoardLibraryError(checked.error === "oversize" ? "oversize" : "unsafe")
  return stableStringify(checked.value)
}

export type NewBoard = {
  project: ProjectRef
  boardId?: string
  board?: SharedBoard
  accepted?: Accepted
  conflicts?: readonly Conflict[]
  updatedAt?: string
}

const REPO_LOCAL_POLICY = Symbol("kanban.repo-local-branch-policy")

/**
 * Explicit branch policy for the layout and the library.
 *
 * Omitting it (or `{ kind: "default" }`) keeps the long-standing rule: a board
 * branch must be the repository's default branch. The `repo-local` variant is
 * an internal, source-only policy for the dedicated `.kanban/` transport: board
 * data lives on `kanban/data`, which is by definition not the default branch.
 * It is never inferred from a branch name. Only `repoLocalBranchPolicy` can
 * create one, and it pins the exact transport object it verified, so an
 * approved policy cannot be moved to a different transport.
 */
export type BranchPolicy =
  | { kind: "default" }
  | {
      kind: "repo-local"
      readonly [REPO_LOCAL_POLICY]: true
      /** The exact transport whose `.kanban/` scope was verified. */
      transport: object
      /** The approved repository identity. */
      repo: SyncConfig["repo"]
      /** The dedicated data branch; always `kanban/data`. */
      branch: string
      /** The repository's real default branch; never the data branch. */
      defaultBranch: string
    }

/**
 * Explicitly approve one repository-local `.kanban/` transport for the
 * dedicated `kanban/data` branch.
 *
 * A settings entry alone cannot grant this policy. The transport must be the exact object
 * produced by `repoLocalTransport` (verified by identity, never by behaviour),
 * and its repository metadata must report a real default branch that is not
 * the data branch. The metadata default, not a caller claim, becomes the
 * policy's default branch.
 */
export async function repoLocalBranchPolicy(input: {
  transport: Pick<GitHubTransport, "repo">
  repo: SyncConfig["repo"]
  branch: string
  /** Optional caller expectation; it must equal the metadata default branch. */
  defaultBranch?: string
}): Promise<BranchPolicy> {
  const { transport, repo, branch } = input
  if (branch !== KANBAN_DATA_BRANCH) throw new BoardLibraryError("unsafe")
  const scope = repoLocalScope(transport)
  if (!scope || scope.branch !== branch ||
      scope.repo.id !== repo.id || scope.repo.nameWithOwner.toLowerCase() !== repo.nameWithOwner.toLowerCase()) {
    throw new BoardLibraryError("unsafe")
  }
  // The scoped boundary's own metadata check refuses a private-invalid repo or
  // a data branch that is the repository default. Trust that answer, not the caller.
  let metadata: Awaited<ReturnType<typeof transport.repo>>
  try {
    metadata = await transport.repo(repo)
  } catch {
    throw new BoardLibraryError("unsafe")
  }
  const defaultBranch = metadata?.defaultBranch
  if (!defaultBranch || defaultBranch === branch) throw new BoardLibraryError("unsafe")
  if (input.defaultBranch !== undefined && input.defaultBranch !== defaultBranch) {
    throw new BoardLibraryError("unsafe")
  }
  return { kind: "repo-local", [REPO_LOCAL_POLICY]: true, transport, repo: { ...repo }, branch, defaultBranch }
}

/** Why an explicit branch policy is refused, or undefined when it is allowed. */
export function branchPolicyProblem(input: {
  policy?: BranchPolicy
  transport: object
  repo: SyncConfig["repo"]
  branch: string
  defaultBranch?: string
}): LibraryErrorCode | undefined {
  const { policy, transport, repo, branch, defaultBranch } = input
  if (!policy || policy.kind === "default") {
    return defaultBranch !== undefined && defaultBranch !== branch ? "not_default_branch" : undefined
  }
  if (policy[REPO_LOCAL_POLICY] !== true || policy.transport !== transport) return "unsafe"
  if (policy.repo.id !== repo.id || policy.repo.nameWithOwner.toLowerCase() !== repo.nameWithOwner.toLowerCase()) return "unsafe"
  if (policy.branch !== branch || policy.branch !== KANBAN_DATA_BRANCH) return "unsafe"
  if (!policy.defaultBranch || policy.defaultBranch === policy.branch) return "unsafe"
  if (defaultBranch !== undefined && defaultBranch !== policy.defaultBranch) return "unsafe"
  return undefined
}

export type LibraryDependencies = {
  transport: Pick<GitHubTransport, "head" | "read" | "commit"> & { list?: GitHubTransport["list"] }
  repo: SyncConfig["repo"]
  branch: string
  now?: () => string
  makeBoardId?: () => string
  legacyPath?: string
  /** The repository's default branch, when the caller has already looked it up. */
  defaultBranch?: string
  /**
   * Explicit branch policy. Omitted is the existing default-branch-only rule;
   * `repo-local` is the internal `.kanban/` policy and is never inferred.
   */
  branchPolicy?: BranchPolicy
}

const bump = (stamp: string, next: string) => next > stamp ? next : stamp
const mapError = (error: unknown): never => {
  if (error instanceof BoardLibraryError) throw error
  if (error instanceof GitHubError) {
    if (error.code === "conflict" || error.code === "schema") throw new BoardLibraryError("version_conflict")
    if (error.code === "missing") throw new BoardLibraryError("repository_changed")
    if (error.code === "unsafe" || error.code === "auth" || error.code === "private" || error.code === "rate_limit" ||
        error.code === "timeout" || error.code === "receipt_window_full" || error.code === "unknown") {
      throw new BoardLibraryError("unsafe")
    }
  }
  throw error
}

export function boardLibrary(deps: LibraryDependencies) {
  const { repo, branch } = validateConfig({
    version: 1, boardId: "library-header", repo: deps.repo, branch: deps.branch, path: INDEX_PATH,
    intervalMs: 60_000, paused: false, replica: { name: "Library" },
  })
  const now = deps.now ?? (() => new Date().toISOString())
  const makeBoardId = deps.makeBoardId ?? randomUUID
  const legacyPath = deps.legacyPath ?? LEGACY_PATH
  // Default-branch-only stays the default. The one explicit exception is the
  // internal repo-local policy, which must name this exact transport, this
  // branch, and the repository's real (different) default branch.
  const policyProblem = branchPolicyProblem({
    ...(deps.branchPolicy && { policy: deps.branchPolicy }), transport: deps.transport, repo, branch,
    ...(deps.defaultBranch !== undefined && { defaultBranch: deps.defaultBranch }),
  })
  if (policyProblem) throw new BoardLibraryError(policyProblem)

  async function head(): Promise<string> {
    const at = await deps.transport.head(repo, branch).catch(mapError)
    if (!at) throw new BoardLibraryError("index_missing")
    return at
  }

  async function readText(path: string, at: string): Promise<string | undefined> {
    try {
      const file = await deps.transport.read(repo, branch, path, at)
      if (file.commit !== at) throw new BoardLibraryError("repository_changed")
      return file.text
    } catch (error) {
      if (error instanceof GitHubError && error.code === "missing") return undefined
      throw mapError(error)
    }
  }

  /** Read the index at the branch head. Never guesses: a missing index is either empty or legacy. */
  async function snapshot(allowLegacy = false): Promise<{ head: string; index: BoardIndex | null; text: string | null }> {
    const at = await head()
    const text = await readText(INDEX_PATH, at)
    if (text === undefined) {
      // Reading an old-layout repository must not look like an empty new one: the
      // old board.json is reported, never imported and never overwritten.
      if (!allowLegacy && await readText(legacyPath, at) !== undefined) throw new BoardLibraryError("legacy_layout")
      return { head: at, index: null, text: null }
    }
    const parsed = parseIndex(text)
    if ("error" in parsed) throw new BoardLibraryError("index_invalid")
    return { head: at, index: parsed.value, text }
  }

  function requireIndex(current: { index: BoardIndex | null }): BoardIndex {
    if (!current.index) throw new BoardLibraryError("index_missing")
    return current.index
  }

  async function readEntry(entry: IndexEntry, at: string, index: BoardIndex): Promise<{ file: BoardFile; text: string; accepted: Accepted }> {
    const text = await readText(entry.file, at)
    if (text === undefined) throw new BoardLibraryError("board_missing")
    const parsed = validateBoardFile(text, { projectId: entry.id })
    if ("error" in parsed) throw new BoardLibraryError(parsed.error === "project" || parsed.error === "version"
      ? "inconsistent" : "board_invalid")
    if (parsed.value.projectName !== entry.name) throw new BoardLibraryError("inconsistent")
    try {
      const sealed = await loadBoardEpochs(entry.id, parsed.value.epochCount, index.receiptEpochs, (path) => readText(path, at))
      return { file: parsed.value, text: stableStringify(parsed.value), accepted: allAccepted(parsed.value.accepted, sealed) }
    } catch { throw new BoardLibraryError("board_invalid") }
  }

  async function write(files: { path: string; text: string }[], at: string, message: string): Promise<string> {
    const request: CommitRequest = { branch, expectedHead: at, files, message }
    const result = await deps.transport.commit(repo, request).catch(mapError)
    return result.head
  }

  const indexFiles = (index: BoardIndex) => ({ path: INDEX_PATH, text: encodeIndex(index) })
  /** Encode and return the canonical value, so callers never hold a pre-canonical document. */
  const seal = (file: BoardFile): { value: BoardFile; text: string } => {
    const text = encodeBoardFile(file)
    const checked = validateBoardFile(text, { projectId: file.projectId })
    if ("error" in checked) throw new BoardLibraryError("unsafe")
    return { value: checked.value, text }
  }
  /** A directory listing at the read head, or undefined when this transport cannot list. */
  const listDirectory = async (dir: string, at: string): Promise<{ path: string; type: "file" | "dir" }[] | undefined> => {
    if (!deps.transport.list) return undefined
    try {
      const listing = await deps.transport.list(repo, branch, dir, at)
      if (listing.commit !== at) return undefined
      return listing.entries.map(({ path, type }) => ({ path, type }))
    } catch (error) {
      if (error instanceof GitHubError && error.code === "missing") return []
      return undefined
    }
  }
  /**
   * Refuse a root write beside a layout already published under `.kanban/` at
   * this exact head. The shared guard keeps the approved-checkout and moved
   * wrappers on their own identity and branch, reads both markers exactly
   * (also without a listing), and treats contradictory listing evidence as a
   * refusal, never as absence.
   */
  const refuseNested = async (at: string): Promise<void> => {
    const paths = await nestedLayoutPaths({ transport: deps.transport, repo, branch }, at)
    if (paths.length) throw new NestedLayoutError(paths)
  }

  return {
    branch,
    /** A read-only view for previews: the index, or `null` for an unregistered repository. */
    async index(): Promise<{ head: string; index: BoardIndex | null }> {
      const current = await snapshot()
      return { head: current.head, index: current.index }
    },

    /**
     * Register a project and write its first board file in one commit. Creating a
     * second board for the same ID or name is refused; the same ID can never be
     * silently repointed at another file.
     */
    async create(input: NewBoard): Promise<{ entry: IndexEntry; file: BoardFile; head: string; created: boolean }> {
      const current = await snapshot()
      // A root registration must not grow a second layout beside one already
      // published under `.kanban/`. This is the same guard the wired Seed uses.
      await refuseNested(current.head)
      const at = now()
      const index = current.index ?? emptyIndex(at)
      const existing = entryById(index, input.project.id)
      if (existing) return { entry: existing, file: (await readEntry(existing, current.head, index)).file, head: current.head, created: false }
      if (archivedById(index, input.project.id)) throw new BoardLibraryError("already_archived")
      const added = addProject(index, input.project, at)
      if ("error" in added) throw new BoardLibraryError(added.error)
      const board = input.board ?? projectBoard(emptyBoard()).board
      const file: BoardFile = {
        schema: 2, projectId: added.entry.id, projectName: added.entry.name, version: 1,
        updatedAt: input.updatedAt ?? at, boardId: input.boardId ?? makeBoardId(), board,
        accepted: input.accepted ?? {}, conflicts: [...input.conflicts ?? []],
      }
      const sealed = seal(file)
      const next = await write([indexFiles(added.index), { path: added.entry.file, text: sealed.text }], current.head,
        `Create Kanban board for ${added.entry.name}`)
      return { entry: added.entry, file: sealed.value, head: next, created: true }
    },

    async read(id: string): Promise<{ entry: IndexEntry; file: BoardFile; text: string; accepted: Accepted; head: string }> {
      const current = await snapshot()
      const index = requireIndex(current)
      const archived = archivedById(index, id)
      if (archived) throw new BoardLibraryError("archived")
      const entry = entryById(index, id)
      if (!entry) throw new BoardLibraryError("unknown_project")
      const { file, text, accepted } = await readEntry(entry, current.head, index)
      return { entry, file, text, accepted, head: current.head }
    },

    /**
     * Write the board back only if both the branch head and the document version
     * are the ones the caller read. A stale caller is refused, never merged over.
     */
    async publish(id: string, input: { board: SharedBoard; accepted?: Accepted; conflicts?: readonly Conflict[] },
      expectedVersion: number, at?: string): Promise<{ entry: IndexEntry; file: BoardFile; head: string }> {
      const current = await snapshot()
      const index = requireIndex(current)
      const entry = entryById(index, id)
      if (!entry) throw new BoardLibraryError(archivedById(index, id) ? "archived" : "unknown_project")
      const saved = await readEntry(entry, current.head, index)
      // Only the wired replay path may advance an epoch-aware receipt set.
      if (input.accepted && (saved.file.epochCount ? !equal(input.accepted, saved.file.accepted) :
        !preservesReceipts(saved.accepted, input.accepted))) throw new BoardLibraryError("unsafe")
      if (saved.file.version !== expectedVersion) throw new BoardLibraryError("version_conflict")
      const stamp = bump(saved.file.updatedAt, at && isoStamp(at) ? at : now())
      const file: BoardFile = {
        ...saved.file, version: saved.file.version + 1, updatedAt: stamp,
        board: input.board, accepted: input.accepted ?? saved.file.accepted,
        conflicts: [...(input.conflicts ?? saved.file.conflicts)],
      }
      const sealed = seal(file)
      const next = await write([{ path: entry.file, text: sealed.text }], current.head,
        `Update shared Kanban board for ${entry.name}`)
      return { entry, file: sealed.value, head: next }
    },

    /** Rename in the index and the board document; the slug and file never move. */
    async rename(id: string, name: string): Promise<{ entry: IndexEntry; head: string }> {
      const current = await snapshot()
      const index = requireIndex(current)
      const entry = entryById(index, id)
      if (!entry) throw new BoardLibraryError("unknown_project")
      const saved = await readEntry(entry, current.head, index)
      const renamed = renameProject(index, id, name, bump(index.updatedAt, now()))
      if ("error" in renamed) throw new BoardLibraryError(renamed.error)
      const file: BoardFile = { ...saved.file, projectName: renamed.entry.name, version: saved.file.version + 1,
        updatedAt: bump(saved.file.updatedAt, now()) }
      const next = await write([indexFiles(renamed.index), { path: renamed.entry.file, text: encodeBoardFile(file) }],
        current.head, `Rename Kanban board to ${renamed.entry.name}`)
      return { entry: renamed.entry, head: next }
    },

    /**
     * Explicit slug migration only: copies the board to the slug its current name
     * gives (suffixed on collision) and updates the index. The old file is left in
     * place; nothing is deleted, so a wrong migration is a harmless extra file.
     */
    async migrateSlug(id: string): Promise<{ entry: IndexEntry; previous: string; head: string }> {
      const current = await snapshot()
      const index = requireIndex(current)
      const entry = entryById(index, id)
      if (!entry) throw new BoardLibraryError("unknown_project")
      const saved = await readEntry(entry, current.head, index)
      const moved = migrateEntrySlug(index, id, bump(index.updatedAt, now()))
      if ("error" in moved) throw new BoardLibraryError(moved.error)
      if (moved.entry.file === entry.file) return { entry, previous: entry.file, head: current.head }
      const file: BoardFile = { ...saved.file, version: saved.file.version + 1,
        updatedAt: bump(saved.file.updatedAt, now()) }
      const next = await write([indexFiles(moved.index), { path: moved.entry.file, text: encodeBoardFile(file) }],
        current.head, `Move Kanban board to ${moved.entry.file}`)
      return { entry: moved.entry, previous: entry.file, head: next }
    },

    /**
     * Deletion archives. The board is copied to `boards/archive/` and moves to the
     * index's archived list; the original file and its history stay untouched.
     * Archiving beats deleting because a shared project's task history is the
     * point of the repository, and a mistaken delete would only be recoverable
     * through Git history that no reader consults.
     */
    async archive(id: string): Promise<{ entry: ArchivedEntry; head: string }> {
      const current = await snapshot()
      const index = requireIndex(current)
      const entry = entryById(index, id)
      if (!entry) throw new BoardLibraryError(archivedById(index, id) ? "already_archived" : "unknown_project")
      const saved = await readEntry(entry, current.head, index)
      const archived = archiveProject(index, id, bump(index.updatedAt, now()))
      if ("error" in archived) throw new BoardLibraryError(archived.error)
      const next = await write([indexFiles(archived.index),
        { path: archived.entry.archive, text: encodeBoardFile({ ...saved.file, updatedAt: bump(saved.file.updatedAt, now()) }) }],
        current.head, `Archive Kanban board for ${entry.name}`)
      return { entry: archived.entry, head: next }
    },

    /**
     * Explicit migration from the old one-board-per-branch scheme. The old branch
     * is read only; the new layout is written to this library's branch. Calling it
     * twice is safe: an already-registered project with the same board ID is left
     * alone.
     */
    async migrateLegacy(input: { project: ProjectRef; branch: string; path?: string; boardId?: string }):
      Promise<{ migrated: boolean; entry: IndexEntry; head: string }> {
      const legacyBranch = validateConfig({
        version: 1, boardId: "library-header", repo: deps.repo, branch: input.branch, path: INDEX_PATH,
        intervalMs: 60_000, paused: false, replica: { name: "Library" },
      }).branch
      // The target branch may itself be the old layout; migration is the one operation
      // allowed to look past that, and it still writes only the new layout.
      const current = await snapshot(true)
      // Migration writes the root layout. A layout already under `.kanban/` at
      // this head means the owner must Join it instead of growing a second one,
      // whether or not a root index also exists.
      await refuseNested(current.head)
      const at = now()
      const index = current.index ?? emptyIndex(at)
      const existing = entryById(index, input.project.id)
      if (existing) {
        await readEntry(existing, current.head, index)
        return { migrated: false, entry: existing, head: current.head }
      }
      if (archivedById(index, input.project.id)) throw new BoardLibraryError("already_archived")
      const legacyHead = await deps.transport.head(repo, legacyBranch).catch(mapError)
      if (!legacyHead) throw new BoardLibraryError("legacy_invalid")
      let legacy: string | undefined
      try {
        const read = await deps.transport.read(repo, legacyBranch, input.path ?? legacyPath, legacyHead)
        if (read.commit !== legacyHead) throw new BoardLibraryError("legacy_invalid")
        legacy = read.text
      } catch (error) {
        if (error instanceof GitHubError && error.code === "missing") throw new BoardLibraryError("legacy_invalid")
        throw mapError(error)
      }
      let doc: unknown
      try { doc = JSON.parse(legacy) } catch { throw new BoardLibraryError("legacy_invalid") }
      const boardId = object(doc) ? doc.boardId : undefined
      const checked = typeof boardId === "string" ? validateRemote(legacy, { boardId }) : { error: "schema" as const }
      if ("error" in checked || !object(doc)) throw new BoardLibraryError("legacy_invalid")
      // The imported document's board ID becomes this project's identity; a
      // caller that knows which project it is migrating refuses a mismatch.
      if (input.boardId !== undefined && checked.value.boardId !== input.boardId) throw new BoardLibraryError("inconsistent")
      const added = addProject(index, input.project, at)
      if ("error" in added) throw new BoardLibraryError(added.error)
      const file: BoardFile = {
        schema: 2, projectId: added.entry.id, projectName: added.entry.name, version: 1,
        updatedAt: checked.value.updatedAt, boardId: checked.value.boardId, board: checked.value.board,
        accepted: checked.value.accepted, conflicts: checked.value.conflicts,
      }
      const next = await write([indexFiles(added.index), { path: added.entry.file, text: encodeBoardFile(file) }],
        current.head, `Import Kanban board for ${added.entry.name}`)
      return { migrated: true, entry: added.entry, head: next }
    },

    /**
     * True when the current index and every listed board file agree. Read-only.
     *
     * The verify/status surface: each index entry reports whether its file is
     * present, archived entries report their archive copy, and files under
     * `boards/` that the index does not name are reported as `unregistered`
     * (`null` when the transport cannot list a directory). Nothing is written.
     */
    async verify(): Promise<{
      head: string; index: BoardIndex; problems: string[]
      projects: { id: string; name: string; file: string; present: boolean; updatedAt: string | null }[]
      archived: { id: string; name: string; file: string; archive: string; present: boolean; updatedAt: string | null }[]
      unregistered: string[] | null
    }> {
      const current = await snapshot()
      const index = requireIndex(current)
      const problems: string[] = []
      const projects: { id: string; name: string; file: string; present: boolean; updatedAt: string | null }[] = []
      for (const entry of index.projects) {
        try {
          const { file } = await readEntry(entry, current.head, index)
          projects.push({ id: entry.id, name: entry.name, file: entry.file, present: true, updatedAt: file.updatedAt })
        } catch (error) {
          projects.push({ id: entry.id, name: entry.name, file: entry.file, present: false, updatedAt: null })
          problems.push(`${entry.id}: ${error instanceof BoardLibraryError ? error.code : "unreadable"}`)
        }
      }
      const archived: { id: string; name: string; file: string; archive: string; present: boolean; updatedAt: string | null }[] = []
      for (const entry of index.archived) {
        try {
          const { file } = await readEntry({ ...entry, file: entry.archive }, current.head, index)
          archived.push({ id: entry.id, name: entry.name, file: entry.file, archive: entry.archive, present: true,
            updatedAt: file.updatedAt })
        } catch (error) {
          archived.push({ id: entry.id, name: entry.name, file: entry.file, archive: entry.archive, present: false, updatedAt: null })
          problems.push(`${entry.id}: ${error instanceof BoardLibraryError && error.code === "board_missing" ? "archive_missing" : "archive_invalid"}`)
        }
      }
      const known = new Set<string>([INDEX_PATH, ...index.projects.map((entry) => entry.file),
        ...index.archived.flatMap((entry) => [entry.file, entry.archive])])
      let unregistered: string[] | null = null
      const listing = await listDirectory(BOARD_DIR, current.head)
      if (listing) {
        const found = new Set<string>()
        for (const entry of listing) {
          if (entry.type !== "file") {
            if (entry.path === ARCHIVE_DIR) {
              for (const copy of await listDirectory(ARCHIVE_DIR, current.head) ?? []) {
                if (copy.type === "file" && copy.path.endsWith(".json")) found.add(copy.path)
              }
            }
          } else if (entry.path.endsWith(".json")) found.add(entry.path)
        }
        unregistered = [...found].filter((path) => !known.has(path)).sort(order)
      }
      return { head: current.head, index, problems, projects, archived, unregistered }
    },
  }
}

export type BoardLibrary = ReturnType<typeof boardLibrary>

/** Slugs are identity, not decoration: expose the allocator to callers that preview a binding. */
export { slugFromFile, fileFor, takenSlugs }
