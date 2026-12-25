---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"delivery-check-lifecycle-states-follow-repo-memory","title":"delivery_check follows repo_memory lifecycle states","tags":["delivery-check","memory","lifecycle","merged","defect"],"kind":"tested-lesson","updated":"2026-12-15","verified":"2026-12-17","sources":["src/planning/check.ts","test-planning/delivery-check.test.mjs"],"origin":"tested-lesson","claims":[{"id":"merged-is-inactive","type":"tested-lesson","status":"active","evidence":["src/planning/check.ts","test-planning/delivery-check.test.mjs"],"review":{"basis":"tested-lesson","reference":"Veyra 08.5, commit 8a09240: with merged absent from INACTIVE_STATES the new test failed (ok:true for a merged note); with it, decision-merged; test:planning 106/106"}}]}
---
# delivery_check lifecycle states must follow repo_memory.py

**Defect (fixed 2026-12-15, commit 8a09240).** `decisionState` in `src/planning/check.ts` treats a declared decision as inactive only when `docs/memory/lifecycle.json` gives a state in `INACTIVE_STATES`. Project Memory's `repo_memory.py` writes `archived`, `merged`, `renamed` and `forgotten`, but the list lacked `merged`. A merged note whose file was still at `docs/memory/<id>.md` passed as active; when the file had moved to `docs/memory/archive/`, it failed with the wrong reason ("missing").

**Cause.** Two lists of states written separately in two components, with no shared source.

**Rule.** When Project Memory gains or renames a lifecycle state, update `INACTIVE_STATES` and add it to the test "a superseded, archived or merged note fails by its lifecycle state…" in `test-planning/delivery-check.test.mjs`, which fails when a state is missing.
