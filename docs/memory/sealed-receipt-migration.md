---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"sealed-receipt-migration","title":"Legacy sync migration seals receipt epochs","tags":["kanban","github-sync","migration","receipts"],"kind":"decision","updated":"2026-11-30","verified":"2026-12-17","origin":"user-instruction","review":{"basis":"user-instruction","reference":"2026-11-30 card mx39tqr9-x-8kgujm follow-up: retire the default-branch legacy board in the migration commit","reviewedAt":"2026-11-30"},"sources":["docs/SYNC-MIGRATION.md","src/sync/epochs.ts","src/sync/migration.ts","tests/sync_migration.test.ts"],"claims":[{"id":"sealed-receipt-migration","type":"decision","evidence":["docs/SYNC-MIGRATION.md","src/sync/epochs.ts","src/sync/migration.ts","tests/sync_migration.test.ts"],"review":{"basis":"user-instruction","reference":"2026-11-30 card mx39tqr9-x-8kgujm follow-up: owner adopted sealed receipt epochs and required a pre-index client fence","reviewedAt":"2026-11-30"}}]}
---

# Legacy Kanban sync migration seals receipt epochs without dropping exact IDs

- Legacy queue migration is a dry run by default. Apply requires a reviewed fingerprint, paused GitHub sync, and all local board writers stopped until it returns. Recheck the saved queue and create a backup branch at the reviewed old head before changing the default branch. Never clear the local queue from the tool.
- Preserve every existing exact operation ID. If a replica's active window would exceed 2,000, seal the oldest full window in a new immutable file. Commit the segment, hash-index and active set atomically with a branch head check. Replay and acknowledge against both sets; the worker verifies a segment once per observed head.
- Index-aware schema-2 clients refuse the schema-3 index. Pre-index clients reading default-branch `board.json` refuse the retirement notice pointing to `boards/index.json`; old in-flight writes fail the branch-head check. The original file remains on the backup branch and other branches are unchanged.
- Refuse if a segment is missing, corrupt or inconsistent, or if a file, epoch-count or commit limit would overflow. Do not reseed, drop receipts, or publish a partial queue. This supersedes the full-active-window stop in `github-sync` for epoch-aware layout writes only.

## Sources

- `docs/SYNC-MIGRATION.md`, `src/sync/epochs.ts`, `src/sync/migration.ts`, `tests/sync_migration.test.ts`
