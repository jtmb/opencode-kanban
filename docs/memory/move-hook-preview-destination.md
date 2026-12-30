---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"move-hook-preview-destination","title":"A Card moved hook preview checks conditions against the card in its destination column, as the committed hook does","tags":["kanban","hooks","preview","conditions","tested-lesson"],"kind":"tested-lesson","updated":"2026-12-27","verified":"2026-12-27","origin":"tested-lesson","sources":["src/hooks-engine.ts","src/tools.test.ts","docs/HOOKS.md","docs/ARCHITECTURE.md"],"claims":[{"id":"move-preview-uses-destination","type":"tested-lesson","status":"active","evidence":["src/hooks-engine.ts","src/tools.test.ts"]}]}
---

# A Card moved hook preview sees the destination column

- **Cause (audit card my3vjx2f-h-qlolx2).** Committed hooks run after the move and read the post-move card, but `hookEngine.execute` evaluated preview conditions against the sample card as it currently stands. A Todo → In Progress hook with Column = In Progress previewed skipped while Column = Todo previewed matched, the reverse of the real move.
- **Rule.** For a preview of a `card.moved` event whose `to` names a real column, `previewCard` in `src/hooks-engine.ts` substitutes `columnId: event.to` for condition matching only; the board, history, permissions and dispatch are untouched. The sample event carries the transition from the saved trigger's `from`/`to` or from `hooks_test`'s explicit `from`/`to`. Other event types and committed runs are unchanged.
- **Proof.** `src/tools.test.ts` "move hook previews on panel and tool agree with the committed move for source, destination and nonmatching transitions" fails on the previous source. Evidence: `plugins/kanban/docs/planning/evidence/audit-fixes-20261226/move-hook-preview/`.
