---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"done-card-never-gains-open-work","title":"A Done card never gains open work: the board reopens it","tags":["kanban","board","workflow"],"kind":"decision","updated":"2026-12-24","verified":"2026-12-24","sources":["src/board.ts","src/tools.ts","src/board.test.ts","src/tools.test.ts","docs/planning/evidence/reopen-done-parent-20261224/review.md"],"origin":"user-instruction","claims":[{"id":"done-card-never-gains-open-work","type":"decision","status":"active","evidence":["docs/planning/evidence/reopen-done-parent-20261224/review.md"]}]}
---

# A Done card never gains open work

- **Owner decision (2026-12-24, card my2hc9l9-i-n71o1o).** Do not open subtasks under a Done epic or card without moving it back to In Progress; "make this part of the kanban plugin it must be enforced".
- **Rule.** `reopenAbove` in `src/board.ts` moves every Done card above an open card to In Progress when that card is created, reparented or changes column. It lives in the board, not the tools, so the panel, bulk edits and hooks cannot skip it. Tools report `reopened`.
- **Cause.** Parent checks covered existence and cycles only, never the parent's column.
- **Boundary.** Finished subtasks, plain edits and closing a parent do not reopen anything.
