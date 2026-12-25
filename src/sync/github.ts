import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { INVERSE_LINK } from "../board"
import { BOARD_VERSION, FIELD_TYPES, ISSUE_TYPES, PRIORITIES } from "../model"
import { applyOps, stripMoveNameSnapshotsFromOp, type Conflict, type PendingOp } from "./changes"
import { syncIdentifier, validateConfig, type BoundSyncConfig, type SyncConfig } from "./config"
import { cleanValue, equal, isCleanJson, order, projectBoard, stableStringify, stripMoveNameSnapshots, type SharedBoard } from "./projection"
import { addAccepted, MAX_ACCEPTED_IDS, operationId, type Accepted } from "./receipts"
import { allAccepted, MAX_EPOCH_BYTES, splitAccepted, type EpochBatch } from "./epochs"
import { emptyIndex, encodeIndex, INDEX_PATH } from "./layout"
import { resolveVerifiedGh } from "./verified-gh"

// A real board passes 2 MB as comments and history accumulate. The limit is
// still a limit: GitHub's createCommitOnBranch accepts roughly 15-20 MB of
// base64 per mutation, so 8 MB of raw text stays inside that envelope with
// room for the index and receipt epochs committed beside it.
export const MAX_REMOTE_BYTES = 8 * 1024 * 1024
export const MAX_REMOTE_CONFLICTS = 100
export const DEFAULT_REMOTE_PATH = "board.json"
const EPOCH = "1970-01-01T00:00:00.000Z"

export type RemoteDocument = {
  schema: 2
  boardId: string
  board: SharedBoard
  accepted: Accepted
  conflicts: Conflict[]
  updatedAt: string
}

type DocumentError = "oversize" | "corrupt" | "schema" | "board_id" | "unsafe"
type ObjectValue = Record<string, unknown>
const object = (v: unknown): v is ObjectValue => v !== null && typeof v === "object" && !Array.isArray(v)
const exact = (v: ObjectValue, keys: string) => {
  const expected = keys.split(" ")
  return Object.keys(v).length === expected.length && expected.every((key) => Object.hasOwn(v, key))
}
const str = (v: unknown): v is string => typeof v === "string"
const nonempty = (v: unknown): v is string => str(v) && v.length > 0
const nullable = (v: unknown) => v === null || nonempty(v)
const validUnicode = (v: string) => !/[\uD800-\uDFFF]/u.test(v)
const identifier = (v: unknown): v is string => str(v) && /^[a-z0-9][a-z0-9_-]{7,127}$/i.test(v)

function stripMoveNamesFromUnknown(value: unknown): unknown {
  if (!object(value) || value.type !== "moved" || !object(value.payload)) return value
  const payload = { ...value.payload }
  delete payload.fromName
  delete payload.toName
  return { ...value, payload }
}

export function normalizeRemoteMoveNames(document: unknown): unknown {
  if (!object(document)) return document
  const next = { ...document }
  if (object(next.board)) {
    const board = { ...next.board }
    if (Array.isArray(board.activity)) board.activity = board.activity.map(stripMoveNamesFromUnknown)
    next.board = board
  }
  if (Array.isArray(next.conflicts)) {
    next.conflicts = next.conflicts.map((input) => {
      if (!object(input) || !object(input.entity) || input.entity.kind !== "activity") return input
      const conflict = { ...input }
      if (Object.hasOwn(conflict, "kept")) conflict.kept = stripMoveNamesFromUnknown(conflict.kept)
      if (Object.hasOwn(conflict, "attempted")) conflict.attempted = stripMoveNamesFromUnknown(conflict.attempted)
      return conflict
    })
  }
  return next
}
const stamp = (v: unknown): v is string =>
  str(v) && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v) &&
  Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
const minutes = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0
const oneOf = (values: readonly string[], v: unknown) => str(v) && values.includes(v)
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(str)
const entities = (v: unknown): v is (ObjectValue & { id: string })[] =>
  Array.isArray(v) && v.every((item) => object(item) && nonempty(item.id)) &&
  new Set(v.map((item) => item.id)).size === v.length
const byId = <T extends { id: string }>(entries: T[]) => new Map(entries.map((e) => [e.id, e]))

/** Limit nesting before passing untrusted JSON to recursive projection helpers. */
function safeTree(v: unknown, depth = 0): boolean {
  if (depth > 48) return false
  if (Array.isArray(v)) return v.every((item) => safeTree(item, depth + 1))
  if (object(v)) return Object.entries(v).every(([key, val]) =>
    validUnicode(key) && !["__proto__", "constructor", "prototype"].includes(key) && safeTree(val, depth + 1))
  if (str(v)) return validUnicode(v)
  return typeof v !== "number" || Number.isFinite(v)
}

function validBoard(b: unknown): b is SharedBoard {
  if (!object(b) || !exact(b, "version columns customFieldDefs cards comments links activity") ||
      b.version !== BOARD_VERSION || !entities(b.columns) || !b.columns.length || !entities(b.customFieldDefs) ||
      !entities(b.cards) || !entities(b.comments) || !entities(b.links) || !entities(b.activity)) return false
  const cols = byId(b.columns), cards = byId(b.cards), defs = byId(b.customFieldDefs), comments = byId(b.comments)
  if (b.columns.some((c) => !nonempty(c.name) || typeof c.done !== "boolean" ||
      c.wipLimit !== null && (!count(c.wipLimit) || c.wipLimit < 1)) ||
      b.customFieldDefs.some((d) => !nonempty(d.name) || !oneOf(FIELD_TYPES, d.type) ||
        Object.hasOwn(d, "options") && !strings(d.options) || Object.hasOwn(d, "formula") && !nonempty(d.formula))) return false
  for (const c of cards.values()) {
    if (!str(c.columnId) || !cols.has(c.columnId) || !str(c.rank) || !/^(?:[a-z0-9]*[1-9a-z])?$/.test(c.rank) ||
        !nonempty(c.title) || !str(c.description) || !str(c.assignee) || !oneOf(PRIORITIES, c.priority) ||
        !oneOf(ISSUE_TYPES, c.issueType) || !nullable(c.parentId) || !nullable(c.startDate) || !nullable(c.dueDate) ||
        !nullable(c.completedAt) || !str(c.createdAt) || !str(c.updatedAt) || !minutes(c.spentMinutes) ||
        c.estimateMinutes !== null && !minutes(c.estimateMinutes) || c.remainingMinutes !== null && !minutes(c.remainingMinutes) ||
        !object(c.customFields) || Object.keys(c.customFields).some((id) => !defs.has(id))) return false
  }
  const visited = new Set<string>()
  for (const id of cards.keys()) {
    const chain = new Set<string>()
    let next: string | null = id
    while (next !== null && !visited.has(next)) {
      const card = cards.get(next)
      if (!card || chain.has(next)) return false
      chain.add(next)
      next = card.parentId as string | null
    }
    for (const seen of chain) visited.add(seen)
  }
  for (const c of comments.values()) {
    if (!str(c.cardId) || !cards.has(c.cardId) || !nullable(c.parentId) || !str(c.author) ||
        !str(c.body) || !str(c.createdAt) || !nullable(c.editedAt) || !object(c.reactions) ||
        Object.values(c.reactions).some((v) => !strings(v) || new Set(v).size !== v.length)) return false
    if (str(c.parentId)) {
      const parent = comments.get(c.parentId)
      if (parent?.parentId !== null || parent.cardId !== c.cardId) return false
    }
  }
  const pairs = new Map<string, ObjectValue[]>(), directed = new Set<string>()
  for (const l of b.links) {
    if (!nonempty(l.pair) || !str(l.cardId) || !str(l.linkedId) || !cards.has(l.cardId) || !cards.has(l.linkedId) ||
        l.cardId === l.linkedId || !str(l.type) || !Object.hasOwn(INVERSE_LINK, l.type)) return false
    const key = JSON.stringify([l.cardId, l.linkedId, l.type])
    const pair = pairs.get(l.pair) ?? []
    if (pair.length === 2 || directed.has(key)) return false
    directed.add(key)
    pair.push(l)
    pairs.set(l.pair, pair)
  }
  for (const [a, z] of pairs.values()) {
    if (!a || !z || a.cardId !== z.linkedId || a.linkedId !== z.cardId ||
        INVERSE_LINK[a.type as keyof typeof INVERSE_LINK] !== z.type) return false
  }
  if (b.activity.some((a) => !nonempty(a.cardId) || !str(a.actor) || !str(a.at) || !object(a.payload))) return false

  // Only the projector's allowlist may cross the wire. It also screens paths,
  // sessions, and secret formats. Compare rather than silently sanitizing.
  const candidate = orderedBoard(b as unknown as SharedBoard)
  const projected = projectBoard(candidate)
  return !projected.quarantined.length && !projected.rewrittenTexts && equal(projected.board, candidate)
}

