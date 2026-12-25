---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"board-move-rpc","title":"A project move follows the call's location","tags":["kanban","rpc","project-move","board-transfer","card-06"],"kind":"decision","updated":"2026-12-20","verified":"2026-12-20","sources":["src/rpc.ts","src/server-board.ts","src/board-transfer.ts","src/index.ts","src/board-transfer.test.ts","src/tools.test.ts","docs/ARCHITECTURE.md","README.md"],"origin":"tested-lesson"}
---

# Board move RPC (Swarm cards 06.5 and 06.8)

- **Decision: no session, the location picks the board.** `boardExport` and `boardImport` take no session ID. The
  RPC call's location picks the Kanban instance, so the board is that instance's own `projectKey`, the key a chat in
  that folder resolves to. A caller already holds the server's password. Kanban never calls Swarm: any authorised
  client may use the methods.
- **Decision: a board file is not a source of session identity.** Chat references are remapped through the caller's
  `sessionMap` (and `server` key) by `remapSessions`. A comment keeps its author only when `ctx.session.get` finds
  that session on this server and the returned session's `id` is the requested chat (06.8). The panel's own import
  keeps the stricter rule: authors only where the server copy matches.
- **Decision: a board with cards is never replaced without a choice** (06.1, owner: Replace into an empty board, else
  ask). Without `mode` such a board answers `choose` and nothing is written. With `mode` on a board that has cards,
  the caller must send the `expectedVersion` it displayed (06.8); a missing or stale version is refused with
  `BoardConflict` before writing.
- **Observed live (OpenCode 2.5.1):**
  - The plugin RPC route `POST /api/rpc/<id>/<method>?location[directory]=...` answers `{ output }`.
  - A location whose plugins are still loading answers 400 "RPC is unavailable" for about 2 s, the same as a server
    without Kanban.
- **Proof:** `src/board-transfer.test.ts` (06.5 tests: remap, round trip, authors, choose, stale, missing version) and
  `src/tools.test.ts` (06.8: an author is kept only when the lookup returns the requested chat). Targeted run 33 pass
  and typecheck 0: `docs/planning/evidence/vf-06-8-move-ui-20261220/kanban-rpc.log` in the monorepo. Live run: 06.5.

Sources: src/rpc.ts, src/server-board.ts, src/board-transfer.ts, src/index.ts, src/board-transfer.test.ts, src/tools.test.ts, docs/ARCHITECTURE.md, README.md
