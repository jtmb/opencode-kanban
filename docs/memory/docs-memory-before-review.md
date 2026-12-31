---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"docs-memory-before-review","title":"Docs and memory are checked before approval, not after Done","tags":["kanban","delivery-check","review","hooks"],"kind":"decision","updated":"2026-12-31","verified":"2026-12-31","sources":["docs/DELIVERY-CHECK.md","docs/HOOKS.md","src/tools.ts","src/hooks-starters.ts"],"claims":[{"id":"docs-memory-before-review","type":"decision","status":"active","evidence":["docs/DELIVERY-CHECK.md","src/tools.ts"]}]}
---

# Docs and memory are checked before approval, not after Done

- **Owner, 2026-12-31** (card `myb5wtm4-a-yp357v`), after asking whether `delivery_check` made the Docs and Memories hooks unnecessary.
- **Why:** the hooks ran after approval, so nobody reviewed what they changed, and by default they asked the same chat that did the work. `delivery_check` passed silently when no decision was named, and the board never asked for a pass.
- **Three layers:** `delivery_check` demands a note or a specific reason; the board refuses Review and Done without a pass for that card; the Reviewer judges whether docs, notes and reasons are right.
- **Edits after the pass:** into Review, any later code edit by the chat stops the move. Into Done, only an edit to a file of that card's own pass does. An exception for all edits was tried and refused in review: it let an unreviewed fix reach Done.
- **Scratch files** in the temp folder outside the project never count.
- **Keep the last layer.** The check cannot tell a true text from a false one: it passed a README with three false statements, and the Reviewer rejected it.
- If the Reviewer is ever switched off by default, bring back another judge of docs and memory first.