const orderedBoard = (b: SharedBoard): SharedBoard => {
  const sort = <T extends { id: string }>(list: T[]) => [...list].sort((a, z) => order(a.id, z.id))
  return { ...b, cards: sort(b.cards), customFieldDefs: sort(b.customFieldDefs),
    comments: sort(b.comments).map((c) => ({ ...c, reactions: Object.fromEntries(
      Object.entries(c.reactions).map(([key, people]) => [key, [...people].sort(order)]),
    ) })), links: sort(b.links), activity: sort(b.activity) }
}

function validConflicts(v: unknown): v is Conflict[] {
  return entities(v) && v.length <= MAX_REMOTE_CONFLICTS && v.every((c) =>
    exact(c, "id opId entity field kept attempted reason actor createdAt") && nonempty(c.opId) &&
    object(c.entity) && exact(c.entity, "kind id") && nonempty(c.entity.id) &&
    oneOf(["card", "column", "comment", "field", "link", "activity"], c.entity.kind) &&
    nonempty(c.field) && nonempty(c.reason) && str(c.actor) && str(c.createdAt))
}

function validAccepted(v: unknown): v is Accepted {
  return object(v) && Object.entries(v).every(([replicaId, receipt]) =>
    identifier(replicaId) && object(receipt) && exact(receipt, "ids") &&
    strings(receipt.ids) && receipt.ids.length <= MAX_ACCEPTED_IDS &&
    new Set(receipt.ids).size === receipt.ids.length &&
    receipt.ids.every((id) => operationId(id)?.replicaId === replicaId))
}

export function validateRemote(bytes: string | Uint8Array, expected: { boardId: string }):
  { value: RemoteDocument } | { error: DocumentError } {
  if ((str(bytes) ? Buffer.byteLength(bytes) : bytes.byteLength) > MAX_REMOTE_BYTES) return { error: "oversize" }
  let doc: unknown
  try {
    doc = JSON.parse(str(bytes) ? bytes : new TextDecoder("utf-8", { fatal: true }).decode(bytes))
  } catch { return { error: "corrupt" } }
  if (!object(doc)) return { error: "corrupt" }
  if (doc.schema !== 2) return { error: "schema" }
  if (doc.boardId !== expected.boardId) return { error: "board_id" }
  try {
    // SharedBoard has no notifications field; accept an explicitly empty
    // legacy list, never any notification data.
    if (object(doc.board) && Array.isArray(doc.board.notifications) && !doc.board.notifications.length) delete doc.board.notifications
    if (object(doc.accepted) && Object.values(doc.accepted).some((r) => object(r) && Object.hasOwn(r, "floor"))) {
      return { error: "schema" }
    }
    const candidate = normalizeRemoteMoveNames(doc)
    if (!object(candidate)) return { error: "unsafe" }
    const normalized = candidate
    if (!exact(normalized, "schema boardId board accepted conflicts updatedAt") ||
        !identifier(normalized.boardId) || !stamp(normalized.updatedAt) ||
        !safeTree(normalized) || !validAccepted(normalized.accepted) ||
        !validConflicts(normalized.conflicts) || !isCleanJson(normalized) ||
        !validBoard(normalized.board)) return { error: "unsafe" }
    return { value: { schema: 2, boardId: normalized.boardId, board: orderedBoard(normalized.board),
      accepted: normalized.accepted, conflicts: normalized.conflicts, updatedAt: normalized.updatedAt } }
  } catch { return { error: "unsafe" } }
}

/** Column order and conflict append order are meaningful; other entity order is canonical. */
export function encodeRemote(boardId: string, board: SharedBoard, accepted: Accepted,
  conflicts: readonly Conflict[], updatedAt?: string): string {
  return encodeChecked(boardId, board, accepted, conflicts, updatedAt).text
}

// Keep the validated parse of the exact outgoing bytes for the publisher.
function encodeChecked(boardId: string, board: SharedBoard, accepted: Accepted,
  conflicts: readonly Conflict[], updatedAt?: string) {
  try {
    const sharedBoard = { ...board, activity: board.activity.map(stripMoveNameSnapshots) }
    const sharedConflicts = conflicts.map((conflict) => conflict.entity.kind === "activity" ? {
      ...conflict,
      kept: stripMoveNamesFromUnknown(conflict.kept),
      attempted: stripMoveNamesFromUnknown(conflict.attempted),
    } : conflict)
    if (!safeTree(sharedBoard) || !safeTree(accepted) || !safeTree(sharedConflicts)) throw new GitHubError("unsafe")
    let latest = EPOCH
    if (updatedAt === undefined) {
      const take = (at: unknown) => { if (stamp(at) && at > latest) latest = at }
      for (const card of sharedBoard.cards) { take(card.createdAt); take(card.updatedAt); take(card.completedAt) }
      for (const comment of sharedBoard.comments) { take(comment.createdAt); take(comment.editedAt) }
      for (const a of sharedBoard.activity) take(a.at)
      for (const c of sharedConflicts) take(c.createdAt)
    }
    const text = stableStringify({ schema: 2, boardId, board: orderedBoard(sharedBoard), accepted,
      conflicts: sharedConflicts.slice(-MAX_REMOTE_CONFLICTS), updatedAt: updatedAt ?? latest })
    const checked = validateRemote(text, { boardId })
    if ("error" in checked) throw new GitHubError(checked.error === "oversize" ? "oversize" : "unsafe")
    return { text, nextDocument: checked.value }
  } catch (error) {
    if (error instanceof GitHubError) throw error
    throw new GitHubError("unsafe")
  }
}

const messages = {
  auth: "GitHub sign-in or repository access is unavailable.",
  missing: "The GitHub repository, branch, or board file is missing or inaccessible.",
  private: "The GitHub repository must be private.",
  rate_limit: "GitHub has limited requests. Wait before trying again.",
  timeout: "The GitHub request timed out. Read back before retrying a write.",
  unsafe: "The GitHub binding, history, response, or board is unsafe.",
  oversize: "This board is larger than the sync size limit. Nothing was published; queued edits are still saved locally.",
  schema: "Unsupported shared-board format. Update the Kanban plugin on every computer. Nothing was published.",
  receipt_window_full: "The shared board’s receipt window is full. Nothing was published; queued edits are still saved locally.",
  receipt_epoch_invalid: "The sealed Kanban receipts are missing, corrupt, or inconsistent. Nothing was published.",
  conflict: "The GitHub branch moved. Read the latest board before retrying.",
  legacy_layout: "This repository still uses the old one-file-per-branch layout. Migrate it explicitly before syncing.",
  not_default_branch: "Every Kanban board must live on the repository's default branch. Nothing was changed.",
  unknown: "The GitHub request failed.",
} as const
export class GitHubError extends Error {
  constructor(readonly code: keyof typeof messages, readonly retryAfterMs?: number) { super(messages[code]) }
}

