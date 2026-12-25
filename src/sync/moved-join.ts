/**
 * The fresh-client half of a moved-layout Join.
 *
 * A client that has never connected may join an existing migrated board on
 * ordinary `main` only through the paired owner approvals and an explicit Join
 * confirmation. It is never a Seed, a reconnect or a replacement: the local
 * installation must be untouched, and its first replica identity is new and
 * unique against the shared board's accepted history.
 */
import { emptyBoard, type Board } from "../model"
import type { SyncState } from "../server-store"
import type { SyncConfig } from "./config"
import { equal } from "./projection"

/** The narrow authorization summary the moved boundary reads without a full board decode. */
export type MovedSavedState = {
  config: SyncConfig | undefined
  head: string | null
  hasOpIds: boolean
  hasRemoteBoard: boolean
} | undefined

/**
 * Translate another module's nested-layout refusal into one clear setup
 * message. This is a refusal, never moved-layout authority: callers must not
 * treat it as a Join approval or offer a Seed as an alternative.
 */
export function nestedLayoutRefusal(error: unknown): Error | undefined {
  if (!error || typeof error !== "object") return undefined
  const value = error as { code?: unknown; name?: unknown; paths?: unknown }
  if (value.code !== "nested_layout" && value.name !== "NestedLayoutError") return undefined
  const paths = Array.isArray(value.paths) ? value.paths.filter((path): path is string => typeof path === "string") : []
  return new Error("This project's board storage is already under .kanban/ at this commit, so a root Seed is refused. " +
    "Use the existing connection that owns that layout, or ask the owner to approve this checkout or moved board. " +
    "Nothing was changed." + (paths.length ? ` Paths: ${paths.join(", ")}.` : ""))
}

export const MOVED_FRESH_ONLY =
  "A moved board can only be joined by a new client with no saved connection, replica, pending edits, conflicts or local board data. Nothing was changed."

/**
 * True only for the untouched shape of a brand-new client: no binding, queue,
 * receipt, remote snapshot, identity, backup or local board edit. A reconnect
 * or a replacement is never a fresh Join.
 */
export function freshJoinClient(
  current: { board?: Board; sync?: SyncState; error?: unknown; legacyImported?: boolean } | undefined,
  saved: MovedSavedState,
): boolean {
  if (current?.error || current?.legacyImported) return false
  // A fresh client has no binding, no receipt head and no remote snapshot, and
  // any receipt it does carry must be well formed (an op-ID array).
  if (saved && (saved.config || saved.head !== null || saved.hasRemoteBoard || !saved.hasOpIds)) return false
  const sync = current?.sync
  if (sync && (!Array.isArray(sync.receipt?.opIds) || sync.config || sync.receipt?.head || sync.receipt?.opIds?.length ||
      Object.keys(sync.accepted ?? {}).length || sync.remote || sync.pending?.length || sync.conflicts?.length ||
      sync.recovery?.length || sync.resolvedConflicts?.length || sync.quarantined?.length ||
      sync.privateBackups?.length || sync.cooldownUntil !== undefined || sync.checkout !== undefined ||
      Object.keys(sync.checkpoints ?? {}).length || (sync.nextSeq ?? 1) > 1 ||
      sync.installIdentity || sync.captured || sync.setupBackup || sync.sendThrough !== undefined ||
      sync.undo || sync.pendingAliases)) return false
  return equal(current?.board ?? emptyBoard(), emptyBoard())
}

/**
 * The explicit Join confirmation is Join mode in owner settings plus the
 * separate bind action. A pending setup approval is deliberately refused: the
 * existing moved worker rules reject it after binding, so accepting it here
 * would install a connection that immediately needs attention. There is no
 * implicit confirmation and no Seed path.
 */
export function requireMovedJoinSettings(config: SyncConfig) {
  if (config.mode !== "join") {
    throw new Error("A moved board can only be joined, never seeded. Nothing was changed.")
  }
  if (config.approval) {
    throw new Error("Remove the pending setup approval from owner settings before joining a moved board. Nothing was changed.")
  }
}
