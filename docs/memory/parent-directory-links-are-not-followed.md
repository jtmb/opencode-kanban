---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"parent-directory-links-are-not-followed","title":"Tracked worktree reads reject linked parent directories","tags":["git","filesystem","symlink","junction","safety"],"kind":"decision","updated":"2026-11-30","verified":"2026-12-19","origin":"user-instruction","sources":["README.md","docs/DELIVERY-CHECK.md","src/planning/check.ts","src/planning/git.ts","test-planning/delivery-check.test.mjs"],"claims":[{"id":"tracked-parent-links-not-followed","type":"decision","status":"active","evidence":["src/planning/check.ts","src/planning/git.ts","test-planning/delivery-check.test.mjs","docs/DELIVERY-CHECK.md"]}]}
---

# Tracked worktree reads reject linked parent directories

Before comparing a tracked worktree leaf, walk its parent components from the repository root with `lstat`. A symlink or junction parent is treated as a changed tracked path and the leaf is not read through it. This no-follow safety takes precedence over exact `git status` parity: on the Windows fixture Git reports clean when the junction points to identical tracked bytes, while this reader conservatively reports the path changed.

Deletion freshness uses the same principle: for an absent deleted path, obtain the nearest existing parent directory's mtime with `lstat`; a symlink, non-directory or stat failure is a clear fail-closed result. The check log must be strictly newer than that mtime as well as the deleting commit boundary (or the staged index mtime). Other changes in that directory can also force a rerun; that conservative result is intentional.

The owner selected no-follow safety for card `mx2na0d0` round 6 after reviewing that measured Windows difference. `test-planning/delivery-check.test.mjs` records both the real Git status and the reader's conservative result, plus the deletion parent-mtime and unstatable-parent regressions.
