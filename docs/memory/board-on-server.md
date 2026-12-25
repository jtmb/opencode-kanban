---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"board-on-server","title":"Board lives in server-side plugin storage","tags":["kanban","storage","server","rpc","sessions"],"kind":"decision","updated":"2026-12-20","verified":"2026-12-20","sources":["docs/ARCHITECTURE.md","src/server-store.ts","src/rpc.ts","src/tools.ts","src/server-store.test.ts"],"origin":"user-instruction","review":{"basis":"user-instruction","reference":"2026-11-25 operator question-tool answer: move board to server; sources re-verified 2026-11-28","reviewedAt":"2026-11-28"},"claims":[{"id":"board-on-server","type":"decision","evidence":["docs/ARCHITECTURE.md","src/server-store.ts","src/rpc.ts","src/server-store.test.ts"]},{"id":"one-board-per-project","type":"decision","evidence":["src/server-board.ts","src/tools.ts"]}]}
---

# Board lives in server-side plugin storage

The 2026-11-25 operator decision moved the board out of the Desktop window store and into server-side plugin storage so agents can use it. It supersedes the 2026-11-22 window-owned storage decision; one board per project and no second store still hold.

## Decision

- The server half of `opencode-kanban` owns the board document in server plugin storage, keyed by the host-resolved project identity from the calling session. A non-repository directory key uses the normalized path instead of the shared `global` sentinel.
- The panel reads and changes the board through the plugin's own RPC methods (`read`, `mutate`, `upload`, `importLegacy`) and stays live through the `changed` event. On 2.6 the Psychoscript panel uses `read`/`mutate`; `upload`/`importLegacy` remain server RPCs for older clients and tooling (`src/server-store.test.ts`), and the 2.6 GUI does not carry the 2.5 per-window store import (`docs/memory/kanban-2-6-gui-sole-architecture.md`). RPC board calls bind the selected session's project to the host-resolved RPC destination and refuse a mismatch.
- Agents use the `kanban` tool namespace: `kanban.list`, `kanban.get`, `kanban.create`, `kanban.update`, `kanban.comment`, `kanban.move`. Each resolves its project from the calling session and asserts its permission.
- A move into Review or Done requires a delivery comment (`kind: "delivery"`) from the exact moving session that contains a file path or URL.
- Legacy board import: the 2.5 panel's first-open migration (upload when no server board exists, or a one-time merge of missing cards when an agent wrote first) was retired with that panel. Server `upload`/`importLegacy` keep the merge rules and durable marker for older clients and API callers; the legacy local copy is left in place and never written again (`src/server-store.test.ts`).

## Sources

- `docs/ARCHITECTURE.md`, `src/server-store.ts`, `src/rpc.ts`, `src/tools.ts`, `src/server-store.test.ts`
