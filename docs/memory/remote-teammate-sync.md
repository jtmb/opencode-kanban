---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"remote-teammate-sync","title":"Remote teammates sync independently through private GitHub","tags":["kanban","github-sync","swarm","seed"],"kind":"decision","updated":"2026-12-11","verified":"2026-12-19","sources":["docs/ARCHITECTURE.md","src/sync/bind.ts"],"claims":[{"id":"remote-teammate-sync","type":"decision","evidence":["docs/ARCHITECTURE.md","src/sync/bind.ts"]}],"origin":"user-instruction"}
---

# Remote teammates sync independently through private GitHub

Each teammate signs in with their own GitHub account on their machine and joins the existing board in the same private repository. Each installation syncs directly with GitHub; no shared LAN, Swarm or remote OpenCode server is required. Swarm is optional for administration and observation.

Seed only when creating a new board. A creator's saved `seed` mode records how the connection began, not permission to reseed. Reconnect by reconciling the existing board. If the shared document is missing, stop and investigate rather than recreating it.

This clarifies `github-sync`. Sources: `docs/ARCHITECTURE.md` and the reconnect checks in `src/sync/bind.ts`.