export type CommandRunner = (argv: string[], input?: string, stdoutCap?: number, signal?: AbortSignal) =>
  Promise<{ code: number; stdout: string; stderr: string }>
const STDOUT_CAP = MAX_REMOTE_BYTES + 64 * 1024
const MAX_BLOB_BASE64 = 4 * Math.ceil(MAX_REMOTE_BYTES / 3)
// GitHub wraps base64 in its JSON envelope. Bound the encoded response without
// raising the document limit or the output limit for any other request.
const BLOB_STDOUT_CAP = MAX_BLOB_BASE64 + 4 * Math.ceil(MAX_BLOB_BASE64 / 60) + 64 * 1024
const STDERR_CAP = 6 * 1024 * 1024
const TIMEOUT_MS = 15_000

/** The child surface runGh uses; a real ChildProcess satisfies it. */
export type GhProcess = {
  stdout: { on(event: string, listener: (...args: any[]) => void): unknown }
  stderr: { on(event: string, listener: (...args: any[]) => void): unknown }
  stdin: { on(event: string, listener: (...args: any[]) => void): unknown; end(input?: string): unknown }
  on(event: string, listener: (...args: any[]) => void): unknown
  kill(signal?: NodeJS.Signals | number): boolean
}
export type GhSpawnOptions = {
  shell: false
  windowsHide: true
  stdio: ["pipe", "pipe", "pipe"]
  signal?: AbortSignal
  env: NodeJS.ProcessEnv
}
/** One gh launch. Production spawns the real child; the fault suite scripts one. */
export type GhLaunch = (command: string, argv: string[], options: GhSpawnOptions) => GhProcess
export type GhRuntime = {
  launch?: GhLaunch
  verifyFallback?: () => Promise<string | null>
  /** Test seam only; production bounds the whole request with TIMEOUT_MS. */
  timeoutMs?: number
}
const nodeLaunch: GhLaunch = (command, argv, options) => spawn(command, argv, options)

export function createGhCommandRunner(runtime: GhRuntime = {}): CommandRunner {
  const launchGh = runtime.launch ?? nodeLaunch
  const verifyFallback = runtime.verifyFallback ?? resolveVerifiedGh
  const timeoutMs = runtime.timeoutMs ?? TIMEOUT_MS
  return (argv, input, stdoutCap = STDOUT_CAP, signal) => new Promise((resolve, reject) => {
    // Ignore ambient token/host overrides; the reserved token is supplied only to this child.
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
      !/^(?:GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|OPENCODE_KANBAN_GITHUB_TOKEN|GH_PROMPT_DISABLED|GH_HOST|GH_DEBUG|DEBUG)$/i.test(k)))
    const token = process.env.OPENCODE_KANBAN_GITHUB_TOKEN
    let finished = false
    let active: GhProcess | undefined
    let attempt = 0
    const finish = (error?: GitHubError) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      if (error) {
        active?.kill("SIGKILL")
        reject(error)
      }
    }
    const timer = setTimeout(() => finish(new GitHubError("timeout")), timeoutMs)
    const stdout: Buffer[] = [], stderr: Buffer[] = []
    function capture(target: Buffer[], cap: number) {
      let size = 0
      return (chunk: Buffer) => {
        if (finished) return
        size += chunk.length
        if (size > cap) finish(new GitHubError("oversize"))
        else target.push(chunk)
      }
    }
    // gh from PATH is always first and is the only choice unless that spawn
    // itself reports ENOENT. The pinned helper is verified before it is used,
    // and it is tried at most once: never after a process started, and never
    // again after a fallback attempt.
    function launch(command: string, fallback: boolean) {
      if (finished) return
      const generation = ++attempt
      let started = false, abandoned = false
      const current = () => !finished && !abandoned && generation === attempt
      const child = launchGh(command, argv, {
        shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], signal,
        env: { ...env, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_DEBUG: "api", ...(token && { GH_TOKEN: token }) },
      })
      active = child
      child.stdout.on("data", capture(stdout, stdoutCap))
      child.stderr.on("data", capture(stderr, STDERR_CAP))
      child.stdin.on("error", () => { /* closed stdin is reported by the child exit */ })
      child.on("spawn", () => { started = true })
      child.on("error", (e: NodeJS.ErrnoException) => {
        if (!current()) return
        if (!fallback && !started && e.code === "ENOENT") {
          abandoned = true
          void verifyFallback().then((verified) => {
            if (finished || generation !== attempt) return
            if (verified) launch(verified, true)
            else finish(new GitHubError("auth"))
          }, () => finish(new GitHubError("auth")))
          return
        }
        finish(new GitHubError(e.code === "ENOENT" ? "auth" : "unknown"))
      })
      child.on("close", (code: number | null) => {
        if (!current()) return
        try {
          // Verify UTF-8 without stripping the BOM; raw bytes must hash unchanged.
          const output = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(stdout))
          finish()
          resolve({ code: code ?? 1, stdout: output, stderr: Buffer.concat(stderr).toString("utf8") })
        } catch { finish(new GitHubError("unsafe")) }
      })
      child.stdin.end(input)
    }
    launch("gh", false)
  })
}
const runGh = createGhCommandRunner()

type RepoRef = SyncConfig["repo"]
/** One file in an atomic commit. A board plus its index are written together or not at all. */
export type FileChange = { path: string; text: string }
export type CommitRequest = {
  branch: string
  expectedHead: string
  message: string
} & (
  | { path: string; text: string; files?: never }
  | { files: readonly FileChange[]; path?: never; text?: never }
)
export const MAX_COMMIT_FILES = 64
// One board document plus the index and sealed receipt epochs in the same
// commit. Derived from the document cap so the two cannot drift; base64
// expansion must stay below GitHub's practical request size.
export const MAX_COMMIT_BYTES = MAX_REMOTE_BYTES + 4 * 1024 * 1024
export type RemoteValue = { value: RemoteDocument; commit: string; sealed?: Accepted }
export type ReplayCommit = (ref: RepoRef, request: CommitRequest, batches: readonly EpochBatch[],
  observed: RemoteValue) => Promise<{ head: string }>
/** A conditional REST answer. `notModified` means GitHub replied 304: no body, no decode. */
export type ConditionalPoll<T> =
  | { notModified: true; pollAfterMs?: number }
  | { notModified: false; value: T; etag?: string; pollAfterMs?: number }
