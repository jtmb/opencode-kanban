---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"board-export-import-format","title":"Board export/import and the responsive header","tags":["kanban","export","import","responsive","card-31"],"kind":"tested-lesson","updated":"2026-12-20","verified":"2026-12-20","sources":["src/board-transfer.ts","src/board-transfer.test.ts","src/board-ops.ts","src/server-board.ts","gui/lib/settings-view.js","gui/lib/panel.js","tests/gui_settings.test.mjs","tests/gui_dialogs.test.mjs"]}
---

# Board export/import and the responsive header

Owner request 2026-12-17, card 31.

- **File:** `{ format: "veyra-kanban-board", version: 1, exportedAt, source: { label }, board }`, where `board` is the whole stored `Board`, so a round trip is lossless. A newer version or board format is refused.
- **Parsing an untrusted file:** files over 20 MB are refused; `__proto__`, `constructor` and `prototype` keys are dropped; the board goes through `migrate()`; errors are plain reasons, never thrown.
- **Import modes:** `merge` adds what is missing by ID and keeps existing items (a new column keeps its file place; a card with a missing column goes to the first column; a missing parent becomes no parent; comments, links, activity and notifications of absent cards are dropped). `replace` copies the file exactly.
- **Stale guard:** the import is bound to the board on screen when the dialog opens (project, version and raw document). If any of them changes before confirmation, nothing is written ("Board was not imported"); `commit` also gets `canCommit`. Same pattern as the reset flow, because `commit()` resolves its target only when it runs. The 2.6 GUI is `gui/lib/settings-view.js`: export saves a file named for the project; import previews, confirms, refuses a bad file or changed board, and with a local server reads the picked file through `readBoardFile`; with a remote server the window reads only inside the workspace (`Workspace.ReadFileAsync`) and otherwise refuses with the host's reason — a stated 2.6 difference from the legacy file input.
- **Why a new `import` op and not `undo`:** `undo` carries `restore` semantics and is refused on a sync-bound board unless it reverses the same actor's unsent edit. `import` is an ordinary version-checked edit; comment session attribution is kept only when unchanged.
- **Header:** the 2.6 header actions are a wrapping `ui.row` (`gui/lib/panel.js`); below the tight breakpoint the Inbox keeps its icon and unread count and its accessible name is "Inbox, N unread". The legacy CSS `nowrap` header and icon-button layout was retired with the SolidJS view.

## Evidence

- `src/board-transfer.test.ts`; `gui/lib/settings-view.js` with `tests/gui_settings.test.mjs` covers Export/Import, the size guard, preview/confirm, bad file and stale-board refusal; `tests/gui_dialogs.test.mjs` covers the tight-width Inbox name and count. The README's Export and Import section lives under Usage.
