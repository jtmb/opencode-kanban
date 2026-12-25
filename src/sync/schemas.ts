import { Schema as S } from "effect"
import { SYNC_INTERVALS } from "./config"

export const SyncConfigSchema = S.Struct({
  version: S.Literal(1), boardId: S.String, repo: S.Struct({ id: S.String, nameWithOwner: S.String }),
  branch: S.String, path: S.String, intervalMs: S.Literals(SYNC_INTERVALS), paused: S.Boolean,
  mode: S.Literals(["seed", "join"]), replica: S.Struct({ name: S.String }),
  approval: S.optionalKey(S.Struct({ head: S.String, version: S.Int })),
  repoLocal: S.optionalKey(S.Literal(true)),
})
const counts = { cards: S.Int, comments: S.Int }
const summary = S.Struct({ ...counts, columns: S.Array(S.Struct(counts)) })
/** A registered project a fresh connection may choose to join. */
export const PreviewProjectSchema = S.Struct({
  id: S.String, name: S.String, file: S.String, updatedAt: S.NullOr(S.String),
})
export const PreviewSelectionSchema = S.Struct({
  required: S.Boolean, reason: S.String, projects: S.Array(PreviewProjectSchema),
})
export const PreviewSchema = S.Struct({
  config: SyncConfigSchema, connected: S.Boolean, private: S.Boolean, account: S.String,
  writeAccess: S.Literals(["verified", "unverified"]), head: S.String,
  remotePresent: S.Boolean, local: summary, remote: S.optionalKey(summary),
  version: S.Int, localEmpty: S.Boolean, quarantine: S.Int, reconnect: S.Boolean,
  excluded: S.Struct({ sessionLinks: S.Int, commentSessions: S.Int, notifications: S.Int, rewrittenTexts: S.Int }),
  selection: S.optionalKey(PreviewSelectionSchema),
})
