---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"desktop-board-pin-scope","title":"Desktop Board pin: one optional target per source project","tags":["kanban","desktop","board","pin","preferences","project-scope"],"kind":"decision","updated":"2026-12-20","verified":"2026-12-20","sources":["src/prefs.ts","src/location.ts","src/store.ts","gui/lib/projects.js","gui/lib/panel.js","tests/gui_swarm.test.mjs","tests/gui_views.test.mjs","README.md"],"claims":[{"id":"per-source-project-pin","type":"decision","evidence":["src/prefs.ts","src/location.ts","gui/lib/projects.js","tests/gui_swarm.test.mjs","tests/gui_views.test.mjs","README.md"]},{"id":"chat-commands-follow-source-session","type":"decision","evidence":["gui/lib/projects.js","tests/gui_views.test.mjs","README.md"]},{"id":"stale-pin-fails-closed","type":"decision","evidence":["gui/lib/projects.js","gui/lib/panel.js","tests/gui_swarm.test.mjs","README.md"]},{"id":"host-session-list-compatibility","type":"decision","evidence":["gui/lib/projects.js","tests/gui_swarm.test.mjs","tests/gui_views.test.mjs"]}]}
---

# Desktop Board pin: one optional target per source project

## Decision

- Work and shared veyra-core are independent project boards. Showing one board never merges, moves or rebinds the other project's board.
- The native Desktop Board has one explicit, optional remembered target per source project, keyed by the project the Board was opened from. It is an owner preference, not board data (`src/prefs.ts`, `src/location.ts`).
- Chat commands (`/card`, `/card-open`, Find card and the rest) still act on the originating session's project, not on the board visible through a manual switch or pin; on 2.6 a pending command switches an overridden/pinned panel back to this chat's own project first (`tests/gui_views.test.mjs` pinned-command case).
- If a pinned target, its server or a session in it is unavailable, the Board shows the error with retry, back and stop-pinning choices (`Try again`, `Back to this chat's project`, `Stop pinning`); it never silently switches to another board (`gui/lib/panel.js`, `tests/gui_swarm.test.mjs`).
- The 2.6 pin target resolves through the host's session list: `projectSession` (`gui/lib/projects.js`) requires Swarm active, a still-listed project, and the newest top-level chat matching that project (and directory for a global project) from `Sessions.List({ server, directory })`; otherwise it fails closed with the named reason. The legacy bare-array/`{ data }` row adaptation was retired with the 2.5 client.

## Evidence

- Current 2.6 implementation: `gui/lib/projects.js` (`pinOf`, `core.pinBoard`, the Project menu's Pin and Stop pinning, `resolvePin`/`retryPin`), `gui/lib/panel.js` (the failed and pin-opening screens offer Try again, Back to this chat's project or Stop pinning), `src/prefs.ts`/`src/location.ts` (`pinnedBoard`/`pinBoard` under `locationKey(source)`; `decodePins` drops malformed entries; `src/store.ts` re-exports both).
- `tests/gui_swarm.test.mjs` covers pin open/failure/retry/unpin; `tests/gui_views.test.mjs` covers project-menu switching, pinned-command routing to the chat's own board and shared sessions; `README.md` "Remembering another project's board".
