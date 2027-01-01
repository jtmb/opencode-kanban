---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"delivery-check-main-handoff","title":"delivery_check keeps the main handoff true","tags":["delivery","handoff","contract"],"kind":"decision","updated":"2026-12-31","verified":"2026-12-31","origin":"user-instruction","sources":["src/planning/handoff.ts","src/planning/check.ts","src/planning/register.ts","src/index.ts","docs/DELIVERY-CHECK.md","test-planning/delivery-check.test.mjs","src/planning/register.test.ts"],"claims":[{"id":"handoff-enforced-by-delivery-check","type":"decision","evidence":["src/planning/handoff.ts","test-planning/delivery-check.test.mjs"]},{"id":"done-cards-come-from-the-board","type":"decision","evidence":["src/index.ts","src/planning/register.test.ts"]}]}
---

# delivery_check keeps the main handoff true

- **Owner decision (2026-12-31):** "it needs to be enforced like delivery check... probably THROUGH delivery check".
- **Cause:** the root `HANDOFF.md` named a finished epic as the next action for four days. The rules named the component handoff or the current-work page, never the main one, and nothing compared it with the board.
- **Rule:** a check that names cards, in a project with a root `HANDOFF.md`, fails as `handoff-stale` (and `handoff-unreadable` if the file cannot be read) when the next-action section names a delivered or Done card, and as `handoff-undeclared` when the file was not updated and no specific `handoffReason` was given. A path in `changed` counts in any letter case everywhere; on Linux the file on disk must be `HANDOFF.md` in capitals. The Reviewer sees the reason and must judge it.
- **Why any Done card, not only the delivered one:** a pointer missed once is caught by the next delivery, whoever makes it.
- **Limit:** it compares card IDs, not meaning. A next action in plain words can still be out of date; that is the Reviewer's job.

