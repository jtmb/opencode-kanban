---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"kanban-draw-run-budget","title":"A Kanban draw must stay linear in the board","tags":["kanban","opencode-2.6","gui","psychoscript","performance","lesson"],"kind":"lesson","updated":"2026-12-19","verified":"2026-12-19","origin":"tested-lesson","sources":["src/board.ts","gui/lib/board-view.js","tests/gui_draw_cost.test.mjs","docs/ARCHITECTURE.md"],"claims":[{"id":"draw-linear-in-board","type":"tested-lesson","status":"active","evidence":["src/board.ts","gui/lib/board-view.js","tests/gui_draw_cost.test.mjs"]}]}
---

# A Kanban draw must stay linear in the board: the 2.6 window stops any run over 250 ms

Card mxurwzep-2f-xl56aa, 2026-12-19.

- **The limit.** Desktop 2.6.4 stops a window script that runs 250 ms without awaiting: "Stopped drawing: The program ran longer than 250ms without awaiting." A panel draw is one such run, alongside the 64 MB memory limit (`kanban-2-6-window-memory-and-swarm`).
- **The cause.** Each drawn card called `counts(board, id)`, which filtered every comment, link and card, and `getCard` scanned the cards. On this repository's board (472 cards, 4,235 comments), one draw took 145 ms in the 2.6.4 engine off-screen: 58 % of the budget, enough for a busy machine to cross it live.
- **The rule.** Per-card facts are built once per draw: `countsMap(board)` with `childMap(board)` in `board-view.js`. `getCard` uses a position index that is checked on every hit. Do not cache derived counts on a board object: `core` edits mutate their own clones in place. After the fix the draw took 51 ms.
- **How to check.** Time inside the real engine, not only in Node; the engine is about 5x slower. `tests/gui_draw_cost.test.mjs` fails (5.0x) when a per-card scan returns.
