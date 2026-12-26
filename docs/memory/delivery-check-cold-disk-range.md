---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"delivery-check-cold-disk-range","title":"delivery_check: a cold disk must not lose the requested commit range","tags":["delivery","git","performance"],"kind":"tested-lesson","updated":"2026-12-25","verified":"2026-12-25","sources":["src/planning/git.ts","test-planning/delivery-check.test.mjs","docs/DELIVERY-CHECK.md"],"origin":"tested-lesson","claims":[{"id":"required-git-reads-get-ten-seconds","type":"tested-lesson","status":"active","evidence":["src/planning/git.ts","test-planning/delivery-check.test.mjs"]}]}
---

# delivery_check: a cold disk must not lose the requested commit range

- **Cause** (`required-git-reads-get-ten-seconds`): all Git reads shared one second. Minutes after a server restart, a large repository's commit trees took longer, so the call failed with `git-range-unresolved` ("one or both commit trees could not be read"), `check-log-stale` and `docs-unchanged`, though nothing was wrong with the delivery. The same call passed once the files were in memory.
- **Fix**: with a `range` or a `lookup` the reads get ten seconds. The worktree scan, which is only reported, still stops one second after the start. A limit the caller sets holds for both.
- Proof: "a slow disk costs the optional worktree scan, never the requested range or lookup" in `test-planning/delivery-check.test.mjs`; it fails with the old limit.