/** On 304, only exact-path Git metadata can supply a verified blob ID. */
export type DocumentProbe<T> = ConditionalPoll<T> & { verifiedBlob?: string }
/** One entry of a repository directory listing. Only files and directories are exposed. */
export type DirectoryEntry = { path: string; type: "file" | "dir" }
export interface GitHubTransport {
  /** Desktop only, after separate consent. Never repair or replace an existing branch. */
  prepareDataBranch?(repo: RepoRef, defaultBranch: string, signal: AbortSignal): Promise<void>
  locate?(name: string): Promise<{ repo: RepoRef; defaultBranch: string }>
  repo(ref: RepoRef): Promise<{ id: string; private: boolean; defaultBranch: string }>
  head(ref: RepoRef, branch: string): Promise<string | null>
  read(ref: RepoRef, branch: string, path: string, atCommit?: string): Promise<{ text: string; commit: string; blob: string }>
  /** A directory listing at an exact commit. Read-only and optional; used by verify/status only. */
  list?(ref: RepoRef, branch: string, path: string, atCommit?: string): Promise<{ entries: DirectoryEntry[]; commit: string }>
  proveAbsent?(ref: RepoRef, path: string, commit: string): Promise<void>
  proveRootsAbsent?(ref: RepoRef, roots: readonly string[], commit: string): Promise<void>
  /** Create only; never update an existing branch. Used for an explicit migration backup. */
  createBackupBranch?(ref: RepoRef, branch: string, head: string): Promise<void>
  commit(ref: RepoRef, request: CommitRequest): Promise<{ head: string }>
  check(ref: RepoRef): Promise<{ connected: boolean; private: boolean; account: string; writeAccess: "verified" | "unverified" }>
  /** Worker must prove that a newly observed head extends its saved last good head. */
  assertDescendant(ref: RepoRef, previous: string, current: string): Promise<void>
  /** Cheap branch-head check with If-None-Match. The worker falls back to `head` when absent. */
  probeHead?(ref: RepoRef, branch: string, etag?: string, live?: { previous?: string }): Promise<ConditionalPoll<{ head: string | null }>>
  /** A 200 supplies verified bytes and their raw Git blob ID, before layout decoding. */
  probeDocument?(ref: RepoRef, branch: string, path: string, atCommit: string, etag?: string):
    Promise<DocumentProbe<{ text: string; commit: string; blob: string }>>
}

const repoName = /^[a-z0-9]+(?:-[a-z0-9]+)*\/(?!\.{1,2}$)[a-z0-9_.-]+$/i
const oid = (v: unknown): v is string => str(v) && /^[a-f0-9]{40}$/.test(v)
const segments = (value: string) => value.split("/").map(encodeURIComponent).join("/")
const safeRefPart = (v: unknown): v is string => nonempty(v) && v.length <= 512 && validUnicode(v) && !/[\x00-\x1f\x7f]/.test(v)
const safeBranch = (v: unknown): v is string => safeRefPart(v) && v !== "@" &&
  !/[\s~^:?*\[\\]|\.\.|@\{|\.$/.test(v) &&
  v.split("/").every((p) => p && !p.startsWith(".") && !p.endsWith(".lock"))
const safePath = (v: unknown): v is string => safeRefPart(v) && !/[\\:%]/.test(v) &&
  v.split("/").every((p) => p && !/^\.{1,2}$|^\.git(?:hub)?$/i.test(p))
const fail = (code: GitHubError["code"]): never => { throw new GitHubError(code) }
const blobId = (bytes: Buffer) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex")
function parseObject(text: string): ObjectValue {
  try {
    const value: unknown = JSON.parse(text)
    if (object(value)) return value
  } catch { /* never forward parse diagnostics */ }
  return fail("unsafe")
}

type HTTP = { status?: number; headers: string; body: string }
function splitHTTP(stdout: string): HTTP {
  const status = /^HTTP\/[\d.]+\s+(\d{3})[^\r\n]*\r?\n/i.exec(stdout)
  if (!status) return { headers: "", body: stdout }
  const boundary = /\r?\n\r?\n/.exec(stdout)
  if (!boundary) return fail("unsafe")
  return { status: Number(status[1]), headers: stdout.slice(status[0].length, boundary.index),
    body: stdout.slice(boundary.index + boundary[0].length) }
}
const header = (text: string, key: string) =>
  new RegExp(`^(?:[<*] )?${key}:[ \\t]*([^\\r\\n]+)`, "im").exec(text)?.[1]?.trim()
// An If-None-Match value is only an ETag. Refuse anything that could split a header.
const safeEtag = (v: unknown): v is string => str(v) && /^[\x21-\x7e]{1,256}$/.test(v) && !v.includes("\n")
/** GitHub's x-poll-interval is a floor, never the whole cadence. */
function pollInterval(headers: string) {
  const seconds = Number(header(headers, "x-poll-interval"))
  return Number.isFinite(seconds) && seconds > 0 ? Math.max(15_000, Math.min(3_600_000, Math.round(seconds * 1000))) : undefined
}
function retryDelay(headers: string, now: number) {
  const retry = header(headers, "retry-after")
  const reset = header(headers, "x-ratelimit-reset")
  const since = (date: number) => Number.isFinite(date) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, date - now)) : undefined
  const retryMs = retry === undefined ? undefined : /^\d+$/.test(retry)
    ? since(now + Number(retry) * 1000) : since(Date.parse(retry))
  const resetMs = reset && /^\d+$/.test(reset) && header(headers, "x-ratelimit-remaining") === "0"
    ? since(Number(reset) * 1000) : undefined
  return retryMs === undefined && resetMs === undefined ? 60_000 : Math.max(retryMs ?? 0, resetMs ?? 0)
}

const CREATE = `mutation($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) { commit { oid } }
}`
const CREATE_REF = `mutation($input: CreateRefInput!) {
  createRef(input: $input) { ref { name prefix target { oid } } }
}`
const DATA_BRANCH = "kanban/data"
const DATA_STATE = `query($repo: ID!, $ref: String!) {
  node(id: $repo) { ... on Repository {
    id nameWithOwner isPrivate viewerPermission
    defaultBranchRef { name prefix target { __typename oid } }
    ref(qualifiedName: $ref) { name prefix target { __typename oid } }
  } }
}`

