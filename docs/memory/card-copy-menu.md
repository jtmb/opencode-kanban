---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"card-copy-menu","title":"Card menus copy the card ID and the card-only goal","tags":["kanban","card-menu","clipboard","goal"],"kind":"decision","updated":"2026-12-20","verified":"2026-12-20","sources":["gui/lib/controller.js","src/goal-text.ts","tests/gui_dialogs.test.mjs","tests/gui_detail.test.mjs"],"claims":[{"id":"card-copy-menu","type":"decision","evidence":["gui/lib/controller.js","src/goal-text.ts","tests/gui_dialogs.test.mjs","tests/gui_detail.test.mjs"]}],"origin":"user-instruction"}
---

# Card menus copy the card ID and the card-only goal

## Decision

- The Board card menu and the detail page's "Card actions" menu both offer **Copy card ID** and **Copy goal** through the same controller actions (`gui/lib/controller.js`: `copy-id` / `copy-goal` menu entries on both paths, `copyCardId` and `copyGoal`). They stay the same menu.
- Copy goal copies `core.cardGoal(card)` from `src/goal-text.ts` with no owner prompt: the card-only goal Start session's "Start with goal" sends when the prompt box is empty. A prompt-inclusive variant is not offered.
- Copying opens no dialog; it shows a success toast ("Card ID copied", "Goal copied"). Empty text, or a missing or refusing host clipboard (`System.CopyText`), shows an error toast ("Nothing to copy" or "Could not copy"), never a silent click. Only text the owner can already see is copied.

## Evidence

- Owner request 2026-12-08 on card mxfhcfwt-1n-tgbaf5. `tests/gui_dialogs.test.mjs` covers the board card menu, the copied text and the clipboard failures; `tests/gui_detail.test.mjs` covers the detail "Card actions" menu entries.
