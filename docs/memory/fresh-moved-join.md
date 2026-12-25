---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"fresh-moved-join","title":"Fresh moved Join: paired approvals","tags":["kanban","sync"],"kind":"decision","updated":"2026-12-17","verified":"2026-12-19","sources":["src/sync/moved-join.ts","src/sync/moved-layout.ts","src/sync/identity.ts","src/sync/repo-local-remote.ts","src/sync/bind.ts","src/sync/server.ts","docs/ARCHITECTURE.md"],"origin":"observed-result","review":{"basis":"observed-result","reference":"Independent review ACCEPT of the fresh moved Join, 2026-12-14; source review only, no test run claimed","reviewedAt":"2026-12-14"},"claims":[{"id":"join-only-never-seed","type":"decision"},{"id":"paired-approvals-pin-migration","type":"decision"},{"id":"scoped-and-moved-exclusive","type":"decision"},{"id":"migration-commit-is-ancestry-floor","type":"decision"},{"id":"head-equality-before-install","type":"decision"},{"id":"read-only-bootstrap-never-publishes","type":"decision"},{"id":"strict-write-authorizer-separate","type":"decision"},{"id":"identity-created-once","type":"decision"},{"id":"identity-rollback-on-failed-install","type":"decision"},{"id":"nested-refusal-is-not-authority","type":"decision"}]}
---

# Fresh moved Join

Details: `docs/ARCHITECTURE.md` § Fresh moved-board Join.

- **Join only, never Seed** (`join-only-never-seed`): a brand-new client joins through explicit Join mode plus the separate bind action; no implicit confirmation, reconnect or replacement. A pending approval is refused, and a fresh moved preview never offers Seed.
- **Paired approvals pin the migration** (`paired-approvals-pin-migration`): `moved-layout.json` and `moved-layout.lock.json` must agree exactly, pinning the board ID, numeric repository identity and name, `main`, and the immutable migration commit.
- **Scopes are exclusive** (`scoped-and-moved-exclusive`): resolving both scoped checkout and moved authority is refused before a transport is chosen.
- **Ancestry floor, not pinned tree** (`migration-commit-is-ancestry-floor`): the head must descend from the migration commit; index, board and receipts are verified at that exact head, rechecked before install (`head-equality-before-install`).
- **Read-only bootstrap** (`read-only-bootstrap-never-publishes`): setup reads keep scope, ancestry and snapshot checks but refuse every commit, so they never Seed, create, publish or delete. Writes need a separate strict bound-client authorizer (`strict-write-authorizer-separate`): a read approval never becomes a write approval.
- **Identity once** (`identity-created-once`): a fresh Join creates a unique new identity; a bound client reuses its exact saved one. Install is transactional (`identity-rollback-on-failed-install`): failure rolls back a created identity or restores prior bytes, an unreadable identity is kept, and a landed binding keeps its identity.
- **A nested refusal is not authority** (`nested-refusal-is-not-authority`): it becomes one clear message and grants no approval or Seed alternative.

Limits: source-backed design; no test or live run is claimed.