// Each directory has exactly one child. Rebuild Git's tree fingerprints
// bottom-up so even one extra file or a changed mode invalidates the root.
function indexTreeId(content: string) {
  let sha = blobId(Buffer.from(content))
  for (const entry of ["100644 index.json", "40000 boards", "40000 .kanban"]) {
    const bytes = Buffer.concat([Buffer.from(`${entry}\0`), Buffer.from(sha, "hex")])
    sha = createHash("sha1").update(`tree ${bytes.length}\0`).update(bytes).digest("hex")
  }
  return sha
}
const FIND_BRANCH = `query($repo: ID!, $ref: String!) {
  node(id: $repo) { ... on Repository {
    id nameWithOwner isPrivate
    ref(qualifiedName: $ref) { id name prefix target { oid } }
  } }
}`
const graphqlErrors = (response: ObjectValue): ObjectValue[] => {
  if (!Object.hasOwn(response, "errors")) return []
  if (!Array.isArray(response.errors) || !response.errors.every(object)) return fail("unsafe")
  return response.errors
}
export function createGitHubTransport(run: CommandRunner = runGh, now: () => number = Date.now): GitHubTransport {
  async function apiResponse(endpoint: string, args: string[] = [], input?: string, etag?: string, stdoutCap = STDOUT_CAP,
    signal?: AbortSignal, expectedStatus = 200) {
    if (signal?.aborted) return fail("unsafe")
    if (etag !== undefined && !safeEtag(etag)) return fail("unsafe")
    let result
    try {
      result = await run(["api", "--hostname", "github.com", "--include",
        ...(etag === undefined ? [] : ["-H", `If-None-Match: ${etag}`]), ...args, endpoint], input, stdoutCap, signal)
    } catch (error) {
      if (error instanceof GitHubError) throw new GitHubError(error.code, error.retryAfterMs)
      return fail("unknown")
    }
    if (signal?.aborted) return fail("unsafe")
    if (result.code === 124) return fail("timeout")
    if (Buffer.byteLength(result.stdout) > stdoutCap || Buffer.byteLength(result.stderr) > STDERR_CAP) return fail("unsafe")
    const { status, headers, body } = splitHTTP(result.stdout)
    const diagnostic = result.stderr
    const http = status ?? Number(/\bHTTP (\d{3})\b/i.exec(diagnostic)?.[1])
    // gh prints a final 304 on stderr and can exit nonzero for it.
    const notModified = etag !== undefined && (status === 304 ||
      status === undefined && http === 304 && /^gh: HTTP 304\b/im.test(diagnostic))
    // gh can follow redirects before writing --include headers. Its API trace
    // observes intermediate responses. Reject any redirect, including same-host.
    if (status && status >= 300 && status < 400 && !notModified || header(headers, "location") ||
        header(diagnostic, "location") ||
        [...diagnostic.matchAll(/^(?:[<*] )?HTTP\/[\d.]+\s+(3\d\d)\b|\bHTTP (3\d\d)\b/gim)]
          .some((match) => !notModified || (match[1] ?? match[2]) !== "304") ||
        [...diagnostic.matchAll(/^\* Request to (\S+)/gm)].some((m) => !/^https:\/\/api\.github\.com\//.test(m[1]!))) return fail("unsafe")
    const responseHeaders = `${headers}\n${diagnostic}`
    if (notModified) return { http: 304 as const, headers: responseHeaders, body: "" }
    if (http === 304) return fail("unsafe")
    const rateLimited = () => new GitHubError("rate_limit", retryDelay(responseHeaders, now()))
    if (http === 429 || (http === 403 || result.code !== 0) &&
        (header(responseHeaders, "retry-after") || header(responseHeaders, "x-ratelimit-remaining") === "0" ||
          /\b(?:rate.limit(?:ed| exceeded)?|abuse detection)\b/i.test(diagnostic))) throw rateLimited()
    if (http === 401 || http === 403 || /\b(?:gh auth login|bad credentials)\b/i.test(diagnostic)) return fail("auth")
    if (http === 404 || http === 410) return fail("missing")
    if (http === 409) return fail("conflict")
    // gh exits nonzero for GraphQL errors even when the HTTP request succeeded.
    if (endpoint === "graphql" && (!status || status === 200)) {
      if (result.code !== 0 && !body.trim() &&
          /^gh: expected (?:the )?branch to point to .*but (?:it )?now points to/im.test(diagnostic)) return fail("conflict")
      if (result.code !== 0 && !body.trim()) return fail("unknown")
      const response = parseObject(body)
      const errors = graphqlErrors(response)
      if (errors.some((e) => e.type === "RATE_LIMITED")) throw rateLimited()
      if (errors.some((e) => e.type === "FORBIDDEN" || e.type === "UNAUTHORIZED")) return fail("auth")
      if (errors.some((e) => e.type === "NOT_FOUND")) return fail("missing")
      if (errors.length && errors.every((e) => e.type === "STALE_DATA" ||
          str(e.message) && /expected (?:the )?branch to point to .*but (?:it )?now points to/i.test(e.message))) return fail("conflict")
      if (errors.length) return fail("unknown")
    }
    if (result.code !== 0 || (status !== undefined || signal !== undefined) && status !== expectedStatus) return fail("unknown")
    return { http: http ?? 200, headers: responseHeaders, body }
  }
  async function api(endpoint: string, args: string[] = [], input?: string, stdoutCap?: number) {
    const response = await apiResponse(endpoint, args, input, undefined, stdoutCap)
    if (response.http === 304) return fail("unsafe")
    return response.body
  }
  const graphql = async (request: unknown, signal?: AbortSignal) =>
    parseObject((await apiResponse("graphql", ["--method", "POST", "--input", "-"], JSON.stringify(request),
      undefined, STDOUT_CAP, signal)).body)
  async function createRef(nodeId: string, branch: string, head: string, signal?: AbortSignal) {
    const response = await graphql({ query: CREATE_REF, variables: {
      input: { repositoryId: nodeId, name: `refs/heads/${branch}`, oid: head },
    } }, signal)
    const payload = object(response.data) ? response.data.createRef : undefined
    const created = object(payload) ? payload.ref : undefined
    if (!object(created) || created.name !== branch || created.prefix !== "refs/heads/" ||
        !object(created.target) || created.target.oid !== head) return fail("unsafe")
  }
  async function metadataFor(name: string, signal?: AbortSignal) {
    if (!safeRefPart(name) || !repoName.test(name)) return fail("unsafe")
    const endpoint = `repos/${name}`
    const metadata = parseObject((await apiResponse(endpoint, [], undefined, undefined, STDOUT_CAP, signal)).body)
    if (!safeRefPart(metadata.full_name) || !repoName.test(metadata.full_name) ||
        metadata.full_name.toLowerCase() !== name.toLowerCase() || !safeBranch(metadata.default_branch) ||
        !count(metadata.id) || metadata.id < 1) return fail("unsafe")
    if (metadata.private !== true || metadata.visibility !== undefined && metadata.visibility !== "private") return fail("private")
    return { endpoint, id: String(metadata.id), nameWithOwner: metadata.full_name, private: true, defaultBranch: metadata.default_branch,
      permissions: object(metadata.permissions) ? metadata.permissions : undefined, nodeId: metadata.node_id }
  }
  async function verified(ref: RepoRef, signal?: AbortSignal) {
    if (!safeRefPart(ref.id) || !/^[1-9]\d*$/.test(ref.id)) return fail("unsafe")
    const metadata = await metadataFor(ref.nameWithOwner, signal)
    // metadataFor already checked the full name case-insensitively.
    if (metadata.id !== ref.id) return fail("unsafe")
    return metadata
  }
  async function branchHead(endpoint: string, branch: string) {
    if (!safeBranch(branch)) return fail("unsafe")
    const response = parseObject(await api(`${endpoint}/git/ref/heads/${segments(branch)}`))
    if (response.ref !== `refs/heads/${branch}` || !object(response.object) ||
        response.object.type !== "commit" || !oid(response.object.sha)) return fail("unsafe")
    return response.object.sha
  }
  async function fileMetadata(file: string, path: string) {
    const entry = parseObject(await api(file, ["-H", "Accept: application/vnd.github.object+json"]))
    if (entry.type !== "file" || entry.path !== path || !count(entry.size) || !oid(entry.sha)) return fail("unsafe")
    if (entry.size > MAX_REMOTE_BYTES) return fail("oversize")
    return { size: entry.size, sha: entry.sha }
  }
  async function readVerifiedFile(endpoint: string, file: string, path: string, raw: string) {
    const bytes = Buffer.from(raw, "utf8")
    if (bytes.length > MAX_REMOTE_BYTES) return fail("oversize")
    const entry = await fileMetadata(file, path)
    if (entry.size === bytes.length && entry.sha === blobId(bytes)) {
      return { text: raw, blob: entry.sha, usedRaw: true }
    }

    // The Contents representation can differ from the stored bytes. Never use
    // it in that case: retrieve the object named by the exact-commit metadata
    // from the same verified repository and check its bytes independently.
    const storedObject = parseObject(await api(`${endpoint}/git/blobs/${entry.sha}`,
      ["-H", "Accept: application/vnd.github+json"], undefined, BLOB_STDOUT_CAP))
    return decodeBlob(storedObject, entry.sha, entry.size)
  }
  function decodeBlob(storedObject: ObjectValue, sha: string, size: number) {
    if (storedObject.sha !== sha || storedObject.size !== size || storedObject.encoding !== "base64" ||
        !str(storedObject.content)) {
      return fail("unsafe")
    }
    const encoded = storedObject.content.replace(/\r?\n/g, "")
    if (encoded.length !== 4 * Math.ceil(size / 3)) return fail("unsafe")
    const stored = Buffer.from(encoded, "base64")
    if (stored.length !== size || stored.toString("base64") !== encoded || blobId(stored) !== sha) {
      return fail("unsafe")
    }
    let text: string
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(stored)
    } catch { return fail("unsafe") }
    return { text, blob: sha, usedRaw: false }
  }
  async function commitTree(endpoint: string, commit: string) {
    const anchor = parseObject(await api(`${endpoint}/git/commits/${commit}`))
    if (anchor.sha !== commit || !object(anchor.tree) || !oid(anchor.tree.sha)) return fail("unsafe")
    return anchor.tree.sha
  }
  async function entriesAt(endpoint: string, tree: string) {
    const listing = parseObject(await api(`${endpoint}/git/trees/${tree}`))
    if (listing.sha !== tree || listing.truncated !== false || !Array.isArray(listing.tree) ||
        !listing.tree.every((item) => object(item) && str(item.path))) return fail("unsafe")
    return listing.tree
  }
  return {
    async locate(name) {
      const { id, nameWithOwner, defaultBranch } = await metadataFor(name)
      return { repo: { id, nameWithOwner }, defaultBranch }
    },
    async repo(ref) {
      const { id, private: visibility, defaultBranch } = await verified(ref)
      return { id, private: visibility, defaultBranch }
    },
    async head(ref, branch) {
      const { endpoint } = await verified(ref)
      try { return await branchHead(endpoint, branch) } catch (error) {
        if (!(error instanceof GitHubError) || error.code !== "missing") throw error
        await verified(ref) // Distinguish a missing branch from a newly inaccessible repository.
        return null
      }
    },
    async probeHead(ref, branch, etag, live) {
      if (!safeBranch(branch) || etag !== undefined && !safeEtag(etag)) return fail("unsafe")
      // The fastest preset uses one authenticated GitHub GraphQL read. Check
      // the identity and visibility in the same response as the exact Git ref.
      // Never reuse a REST validator or a peer's unverified head here.
      if (live) {
        if (!safeRefPart(ref.nameWithOwner) || !repoName.test(ref.nameWithOwner) ||
            !safeRefPart(ref.id) || !/^[1-9]\d*$/.test(ref.id)) return fail("unsafe")
        const [owner, name] = ref.nameWithOwner.split("/")
        const query = `query BoardHead($owner:String!, $name:String!, $ref:String!) {
          repository(owner:$owner, name:$name) {
            databaseId nameWithOwner isPrivate visibility
            ref(qualifiedName:$ref) { prefix name target { __typename oid } }
          }
        }`
        const response = await apiResponse("graphql", ["--method", "POST", "--input", "-"],
          JSON.stringify({ query, variables: { owner, name, ref: `refs/heads/${branch}` } }))
        const { data } = parseObject(response.body)
        if (!object(data) || !object(data.repository)) return fail("unsafe")
        const repo = data.repository
        if (!count(repo.databaseId) || String(repo.databaseId) !== ref.id ||
            !str(repo.nameWithOwner) || repo.nameWithOwner.toLowerCase() !== ref.nameWithOwner.toLowerCase()) return fail("unsafe")
        if (repo.isPrivate !== true || repo.visibility !== "PRIVATE") return fail("private")
        const pollAfterMs = pollInterval(response.headers)
        if (repo.ref === null) return { notModified: false, value: { head: null }, pollAfterMs }
        if (!object(repo.ref) || repo.ref.prefix !== "refs/heads/" || repo.ref.name !== branch ||
            !object(repo.ref.target) || repo.ref.target.__typename !== "Commit" || !oid(repo.ref.target.oid)) return fail("unsafe")
        const head = repo.ref.target.oid
        return head === live.previous ? { notModified: true, pollAfterMs }
          : { notModified: false, value: { head }, pollAfterMs }
      }
      const { endpoint } = await verified(ref)
      const path = `${endpoint}/git/ref/heads/${segments(branch)}`
      let response: Awaited<ReturnType<typeof apiResponse>>
      try { response = await apiResponse(path, [], undefined, etag) } catch (error) {
        if (!(error instanceof GitHubError) || error.code !== "missing") throw error
        await verified(ref) // A missing branch is not an inaccessible repository.
        return { notModified: false, value: { head: null } }
      }
      if (response.http === 304) return { notModified: true, pollAfterMs: pollInterval(response.headers) }
      const value = parseObject(response.body)
      const sha = object(value.object) ? value.object.sha : undefined
      if (value.ref !== `refs/heads/${branch}` || !object(value.object) || value.object.type !== "commit" || !oid(sha)) {
        return fail("unsafe")
      }
      return { notModified: false, value: { head: sha }, etag: header(response.headers, "etag"),
        pollAfterMs: pollInterval(response.headers) }
    },
    async probeDocument(ref, branch, path, atCommit, etag) {
      if (!safeBranch(branch) || !safePath(path) || !oid(atCommit) || etag !== undefined && !safeEtag(etag)) return fail("unsafe")
      const { endpoint } = await verified(ref)
      const file = `${endpoint}/contents/${segments(path)}?ref=${atCommit}`
      const response = await apiResponse(file, ["-H", "Accept: application/vnd.github.raw+json"], undefined, etag)
      if (response.http === 304) {
        const { sha } = await fileMetadata(file, path)
        return { notModified: true, verifiedBlob: sha, pollAfterMs: pollInterval(response.headers) }
      }
      const { text, blob, usedRaw } = await readVerifiedFile(endpoint, file, path, response.body)
      // The raw ETag describes the rejected representation, not the verified blob.
      return { notModified: false, value: { text, commit: atCommit, blob },
        ...(usedRaw && { etag: header(response.headers, "etag") }),
        pollAfterMs: pollInterval(response.headers) }
    },
    async read(ref, branch, path, atCommit) {
      if (!safeBranch(branch) || !safePath(path) || atCommit !== undefined && !oid(atCommit)) return fail("unsafe")
      const { endpoint } = await verified(ref)
      const commit = atCommit ?? await branchHead(endpoint, branch)
      const file = `${endpoint}/contents/${segments(path)}?ref=${commit}`
      // Sealed receipts fit GitHub's inline Contents limit. Verify the
      // bytes in that response instead of downloading the same file twice.
      if (/^(?:\.kanban\/)?receipts\/[a-f0-9]{64}\/epoch-[1-9]\d*\.json$/.test(path)) {
        const entry = parseObject(await api(file, ["-H", "Accept: application/vnd.github.object+json"]))
        if (entry.type !== "file" || entry.path !== path || !count(entry.size) || !oid(entry.sha)) return fail("unsafe")
        if (entry.size > MAX_EPOCH_BYTES) return fail("oversize")
        const { text, blob } = decodeBlob(entry, entry.sha, entry.size)
        return { text, commit, blob }
      }
      const raw = await api(file, ["-H", "Accept: application/vnd.github.raw+json"])
      const { text, blob } = await readVerifiedFile(endpoint, file, path, raw)
      return { text, commit, blob }
    },
    async list(ref, branch, path, atCommit) {
      if (!safeBranch(branch) || !safePath(path) || atCommit !== undefined && !oid(atCommit)) return fail("unsafe")
      const { endpoint } = await verified(ref)
      const commit = atCommit ?? await branchHead(endpoint, branch)
      let body: string
      try {
        body = await api(`${endpoint}/contents/${segments(path)}?ref=${commit}`, ["-H", "Accept: application/vnd.github.object+json"])
      } catch (error) {
        // A missing directory is an empty listing; an inaccessible repository is not.
        if (error instanceof GitHubError && error.code === "missing") return { entries: [], commit }
        throw error
      }
      let value: unknown
      try { value = JSON.parse(body) } catch { return fail("unsafe") }
      // With the object media type GitHub answers a directory as
      // `{ type: "dir", entries: [...] }`; a bare array is the default media
      // type's shape. Anything else (a file, a symlink, a malformed body) is
      // not a directory listing and fails closed.
      const items = Array.isArray(value)
        ? value
        : object(value) && value.type === "dir" && Array.isArray(value.entries) ? value.entries : undefined
      if (!items) return fail("unsafe")
      const entries: DirectoryEntry[] = []
      for (const item of items) {
        if (!object(item) || !str(item.path) || !str(item.type)) return fail("unsafe")
        if (!item.path.startsWith(`${path}/`)) return fail("unsafe")
        const name = item.path.slice(path.length + 1)
        if (!name || name.includes("/") || !safePath(item.path)) return fail("unsafe")
        // Symlinks and submodules are not board files and are never followed.
        if (item.type !== "file" && item.type !== "dir") continue
        entries.push({ path: item.path, type: item.type })
      }
      return { entries, commit }
    },
    async proveRootsAbsent(ref, roots, commit) {
      const names = [...roots]
      if (!oid(commit) || !names.length || names.some(name => !safePath(name) || name.includes("/"))) return fail("unsafe")
      const { endpoint } = await verified(ref)
      const entries = await entriesAt(endpoint, await commitTree(endpoint, commit))
      if (entries.some(item => names.includes(item.path))) return fail("unsafe")
    },
    async proveAbsent(ref, path, commit) {
      if (!safePath(path) || !oid(commit)) return fail("unsafe")
      const { endpoint } = await verified(ref)
      let tree = await commitTree(endpoint, commit)
      const parts = path.split("/")
      for (const [index, part] of parts.entries()) {
        const match = (await entriesAt(endpoint, tree)).filter((item) => item.path === part)
        if (!match.length) return
        const entry = match[0]
        if (match.length !== 1 || index === parts.length - 1 || entry.type !== "tree" || !oid(entry.sha)) return fail("unsafe")
        tree = entry.sha
      }
      return fail("unsafe")
    },
    async createBackupBranch(ref, branch, head) {
      if (!safeBranch(branch) || !oid(head)) return fail("unsafe")
      const { nodeId } = await verified(ref)
      if (!safeRefPart(nodeId) || !/^[a-z0-9_=-]+$/i.test(nodeId)) return fail("unsafe")
      await createRef(nodeId, branch, head)
    },
    async prepareDataBranch({ id, nameWithOwner }, defaultBranch, signal) {
      if (!signal || signal.aborted || !safeBranch(defaultBranch) || defaultBranch === DATA_BRANCH) return fail("unsafe")
      const ref = `refs/heads/${DATA_BRANCH}`
      async function state(expected?: { nodeId: string; head: string }, created?: string) {
        const meta = await verified({ id, nameWithOwner }, signal)
        const { nodeId } = meta
        if (meta.nameWithOwner !== nameWithOwner || meta.defaultBranch !== defaultBranch ||
            !safeRefPart(nodeId) || !/^[a-z0-9_=-]+$/i.test(nodeId) ||
            expected && nodeId !== expected.nodeId) return fail("unsafe")
        if (meta.permissions?.push !== true) return fail("auth")
        const result = await graphql({ query: DATA_STATE, variables: { repo: nodeId, ref } }, signal)
        const node = object(result.data) ? result.data.node : undefined
        if (!object(node) || node.id !== nodeId || node.nameWithOwner !== nameWithOwner ||
            node.isPrivate !== true) return fail("unsafe")
        if (!oneOf(["WRITE", "MAINTAIN", "ADMIN"], node.viewerPermission)) return fail("auth")
        const main = node.defaultBranchRef
        if (!object(main) || main.prefix !== "refs/heads/" || main.name !== defaultBranch ||
            !object(main.target) || main.target.__typename !== "Commit" || !oid(main.target.oid)) return fail("unsafe")
        const head = main.target.oid
        if (expected && expected.head !== head) return fail("conflict")
        // Only an explicit null in an error-free response proves absence.
        const data = node.ref
        if (created === undefined ? data !== null :
          !object(data) || data.prefix !== "refs/heads/" || data.name !== DATA_BRANCH ||
          !object(data.target) || data.target.__typename !== "Commit" || data.target.oid !== created) return fail("conflict")
        return { nodeId, head }
      }
      const initial = await state()
      // Address unreferenced objects by numeric ID, never by a reusable name.
      async function createObject(kind: "trees" | "commits", body: unknown) {
        const response = await apiResponse(`repositories/${id}/git/${kind}`, ["--method", "POST", "--input", "-"],
          JSON.stringify(body), undefined, STDOUT_CAP, signal, 201)
        return parseObject(response.body)
      }
      const content = encodeIndex(emptyIndex(new Date(now()).toISOString()))
      const tree = await createObject("trees", { tree: [
        { path: `.kanban/${INDEX_PATH}`, mode: "100644", type: "blob", content },
      ] })
      if (tree.sha !== indexTreeId(content)) return fail("unsafe")
      const commit = await createObject("commits", { message: "Initialize Kanban data", tree: tree.sha, parents: [] })
      if (!oid(commit.sha) || commit.sha === initial.head || !object(commit.tree) || commit.tree.sha !== tree.sha ||
          !Array.isArray(commit.parents) || commit.parents.length !== 0) return fail("unsafe")
      await state(initial)
      await createRef(initial.nodeId, DATA_BRANCH, commit.sha, signal)
      await state(initial, commit.sha)
      if (signal.aborted) return fail("unsafe")
    },
    async commit(ref, request) {
      const { branch, expectedHead, message } = request
      let files: readonly FileChange[] = request.files ?? [{ path: request.path, text: request.text }]
      if (!safeBranch(branch) || !oid(expectedHead) || !safeRefPart(message) ||
          files.length < 1 || files.length > MAX_COMMIT_FILES ||
          new Set(files.map((file) => file.path)).size !== files.length ||
          files.some((file) => !safePath(file.path))) {
        return fail("unsafe")
      }
      if (files.some((file) => Buffer.byteLength(file.text) > MAX_REMOTE_BYTES) ||
          files.reduce((size, file) => size + Buffer.byteLength(file.text), 0) > MAX_COMMIT_BYTES) {
        return fail("oversize")
      }
      try { if (!equal(message, cleanValue(message))) return fail("unsafe") } catch { return fail("unsafe") }
      // A single document is the old wire format; it must pass the full document rules
      // here as well. A multi-file commit is validated by its codec (for example the
      // board library) and only its transport-level shape is checked here.
      const documents = files.map((file): ObjectValue => parseObject(file.text))
      if (!request.files) {
        const doc = documents[0]!
        if (!identifier(doc.boardId)) return fail("unsafe")
        const checked = validateRemote(files[0]!.text, { boardId: doc.boardId })
        if ("error" in checked) return fail("unsafe")
        const normalizedText = stableStringify(checked.value)
        if ("error" in validateRemote(normalizedText, { boardId: doc.boardId })) return fail("unsafe")
        files = [{ ...files[0]!, text: normalizedText }]
      }
      const { nodeId } = await verified(ref)
      if (!safeRefPart(nodeId) || !/^[a-z0-9_=-]+$/i.test(nodeId)) return fail("unsafe")
      // Resolve the global branch ID inside the already pinned repository. A
      // name that is reused by another repository cannot redirect the mutation.
      const lookup = await graphql({ query: FIND_BRANCH, variables: { repo: nodeId, ref: `refs/heads/${branch}` } })
      const repository = object(lookup.data) ? lookup.data.node : undefined
      if (repository === null) return fail("missing")
      if (!object(repository) || repository.id !== nodeId || !str(repository.nameWithOwner) ||
          !repoName.test(repository.nameWithOwner) ||
          repository.nameWithOwner.toLowerCase() !== ref.nameWithOwner.toLowerCase()) return fail("unsafe")
      if (repository.isPrivate !== true) return fail("private")
      const target = repository.ref
      if (target === null) return fail("missing")
      if (!object(target) || !safeRefPart(target.id) || !/^[a-z0-9_=-]+$/i.test(target.id) ||
          target.name !== branch || target.prefix !== "refs/heads/" || !object(target.target) || !oid(target.target.oid)) return fail("unsafe")
      if (target.target.oid !== expectedHead) return fail("conflict")
      const response = await graphql({
        query: CREATE,
        variables: { input: {
          branch: { id: target.id }, expectedHeadOid: expectedHead,
          message: { headline: message },
          fileChanges: { additions: files.map((file) => ({
            path: file.path, contents: Buffer.from(file.text).toString("base64"),
          })) },
        } },
      })
      const mutation = object(response.data) ? response.data.createCommitOnBranch : undefined
      const commit = object(mutation) ? mutation.commit : undefined
      if (!object(commit) || !oid(commit.oid) || commit.oid === expectedHead) return fail("unsafe")
      return { head: commit.oid }
    },
    async check(ref) {
      const { permissions } = await verified(ref)
      const account = parseObject(await api("user")).login
      if (!str(account) || !/^[a-z0-9]+(?:-[a-z0-9]+)*(?:\[bot\])?$/i.test(account)) return fail("unsafe")
      return { connected: true, private: true, account,
        writeAccess: permissions?.admin === true || permissions?.maintain === true || permissions?.push === true ? "verified" : "unverified" }
    },
    async assertDescendant(ref, previous, current) {
      if (!oid(previous) || !oid(current)) return fail("unsafe")
      if (previous === current) return
      const { endpoint } = await verified(ref)
      const result = parseObject(await api(`${endpoint}/compare/${previous}...${current}?per_page=1`))
      if (result.status !== "ahead" || !object(result.merge_base_commit) || result.merge_base_commit.sha !== previous) return fail("unsafe")
    },
  }
}

export function acknowledgement(document: RemoteDocument, replicaId: string, pending: readonly PendingOp[], sealed?: Accepted) {
  const acceptedIds = new Set(allAccepted(document.accepted, sealed)[replicaId]?.ids)
  const confirmed = (id: string) => operationId(id)?.replicaId === replicaId && acceptedIds.has(id)
  const accepted = [...new Set(pending.filter((p) => confirmed(p.id)).map((p) => p.id))]
  const conflicts = document.conflicts.filter((c) => confirmed(c.opId))
  return { accepted, conflicts }
}

/** Shared replay rules. Migration can count conflicts without encoding or acknowledging any. */
export function replayPending(base: RemoteDocument, replicaId: string, pending: readonly PendingOp[]) {
  if (!syncIdentifier(replicaId)) return fail("unsafe")
  const accepted = new Set(base.accepted[replicaId]?.ids)
  const queue = new Map<string, PendingOp>()
  for (const op of pending.map(stripMoveNameSnapshotsFromOp)) {
    const parsed = operationId(op.id)
    if (parsed?.replicaId !== replicaId || parsed.seq !== op.seq) return fail("unsafe")
    const duplicate = queue.get(op.id)
    if (duplicate && !equal(duplicate, op)) return fail("unsafe")
    queue.set(op.id, op)
  }
  const ops = [...queue.values()].filter((op) => !accepted.has(op.id)).sort((a, b) => a.seq - b.seq)
  if (!ops.length) return { board: base.board, applied: [], conflicts: [], updatedAt: base.updatedAt }
  let result: ReturnType<typeof applyOps>
  try {
    // These cannot normally enter the durable queue. If one does, keep it
    // unacknowledged locally rather than publishing a redacted receipt for it.
    if (!safeTree(ops) || !equal(ops, cleanValue(ops))) return fail("unsafe")
    result = applyOps(base.board, ops)
  } catch { return fail("unsafe") }
  const { board, applied, conflicts } = result
  if (applied.length + conflicts.length !== ops.length) return fail("unsafe")
  const updatedAt = ops.reduce((at, op) => stamp(op.createdAt) && op.createdAt > at ? op.createdAt : at, base.updatedAt)
  return { board, applied, conflicts, updatedAt }
}

/** One compare-and-set attempt. On timeout or conflict, the caller must read back before retrying. */
export async function publish(transport: Pick<GitHubTransport, "commit"> & { commitReplay?: ReplayCommit }, config: BoundSyncConfig,
  pending: readonly PendingOp[], remoteValue: RemoteValue) {
  let settings: SyncConfig
  try { settings = validateConfig(config) } catch { return fail("unsafe") }
  const { repo, branch, path, boardId, paused } = settings
  const { replica } = config
  const { value, commit, sealed } = remoteValue
  if (paused || !oid(commit) || value.schema !== 2 || value.boardId !== boardId) return fail("unsafe")
  // Even an in-memory snapshot at this API boundary must pass the wire rules.
  const base = validateRemote(stableDocument(value), { boardId })
  if ("error" in base) return fail("unsafe")
  const acceptedBefore = allAccepted(base.value.accepted, sealed)
  if (sealed && !transport.commitReplay) return fail("unsafe")
  const { board, applied, conflicts, updatedAt } = replayPending({ ...base.value, accepted: acceptedBefore }, replica.id, pending)
  if (!applied.length && !conflicts.length) return { nextDocument: base.value, applied, conflicts, head: commit, sealed, accepted: acceptedBefore }
  const ids = [...applied, ...conflicts.map((c) => c.opId)]
  const split = transport.commitReplay ? splitAccepted(base.value.accepted, replica.id, ids) : undefined
  const accepted = split?.active ?? addAccepted(base.value.accepted, replica.id, ids)
  if (!accepted) return fail("receipt_window_full")
  if (conflicts.length > MAX_REMOTE_CONFLICTS) return fail("unsafe")
  const { text, nextDocument } = encodeChecked(boardId, board, accepted,
    [...base.value.conflicts, ...conflicts], updatedAt)
  const batches = split?.batches ?? []
  // A batch contains the oldest receipts for this replica. Keep the same
  // acceptance order the next reader will reconstruct from disk.
  const nextSealed = batches.length ? { ...sealed, [replica.id]: {
    ids: [...(sealed?.[replica.id]?.ids ?? []), ...batches.flatMap((batch) => batch.ids)],
  } } : sealed
  const all = allAccepted(nextDocument.accepted, nextSealed)
  const request = { branch, expectedHead: commit, path, text, message: "Update shared Kanban board" }
  const { head } = await (transport.commitReplay
    ? transport.commitReplay(repo, request, batches, { value: base.value, commit, sealed })
    : transport.commit(repo, request))
  return { nextDocument, applied, conflicts, head, sealed: nextSealed, accepted: all }
}

function stableDocument(value: RemoteDocument) {
  try { return stableStringify(value) } catch { return fail("unsafe") }
}
