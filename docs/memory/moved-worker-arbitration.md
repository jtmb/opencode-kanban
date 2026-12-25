---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"moved-worker-arbitration","title":"Moved worker arbitration: one registry","tags":["kanban","sync","moved","worker","registry"],"kind":"decision","updated":"2026-12-17","verified":"2026-12-17","sources":["src/sync/registry.ts","src/sync/server.ts"],"origin":"observed-result","review":{"basis":"observed-result","reference":"2026-12-13 source review of src/sync/registry.ts and src/sync/server.ts; design recorded, no regression run claimed","reviewedAt":"2026-12-13"},"claims":[{"id":"authority-order","type":"decision"},{"id":"strict-approval-probe","type":"decision"},{"id":"one-registry-key","type":"decision"},{"id":"mixed-builds-restart","type":"decision"},{"id":"rollback-relinquishes-authority","type":"decision"}]}
---

# Moved worker arbitration

Details: `src/sync/registry.ts` and `src/sync/server.ts`.

- **Authority order** (`authority-order`): one project has one shared registry and at most one worker. Owners rank by transport identity: approved checkout (2) beats moved registration (1), which beats a plain default location (0). Among defaults a persistent location wins, then the newest; among checkouts the newest wins so a changed approval takes effect.
- **Strict approval probe** (`strict-approval-probe`): a moved owner runs only while the probe proves the captured approval still matches the owner files and saved authorization. It fails closed and is separate from the worker's tolerant settings read; competing moved approvals are probed newest first and a stale owner is skipped. If none is current the project stops writing rather than fall back to the unapproved repository root.
- **One registry key** (`one-registry-key`): a single shared key for every build and module graph; a second key would let two workers own one project, so the shared shape is versioned rather than the module URL.
- **Mixed builds restart** (`mixed-builds-restart`): an older module graph treats a moved transport as an ordinary default owner, which the registry cannot distinguish. The supported resolution is a full service restart; no cross-version compatibility is claimed.
- **Rollback by release** (`rollback-relinquishes-authority`): when the checkout unloads the project returns to the moved registration, and when that is released to the ordinary location; while any moved registration exists it stops instead of reverting to the unapproved root. The old worker drains before the next starts, so two workers never submit at once.

Limits: source-backed design; no regression execution or test result is claimed.
