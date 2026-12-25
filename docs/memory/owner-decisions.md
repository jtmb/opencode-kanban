---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"owner-decisions","title":"Owner decisions for the kanban port","tags":["kanban","storage","scope","sessions","parity","repository"],"kind":"decision","updated":"2026-12-20","verified":"2026-12-20","sources":["docs/ARCHITECTURE.md","docs/PORTING.md"],"origin":"user-instruction","review":{"basis":"user-instruction","reference":"planning conversation 2026-11-22; storage claim marked superseded 2026-11-25 by board-on-server; consolidated 2026-11-28","reviewedAt":"2026-11-28"},"claims":[{"id":"owner-decisions","type":"decision","evidence":["docs/ARCHITECTURE.md","docs/PORTING.md"],"review":{"basis":"user-instruction","reference":"planning conversation 2026-11-22","reviewedAt":"2026-11-22"}},{"id":"storage-window-owned","type":"decision","status":"superseded","supersededBy":"docs/memory/board-on-server.md","evidence":["docs/memory/board-on-server.md"],"review":{"basis":"user-instruction","reference":"planning conversation 2026-11-22","reviewedAt":"2026-11-22"}}]}
---

# Owner decisions for the kanban port

The owner made these decisions in the 2026-11-22 planning conversation. The storage decision is superseded; the rest still hold.

- **Scope.** One board per project, shared by every worktree through projectID.
- **Ordering.** Cards keep their order within a column through a persisted fractional `rank`; Ingenium never persisted card order.
- **Sessions.** A card can start an OpenCode session: a new chat in the project directory with the card's title and description as the prompt, linked on the card (`sessions[]`) and opened. This replaces Ingenium's "Dispatch as Job". Auto-moving cards on session status or agent tools was not selected.
- **Parity.** Every Ingenium board feature is carried over ("All of them"), with only features needing other Veyra parts excluded, each with a row in `docs/PARITY.md`. The original 2.5 rewrite used SolidJS; that legacy window half was later retired and replaced by the OpenCode 2.6 Psychoscript GUI (`docs/memory/kanban-2-6-gui-sole-architecture.md`), with the same parity scope.
- **Repository.** The plugin is `plugins/kanban` (`opencode-kanban`); its canonical upstream is the private `jtmb/opencode-kanban`.
- **Storage (superseded 2026-11-25).** The original decision kept cards local to OpenCode in host plugin storage; see `board-on-server`. There is no live connection to or sync with the Ingenium (Veyra) API, and no Ingenium import.

## Sources

- `docs/ARCHITECTURE.md`, `docs/PORTING.md`
