---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"hook-label-matches-labels-field","title":"A hook label condition matches the card's Labels custom field, not only the legacy labels key","tags":["kanban","hooks","labels","custom-fields","tested-lesson"],"kind":"tested-lesson","updated":"2026-12-27","verified":"2026-12-27","origin":"tested-lesson","sources":["src/hooks-engine.ts","src/hooks-engine.test.ts","docs/HOOKS.md"],"claims":[{"id":"label-reads-labels-field","type":"tested-lesson","status":"active","evidence":["src/hooks-engine.ts","src/hooks-engine.test.ts"]}]}
---

# A hook label condition matches the card's Labels custom field

- **Cause (audit card my3vjuvm-f-l5yn1t).** `matches` in `src/hooks-engine.ts` read only `card.customFields.labels`. The board editor saves a field's value under the field definition's generated ID, so a "Labels" multi-select field chosen on a card could never satisfy a Label condition. The hooks test wrote the literal `labels` key directly.
- **Rule.** `labelValues(card, board)` reads every custom field named "Labels" or "Label" (trimmed, case-insensitive; formula fields skipped) at `customFields[def.id]`: a list contributes its string values, a string contributes itself. The legacy `customFields.labels` list or string still counts. Other multi-select fields are not labels even when an option has the same text.
- **Proof.** The test "a label condition matches a Labels custom field set on the card, and stops after the label is removed" in `src/hooks-engine.test.ts` fails on the previous source (`skipped` where `preview` was expected). Evidence: `plugins/kanban/docs/planning/evidence/audit-fixes-20261226/label-condition-field/`.
