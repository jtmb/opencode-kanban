---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"github-list-object-media-shape","title":"GitHub directory listings return one object","kind":"tested-lesson","tags":["kanban","github-sync","transport","nested-layout","testing"],"updated":"2026-12-17","verified":"2026-12-17","origin":"tested-lesson","review":{"basis":"tested-lesson","reference":"2026-12-14 live read-only probe against the private board repo; docs/planning/evidence/ws-kanban-list-fix-tests.log","reviewedAt":"2026-12-14"},"sources":["src/sync/github.ts","src/sync/nested-layout.ts","tests/github_list_shape.test.ts"],"claims":[{"id":"dir-object-shape-accepted","type":"tested-lesson","evidence":["src/sync/github.ts","tests/github_list_shape.test.ts"]},{"id":"fixture-transport-blind-spot","type":"tested-lesson","evidence":["tests/github_list_shape.test.ts"]},{"id":"diagnose-with-real-transport","type":"tested-lesson","evidence":["src/sync/github.ts"]}]}
---

# GitHub object media type returns a dir object, not a bare array, for directory listings

- **Defect** (`dir-object-shape-accepted`): `GitHubTransport.list` requests `Accept: application/vnd.github.object+json`; for a directory that returns `{ type: "dir", entries: [...] }`, but it accepted only a bare array. Every real listing failed as `unsafe`, and the fail-closed nested-layout guard showed the generic unsafe message instead of telling the owner to Join. It now accepts a bare array or `type: "dir"` with `entries`; everything else still fails closed.
- **Blind spot** (`fixture-transport-blind-spot`): tests replaced `transport.list` at the transport level, so the `gh` response shape was never exercised. `tests/github_list_shape.test.ts` now drives the real transport with a fake `gh` runner.
- **Diagnosis** (`diagnose-with-real-transport`): diagnose such refusals with the plugin's own transport, read-only against the repository, not with fixture transports.

Details: `src/sync/github.ts` (`list`), `src/sync/nested-layout.ts` (`listing`, `nestedLayoutPaths`).
