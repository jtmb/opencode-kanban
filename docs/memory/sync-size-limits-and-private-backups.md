---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"sync-size-limits-and-private-backups","title":"Sync size limits agree","tags":["kanban","sync","storage","backups","limits"],"kind":"decision","updated":"2026-12-17","verified":"2026-12-19","sources":["src/sync/github.ts","src/sync/library.ts","src/server-store.ts","src/sync/storage.test.ts","docs/ARCHITECTURE.md"],"origin":"tested-lesson","review":{"basis":"tested-lesson","reference":"Carried from the root note kanban-sync-size-caps-and-backups (reviewer audit 2026-12-17): 2026-12-10 live repair, board 3,645,388 B rejected by 2 MiB caps; after the 8 MiB cap and 3-backup bound the worker went 3,667 pending -> 0, KV row 235.8 MB -> 23.4 MB, remote head = local head 18946df0","reviewedAt":"2026-12-17"},"claims":[{"id":"caps-agree","type":"decision","status":"active","evidence":["src/sync/github.ts","src/sync/library.ts","docs/ARCHITECTURE.md"]},{"id":"bound-private-backups","type":"tested-lesson","status":"active","evidence":["src/server-store.ts","src/sync/storage.test.ts"]},{"id":"trim-at-persist-site","type":"tested-lesson","status":"active","evidence":["src/server-store.ts","src/sync/storage.test.ts"]}]}
---

# Sync size limits must agree, and private backups stay bounded

A size limit is part of the wire contract: when the document limit, the board-file limit, the helper's stdout cap and the commit budget disagree, a valid board is refused before it is read, with whatever generic error the read path uses.

- **Caps agree** (`caps-agree`): the document cap is the single source. `MAX_REMOTE_BYTES` is 8 MiB and `BOARD_FILE_MAX` aliases it; the helper's stdout cap and the commit budget derive from it (12 MiB per commit, keeping base64 headroom under GitHub's practical `createCommitOnBranch` request size).
- An over-limit document is reported as `oversize` ("larger than the sync size limit"), never `unsafe`: a size limit must name itself.
- **Private backups are bounded** (`bound-private-backups`): a local private backup is a full board copy. Keep only the newest 3 (`MAX_PRIVATE_BACKUPS`); an unbounded list is a silent storage leak that makes every read and write rewrite hundreds of megabytes.
- **Trim at the write** (`trim-at-persist-site`): a bound holds only if the object actually written is trimmed. The rebind/reconcile path builds `next.sync` as a copy and pushes a backup onto it, so the write persists `record(current)`, not the untrimmed copy. A test that shares the object with `record()` cannot prove this; test the path that copies.

Details: `docs/ARCHITECTURE.md` § Private GitHub transport (8 MiB / 12 MiB); `src/server-store.ts`, `src/sync/github.ts`, `src/sync/library.ts`, `src/sync/storage.test.ts`.
