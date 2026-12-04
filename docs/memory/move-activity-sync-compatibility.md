---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"move-activity-sync-compatibility","title":"Move column names stay local to preserve shared schema-2 compatibility","tags":["kanban","activity","github-sync","schema-2","compatibility"],"kind":"decision","updated":"2026-11-30","verified":"2026-11-30","sources":["src/tools.ts","src/sync/projection.ts","src/sync/projection.test.ts","src/sync/changes.ts","src/sync/github.ts","src/sync/library.ts","src/sync/github.test.ts","tests/multi_project_layout.test.ts"],"origin":"user-instruction","review":{"basis":"user-instruction","reference":"Compatibility round-4 request: normalize legacy move names before queue/library safety screening and upload exactly the normalized, validated single-file document","reviewedAt":"2026-11-30"},"claims":[{"id":"move-names-local-for-schema-2","type":"decision","evidence":["src/sync/projection.ts","src/sync/github.ts","src/sync/projection.test.ts"],"review":{"basis":"user-instruction","reference":"Compatibility review finding 1: do not add name snapshots to the shared schema-2 document or bump its version","reviewedAt":"2026-11-30"}},{"id":"move-get-ids-not-truncated","type":"decision","evidence":["src/tools.ts","src/tools.test.ts"],"review":{"basis":"user-instruction","reference":"Compatibility review finding 3: return exact column IDs and clip display names only","reviewedAt":"2026-11-30"}},{"id":"old-move-names-stripped-at-sync-boundaries","type":"decision","evidence":["src/sync/changes.ts","src/sync/github.ts","src/sync/changes.test.ts"],"review":{"basis":"user-instruction","reference":"Compatibility round-3 instruction: strip fromName/toName when pending moves replay and when shared documents validate or export; retain from/to","reviewedAt":"2026-11-30"}},{"id":"normalize-move-names-before-screening-and-upload","type":"decision","evidence":["src/sync/changes.ts","src/sync/github.ts","src/sync/library.ts","src/sync/github.test.ts","tests/multi_project_layout.test.ts"],"review":{"basis":"user-instruction","reference":"Compatibility round-4 request: sanitize queued and library input before remaining safety checks, and upload the normalized validated writer document byte-for-byte","reviewedAt":"2026-11-30"}}]}
---

# Move column names stay local to preserve shared schema-2 compatibility

## Decision

- Move activity retains source and destination column IDs and may keep local name snapshots. `kanban.get` returns exact IDs; only display-name fields are clipped.
- The shared schema-2 projection includes only the existing `from` and `to` IDs. It does not publish name snapshots or change the schema version, because older validators compare the document with their exact allowlisted projection and reject unknown activity fields.
- Replay, shared-document validation/export, and library-file reads strip `fromName` and `toName` before safety screening, retaining `from` and `to`. Other unsafe fields remain subject to the existing checks.
- A legacy single-file write uploads exactly the canonical serialized bytes of the normalized document that passed validation, not the original name-bearing input.
- The GUI can use local name snapshots without migrating boards. Legacy rows without snapshots resolve IDs against current columns.

## Evidence

- `src/sync/projection.ts` defines the move-name sanitizer; `src/sync/changes.ts` applies it before queue screening and replay.
- `src/sync/github.ts` normalizes remote documents, queue entries, and export values; its legacy single-file writer serializes and revalidates the normalized value before upload.
- `src/sync/library.ts` normalizes a parsed board file before exact-shape, secret, and path checks and returns normalized text.
- `src/sync/github.test.ts` pins exact uploaded bytes, name-only queue recovery, and rejection of unrelated secret data; `tests/multi_project_layout.test.ts` pins name-only library read recovery and rejection of unrelated secret data.
- `src/sync/projection.test.ts` and `src/tools.test.ts` retain the existing mixed-version shape and exact-ID coverage.
