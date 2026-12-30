---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"board-git-test-budget","title":"Git test timing","tags":["kanban"],"kind":"tested-lesson","updated":"2026-12-27","verified":"2026-12-27","origin":"tested-lesson","sources":["src/sync/repo-local.test.ts","scripts/check-slow-git.mjs"],"claims":[{"id":"board-git-test-budget","type":"tested-lesson","status":"active","evidence":["src/sync/repo-local.test.ts","scripts/check-slow-git.mjs"]}]}
---

# Time real Git separately

Sequential Git launches can exceed Bun's five-second test default. Give
repository tests thirty seconds without changing product deadlines.
Use isolated slow and failing controls to distinguish timing from lost
assertions and check cleanup after termination.
