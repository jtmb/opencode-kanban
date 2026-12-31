---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"docs-memory-before-review","title":"Docs and memory are checked before approval, not after Done","tags":["kanban","delivery-check","review","hooks"],"kind":"decision","updated":"2026-12-31","verified":"2026-12-31","sources":["docs/DELIVERY-CHECK.md","docs/HOOKS.md","src/tools.ts","src/hooks-starters.ts","src/hooks-server.ts"],"claims":[{"id":"docs-memory-before-review","type":"decision","status":"active","evidence":["docs/DELIVERY-CHECK.md","src/tools.ts"]},{"id":"gates-visible-and-approval-required","type":"decision","status":"active","evidence":["src/tools.ts","src/tools.test.ts","gui/lib/hooks-view.js","gui/lib/detail-view.js"]}]}
---

# Docs and memory are checked before approval, not after Done

- **Owner, 2026-12-31** (card `myb5wtm4-a-yp357v`), after asking whether `delivery_check` made the Docs and Memories hooks unnecessary.
- **Why:** the hooks ran after approval, so nobody reviewed what they changed, and by default they asked the same chat that did the work. `delivery_check` passed silently when no decision was named, and the board never asked for a pass.
- **Three layers:** `delivery_check` demands a note or a specific reason; the board refuses Review and Done without a pass for that card; the Reviewer judges whether docs, notes and reasons are right.
- **Edits after the pass:** into Review, any later code edit by the chat stops the move. Into Done, only an edit to a file of that card's own pass does. An exception for all edits was tried and refused in review: it let an unreviewed fix reach Done.
- **Done needs the Reviewer's ACCEPT, and people can see the gates** (`gates-visible-and-approval-required`, owner 2026-12-31, card `mybg3t3z-10-muxt6u`: "there is no insight"). Approval used to be a rule in text only. Now the board refuses an agent's move to Done without an ACCEPT on the latest delivery. The Hooks page lists both gates as Always on, Run history shows each pass and refusal, and an open card shows its docs and notes. Approval is off only when the Review gate hook is off or removed, or the default hooks lack their permission (`reviews` in `src/hooks-server.ts`); the page says so. A review that fails to start for another reason keeps it on.
- **Scratch files** in the temp folder outside the project never count.
- **Keep the last layer.** The check cannot tell a true text from a false one: it passed a README with three false statements, and the Reviewer rejected it.
- If the Reviewer is ever switched off by default, bring back another judge of docs and memory first.
