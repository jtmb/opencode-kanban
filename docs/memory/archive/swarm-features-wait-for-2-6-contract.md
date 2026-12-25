---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"swarm-features-wait-for-2-6-contract","title":"The 2.6 Kanban GUI's Swarm features wait for Swarm's 2.6 contract (superseded)","tags":["kanban","opencode-2.6","swarm","contract","decision"],"kind":"decision","updated":"2026-12-19","verified":"2026-12-19","origin":"tested-lesson","sources":["gui/lib/swarm.js","docs/ARCHITECTURE.md","tests/gui_swarm.test.mjs"],"claims":[{"id":"swarm-absent-behaviour-until-contract","type":"decision","status":"superseded","supersededBy":"kanban-2-6-window-memory-and-swarm#swarm-v2-consumed","evidence":["gui/lib/swarm.js","docs/ARCHITECTURE.md"]}]}
---

# The 2.6 Kanban GUI's Swarm features wait for Swarm's 2.6 contract (superseded)

Decision of card 12.2, plan item K7 (2026-12-18). Superseded on 2026-12-19 by kanban-2-6-window-memory-and-swarm.

- **Was:** keep the legacy Swarm-absent behaviour (no Project menu, pins, All boards, linked-session states or Start session node pickers) until Swarm published its 2.6 contract (`swarm-absent-behaviour-until-contract`).
- **Now:** Swarm publishes `opencode-swarm.nodes` contract v2 (12.5 S3), and `gui/lib/swarm.js` consumes it; the Project menu, pins, All boards and linked-session states are restored (`tests/gui_swarm.test.mjs`). Start session's node and project pickers are still not ported.
