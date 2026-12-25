---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"project-sync-just-works","title":"Turning on sync should just work for every eligible project","tags":["kanban","sync","settings"],"kind":"decision","updated":"2026-12-12","verified":"2026-12-19","sources":["README.md"],"claims":[{"id":"project-sync-just-works","type":"decision","evidence":["README.md"]}],"origin":"user-instruction"}
---

# Turning on sync should just work for every eligible project

The owner requires ordinary Desktop Settings to work for every eligible project, not just veyra-core. Each teammate uses independent Git access. After setup, edits and complete board counts update automatically in both directions, including after restart or time offline. Nobody should maintain files, timers, scripts or machine-specific paths, reload, force a refresh or use Sync now.

Discover safe destinations, explain ambiguous choices and refuse unsafe ones. Offer an explicit choice to join an existing board. Require explicit approval before first publication or replacement; enabling sync alone grants neither. Keep projects isolated and preserve pending edits and history.

Owner requirement: `../../docs/planning/operations/one-board-every-card-20261211.md`, item 12 (mxk05zfx-b-nlgppn). This decision does not establish implementation or acceptance.
