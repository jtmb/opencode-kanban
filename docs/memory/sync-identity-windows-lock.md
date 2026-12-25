---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"sync-identity-windows-lock","title":"Sync identity retries transient Windows file locks","tags":["kanban","sync","identity","windows","lock"],"kind":"lesson","updated":"2026-12-12","verified":"2026-12-19","sources":["src/sync/identity.ts","tests/identity.test.ts","docs/ARCHITECTURE.md"],"origin":"tested-lesson","review":{"basis":"tested-lesson","reference":"bun run verify exit 0; tests/identity.test.ts","reviewedAt":"2026-12-02"},"claims":[{"id":"identity-lock-retry","type":"tested-lesson","evidence":["src/sync/identity.ts","tests/identity.test.ts"],"review":{"basis":"tested-lesson","reference":"bun run verify","reviewedAt":"2026-12-02"}}]}
---

# Sync identity retries transient Windows file locks

The identity store writes atomically via temp file plus rename/link, and Windows scanners can briefly lock the destination. The store retries the whole operation up to 10 times on EPERM/EBUSY/EACCES with bounded backoff; cleanup failures are best-effort and invalid contents fail fast.

Count injected failures separately from real filesystem failures: the real rename can itself hit transient locks, so two injected locks alone cannot predict the total calls. Verify exactly three calls with controlled replacement, then verify the real rename sequence, the ten-attempt ceiling and the persisted identity independently.
