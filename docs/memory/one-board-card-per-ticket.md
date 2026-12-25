---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"one-board-card-per-ticket","title":"The board shows one card per ticket","tags":["kanban","board","subtasks"],"kind":"decision","updated":"2026-12-20","verified":"2026-12-20","sources":["src/board.ts","src/dnd.ts","src/prefs.ts","src/board.test.ts","gui/lib/board-view.js","gui/lib/subtasks.js","tests/gui_views.test.mjs","tests/gui_detail.test.mjs"],"origin":"user-instruction","review":{"basis":"user-instruction","reference":"2026-12-02 owner feedback with screenshot: make subtasks visible like subtasks in Jira in the card (card mx5vknpa)","reviewedAt":"2026-12-02"},"claims":[{"id":"one-board-card-per-ticket","type":"decision","evidence":["src/board.ts","src/board.test.ts","gui/lib/board-view.js","tests/gui_views.test.mjs"]},{"id":"subtasks-listed-by-default","type":"decision","evidence":["gui/lib/subtasks.js","src/prefs.ts","tests/gui_views.test.mjs","tests/gui_detail.test.mjs"]}]}
---

# The board shows one card per ticket

## Decision

- The board draws only the topmost card of each tree as a card.
- Subtasks use Jira style and start open on the board: one Subtasks line with a progress bar and one compact row per unfinished subtask with a status tag and assignee. Finished ones start behind a count fold. On narrow cards a coloured dot stands for the status, and "under X" names a parent that is not in the same list. A plain list of wrapped titles was rejected by the owner.
- The opened card shows the same list, with a status that can be changed there.
- A Filter menu toggle hides the board lists, and the choice is saved.
- Grouping by epic draws subtasks as cards instead. A card whose parent is missing stays visible; a filter that matches a subtask shows its ticket.
- When subtasks are shown, column counts include all cards; moves use the cards shown.
- Look at a rendered picture before shipping a layout change; tests alone passed an unreadable version.

## Evidence

- `src/board.ts`, `src/dnd.ts` and `src/prefs.ts` hold the rules; `gui/lib/board-view.js` and `gui/lib/subtasks.js` draw them in 2.6. `src/board.test.ts`, `tests/gui_views.test.mjs` and `tests/gui_detail.test.mjs` cover the board, folds, counts, epic grouping and detail subtask status moves.
