---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"one-registered-board-owner","title":"One registered board has one owner","tags":["kanban","sync","github","ownership","join","settings"],"kind":"decision","updated":"2026-12-17","verified":"2026-12-19","sources":["README.md","docs/ARCHITECTURE.md","src/sync/config.ts","src/sync/settings-store.ts","src/sync/bind.ts","src/sync/settings-store.test.ts","tests/sync_settings.test.ts"],"origin":"observed-result","review":{"basis":"observed-result","reference":"2026-12-11 Board investigation: distinct Work/veyra project IDs are bound in Join mode to the same target, and on-disk config and syncInfo agree; the ownership rule was re-verified against tracked source and tests","reviewedAt":"2026-12-11"},"claims":[{"id":"registered-board-identity","type":"decision"},{"id":"target-key-still-governs-recovery","type":"decision"},{"id":"refuse-new-owner-before-remote","type":"decision"},{"id":"existing-duplicates-are-left-alone","type":"decision"}]}
---

# One registered board has one owner

Details: `README.md` "One registered board belongs to one project"; `docs/ARCHITECTURE.md`; `src/sync/config.ts`, `settings-store.ts`, `bind.ts`.

- **Registered board identity** (`registered-board-identity`): the numeric GitHub repository ID, the branch and the board ID together. The configured path is not ownership, because the index resolves the file by board ID.
- **Target key still governs recovery** (`target-key-still-governs-recovery`): `targetKey` keeps the original bytes for ordinary boards, including a `kanban/data` default branch; only a marked `repoLocal: true` connection adds the scoped namespace, so receipts, retained history and recovery cannot cross layouts.
- **Refuse a new owner before the remote** (`refuse-new-owner-before-remote`): a new settings binding and a new explicit Seed or Join are refused before any remote read or publish while another project owns the board.
- **Existing duplicates are left alone** (`existing-duplicates-are-left-alone`): attached duplicates are not disconnected, rewritten or altered; removing a setup entry is a manual owner action.
