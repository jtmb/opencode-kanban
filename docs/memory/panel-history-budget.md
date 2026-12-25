---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"panel-history-budget","title":"Board reads use revision checks","tags":["kanban","performance","desktop"],"kind":"lesson","updated":"2026-12-19","verified":"2026-12-19","origin":"tested-lesson","sources":["src/panel-summary.ts","src/server-board.ts","src/server-store.ts","gui/lib/session.js","tests/board-memory.mjs","src/server-store.test.ts","tests/gui_detail.test.mjs","tests/gui_views.test.mjs"],"claims":[{"id":"panel-history-budget","type":"tested-lesson","status":"active","evidence":["src/panel-summary.ts","src/server-board.ts","gui/lib/session.js","tests/board-memory.mjs","src/server-store.test.ts","tests/gui_detail.test.mjs","tests/gui_views.test.mjs"]}]}
---

# Board reads use revision checks and per-card history within Desktop's 64 MiB

Sharing the board between chats did not bound the cost of every event fetching the entire history again. A panel asks for a summary and passes the revision it already has. A matching revision skips decode; simultaneous events share a read. Details request one card's comments and recent activity. Keep the complete document on the server for undo; export and merge require a separate full, revision-checked read. A panel response must never be used as a replacement document.

The off-screen Desktop test with 16,000 comments and eight chats drew the board with a 524,039-byte response rather than the 21,958,102-byte source document. These are transfer sizes, not heap measurements.
