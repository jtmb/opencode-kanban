export const SYNC_INTERVALS = [15000, 30000, 60000, 120000, 300000] as const

export type SyncConfig = {
  version: 1
  boardId: string
  repo: { id: string; nameWithOwner: string }
  branch: string
  repoLocal?: true
  path: string
  intervalMs: (typeof SYNC_INTERVALS)[number]
  paused: boolean
  mode: "seed" | "join"
  approval?: { head: string; version: number }
  replica: { name: string; id?: string }
}
export type BoundSyncConfig = SyncConfig & { replica: { id: string } }

function shape(value: unknown, keys: string): Record<string, unknown> {
  const expected = keys.split(" ")
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== expected.length || !expected.every((key) => Object.hasOwn(value, key))) {
    throw new Error("Invalid Kanban sync configuration.")
  }
  return value as Record<string, unknown>
}

const text = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 512 && value === value.trim() && !/[\x00-\x1f\x7f]/.test(value)
export const syncIdentifier = (value: unknown): value is string => text(value) && /^[a-z0-9][a-z0-9_-]{7,127}$/i.test(value)
export const repoName = /^[a-z0-9]+(?:-[a-z0-9]+)*\/(?!\.{1,2}$)[a-z0-9_.-]+$/i
export const commitId = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{40}$/.test(value)

/** Owner settings describe the target and display name, never the server's replica ID. */
export function validateConfig(value: unknown): SyncConfig {
  const has = (key: string) => !!value && Object.hasOwn(value, key)
  const c = shape(value, `version boardId repo branch path intervalMs paused replica${has("mode") ? " mode" : ""}${has("approval") ? " approval" : ""}${has("repoLocal") ? " repoLocal" : ""}`)
  const repo = shape(c.repo, "id nameWithOwner")
  const replica = shape(c.replica, c.replica && Object.hasOwn(c.replica, "id") ? "id name" : "name")
  const approval = has("approval") ? shape(c.approval, "head version") : undefined
  if (c.version !== 1 || !syncIdentifier(c.boardId) || !text(replica.name) ||
      (has("repoLocal") && (c.repoLocal !== true || c.branch !== "kanban/data")) ||
      !text(repo.id) || !/^[A-Za-z0-9_=-]+$/.test(repo.id) ||
      !text(repo.nameWithOwner) || !repoName.test(repo.nameWithOwner) ||
      !text(c.branch) || c.branch === "@" || /[\s~^:?*\[\\]|\.\.|@\{|\.$/.test(c.branch) ||
      c.branch.split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".lock")) ||
      !text(c.path) || /[\\:%]/.test(c.path) || c.path.split("/").some((part) => !part || /^\.{1,2}$|^\.git$/i.test(part)) ||
      !SYNC_INTERVALS.includes(c.intervalMs as SyncConfig["intervalMs"]) || typeof c.paused !== "boolean" ||
      (has("mode") && c.mode !== "join" && c.mode !== "seed") ||
      (approval && (!commitId(approval.head) || typeof approval.version !== "number" || !Number.isSafeInteger(approval.version) || approval.version < 0))) {
    throw new Error("Invalid Kanban sync configuration.")
  }
  return {
    version: 1, boardId: c.boardId, repo: { id: repo.id, nameWithOwner: repo.nameWithOwner },
    branch: c.branch, path: c.path, intervalMs: c.intervalMs as SyncConfig["intervalMs"], paused: c.paused,
    mode: c.mode === "seed" ? "seed" : "join",
    ...(c.repoLocal === true && { repoLocal: true as const }),
    ...(approval && { approval: { head: approval.head as string, version: approval.version as number } }),
    replica: { name: replica.name },
  }
}

// Preserve every legacy receipt key byte-for-byte. The scoped namespace
// must never inherit an ordinary binding, even on an identically named branch.
export const targetKey = (c: SyncConfig) => JSON.stringify([c.boardId, c.repo.id, c.branch, c.path, ...(c.repoLocal ? ["repo-local"] : [])])
/**
 * The identity that actually resolves a registered shared board: board ID,
 * numeric repository ID and branch. `boards/index.json` maps the board ID to
 * its file, so the configured path is only legacy detection and cannot make
 * two entries distinct owners of one board. Kept separate from `targetKey`,
 * which still governs receipts, retained history and recovery.
 */
export const ownershipKey = (c: SyncConfig) => JSON.stringify([c.boardId, c.repo.id, c.branch])
export const bindingKey = (c: BoundSyncConfig) => JSON.stringify([targetKey(c), c.replica.id])
