---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"move-activity-sync-compatibility","title":"Move column names stay local","tags":["kanban","activity","github-sync","schema-2","compatibility"],"kind":"decision","updated":"2026-12-17","verified":"2026-12-17","sources":["src/tools.ts","src/sync/projection.ts","src/sync/projection.test.ts","src/sync/changes.ts","src/sync/github.ts","src/sync/library.ts","src/sync/github.test.ts","tests/multi_project_layout.test.ts"],"origin":"user-instruction","review":{"basis":"user-instruction","reference":"Card mx36lbuu round-4 request: normalize legacy move names before queue/library safety screening and upload exactly the normalized, validated single-file document","reviewedAt":"2026-11-30"},"claims":[{"id":"move-names-local-for-schema-2","type":"decision"},{"id":"move-get-ids-not-truncated","type":"decision"},{"id":"old-move-names-stripped-at-sync-boundaries","type":"decision"},{"id":"normalize-move-names-before-screening-and-upload","type":"decision"}]}
---

# Move column names stay local to preserve shared schema-2 compatibility

- Move activity keeps source and destination column IDs and may keep local name snapshots. `kanban.get` returns exact IDs and clips only display names (`move-get-ids-not-truncated`).
- The shared schema-2 projection includes only `from` and `to` IDs: no name snapshots and no schema version change, because older validators compare the document with their exact allowlisted projection (`move-names-local-for-schema-2`).
- Replay, shared-document validation/export and library reads strip `fromName`/`toName` before safety screening, keeping `from`/`to` (`old-move-names-stripped-at-sync-boundaries`); a legacy single-file write uploads exactly the canonical bytes of the normalized document that passed validation (`normalize-move-names-before-screening-and-upload`).
- The GUI may use local snapshots without migrating boards; legacy rows resolve IDs against current columns.

Details: card mx36lbuu; `src/sync/projection.ts`, `changes.ts`, `github.ts`, `library.ts`; tests `src/sync/github.test.ts` and `tests/multi_project_layout.test.ts`.
