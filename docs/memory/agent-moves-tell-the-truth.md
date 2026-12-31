---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"agent-moves-tell-the-truth","title":"An agent's board move works or says why","tags":["kanban","tools","conflict","review","defect"],"kind":"tested-lesson","updated":"2026-12-31","verified":"2026-12-31","sources":["src/server-board.ts","src/tools.ts","src/server-store.test.ts","src/tools.test.ts","docs/planning/evidence/docs-memory-gate-20261231/later-edit-old-code.log"],"claims":[{"id":"agent-edits-wait-out-writes","type":"tested-lesson","status":"active","evidence":["src/server-board.ts","src/server-store.test.ts"]},{"id":"review-to-review-refused","type":"tested-lesson","status":"active","evidence":["src/tools.ts","src/tools.test.ts"]}]}
---

# An agent's board move works or says why

Both found on 2026-12-31 while delivering story `myb5wtm4-a-yp357v`.

- **"The board changed since it was read" on a plain move.** Cause: `edit` in `src/server-board.ts` tried four times without a pause, and each card that enters Review makes hooks write several times, so a burst won every round. Fix: up to 12 tries with a short random pause. Panel edits still fail at once and re-read, because a person must see what changed.
- **A review that never came.** Cause: moving a card to Review while it was already there answered "moved", but only entering Review starts a review. Fix: the move is refused and says to move the card to In Progress first. Reordering with `index` still works.
