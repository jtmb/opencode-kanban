---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"sync-identity-lock-window","title":"Bun on Windows: a file made by a hard link can refuse replacement for good; move it aside","tags":["kanban","sync","windows","bun"],"kind":"tested-lesson","updated":"2026-12-25","verified":"2026-12-25","sources":["src/sync/identity.ts","tests/identity.test.ts","tests/sync_worker.test.ts","src/sync/registry.ts","docs/planning/evidence/identity-lock-20261225/review.md"],"origin":"tested-lesson","claims":[{"id":"sync-identity-lock-window","type":"tested-lesson","status":"active","evidence":["docs/planning/evidence/identity-lock-20261225/review.md"]}]}
---

# A hard-linked file can refuse replacement for good (Bun on Windows)

- **Cause (card my2iudps-3-7judp1).** Create a file with `link(temp, file)`, then delete `temp`: under Bun 1.4.2 on Windows about 1 in 160 such files then refuses every `rename` onto it with EPERM, for all programs, permanently. Node did not show it. The "legacy-identity flake" in HANDOFF.md is this defect.
- **Fix.** Move the stuck file aside (that always works), put the new one in place, delete the old one; restore it on failure.
- **Wrong first answer.** Longer retry waits, assuming a virus scan. The same stress run failed just as often. Repeat the failing run before calling a fix done.
- **Separate test defect.** Opening a second worktree hands the one sync worker over to it, so a startup GitHub question may appear twice at time 0.
- **Reproduce.** Six parallel copies of the two test files; single runs almost never fail.
