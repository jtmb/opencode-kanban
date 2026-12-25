---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"ping-build-id","title":"Server ping reports an embedded build ID","kind":"tested-lesson","tags":["updates","desktop","release","card-03"],"updated":"2026-12-20","verified":"2026-12-20","sources":["scripts/stamp-build-id.mjs","package.json","src/index.ts","src/rpc.ts"],"claims":[{"id":"ping-build-id","type":"tested-lesson","evidence":["scripts/stamp-build-id.mjs","package.json","src/index.ts","src/rpc.ts"]}],"origin":"tested-lesson"}
---

# Server ping reports an embedded src fingerprint build ID; the stamp must be part of the build, or the ping lies

Kanban's ping returns a constant package version 0.1.0, which cannot distinguish revisions, so it also embeds a build ID: SHA-256 over non-test files under `src/` (LF-normalised, sorted paths, ID zeroed), stamped into `src/build-id.ts` by `scripts/stamp-build-id.mjs`. A stale process reports its old ID; editing `src/` without re-stamping fails the recomputed check. The report is cooperative, not a signature, and covers `src/` only.

**Defect at cause (card 03 `mxrzskrn-9-ijqlu6`, 2026-12-18):** the stamp script existed but nothing ran it. At that time `build` was only `vite build`, so v1.1.4, v1.1.5 and v1.1.6 all shipped and reported `bf494bca…` (v1.1.5 rollout evidence). **Lesson: the stamp must be part of the build, or the ping lies.** Fix:
- `build` = `node scripts/stamp-build-id.mjs && vite build` in the original fix; after the 2.6 legacy retirement (card 12.2) it is `node scripts/stamp-build-id.mjs && node scripts/build-gui-core.mjs` (there is no Vite GUI bundle);
- `check:build-id` (`--check`, exit 1 with expected and actual IDs) runs in `verify` **before** the build. Running it after `build` (the first version, card 03 review round 1) can never fail, because `build` re-stamps first;
- the release tooling (`update-veyra-core` `scripts/server-bundles.mjs` `staleBuildStamp`) refuses to bundle a package whose stamp is stale (test `tests/server-bundles-stamp.test.mjs`).
- **Same defect in every stamped package:** Swarm, Secrets and Fusion web search were stale at HEAD too, and Claude Connector (`src/build-id.mjs`) only happened to be current. None of their builds ran the stamp. All five now stamp in `build`, and Swarm and Fusion check first in `verify`.

**Commit rule:** `src/build-id.ts` changes with every `src/` change, so commit it stamped from the tree being committed. When other uncommitted `src/` edits are present, compute it from that tree, not from the working copy.
