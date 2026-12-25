---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"board-controls-two-rows","title":"The Board's controls take two rows with one style per control","tags":["kanban","gui","design","responsive","owner-decision"],"kind":"decision","updated":"2026-12-22","verified":"2026-12-22","origin":"user-instruction","sources":["gui/lib/panel.js","gui/lib/toolbar.js","gui/lib/board-view.js","tests/gui_views.test.mjs","docs/ARCHITECTURE.md"],"claims":[{"id":"two-rows-one-control-style","type":"decision","status":"active","evidence":["gui/lib/panel.js","gui/lib/toolbar.js","tests/gui_views.test.mjs"]},{"id":"rare-actions-in-menus","type":"decision","status":"active","evidence":["gui/lib/controller.js","gui/lib/panel.js"]}]}
---

# The Board's controls take two rows, with one style per kind of control

Card mxzeyt1s-11-5j19jd, 2026-12-22. The owner, about the Board in a narrow side panel: it "wastes space when the tab is smaller", there is "no consistency in icon elements ... buttons and icons and text buttons ??? simplify it, make it look good. use ux best practices. and dont remove functionality". This replaces the 2026-12-21 rule that Project, Inbox and Hooks in the header carry an icon and a text.

- **Two rows at every width.** Header: the project's name (with Swarm it is the project switcher), GitHub Sync, Inbox, More, New card. Toolbar: the views, search, filter, view options. Neither row wraps.
- **One style.** Every action is a small `ghost-muted` icon button that names itself on hover; a count sits beside its icon. New card is the only filled button.
- **Rare actions are named in menus.** More holds Find card, Hooks and Board settings. View options holds group by, compact cards and bulk edit. A new control goes into one of these menus unless it is used all the time.
- **Space.** Below 740 points search folds into an icon and opens in place of the views; closing it clears it, so no hidden search filters the board. A stacked column with no shown cards is one line.
- **How it is kept.** `tests/gui_views.test.mjs` "two rows at every width" fails when a row may wrap, a control takes another style or becomes unreachable. That the rows fit is checked in the captures (`tests/board-appearance.mjs`, states `narrow` and `narrowswarm`).
- **Tabs stay an underline strip.** Filled tabs were tried to hide a base line that stopped before the icons; the review rejected them. The strip takes the whole row and the tools are pinned over its free end. Below 400 points `All boards` reads `All`, or it runs under the search icon.
- **Layout lesson.** In Desktop 2.6.7 a `minW: 0` box around a wrapping label with `grow: 0` collapses to nothing and the next text draws over it: use the label itself, with `truncate`.