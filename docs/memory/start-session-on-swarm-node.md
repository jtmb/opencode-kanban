---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"start-session-on-swarm-node","title":"Start session on another Swarm node","tags":["kanban","opencode-2.6","gui","swarm","start-session","decision","lesson"],"kind":"decision","updated":"2026-12-22","verified":"2026-12-22","origin":"tested-lesson","sources":["src/rpc.ts","src/index.ts","gui/init.js","gui/lib/start-dialog.js","gui/lib/swarm.js","tests/settings_rpc.test.ts","tests/gui_start.test.mjs","tests/board-appearance.mjs"],"claims":[{"id":"target-rpcs-location-scoped","type":"decision","status":"active","evidence":["src/rpc.ts","src/index.ts","tests/settings_rpc.test.ts"]},{"id":"goal-off-node-is-the-prompt","type":"decision","status":"active","evidence":["src/rpc.ts","src/index.ts","gui/lib/start-dialog.js","tests/settings_rpc.test.ts","tests/gui_start.test.mjs"]},{"id":"draft-on-404","type":"decision","status":"active","evidence":["gui/init.js","tests/gui_start.test.mjs"]},{"id":"dialog-frame-draws-body-only","type":"tested-lesson","status":"active","evidence":["gui/lib/start-dialog.js","tests/board-appearance.mjs"]}]}
---

# Start session on another Swarm node, and 2.6.4 dialogs draw their own header

**Decision (card 12.5, 2026-12-19).** The 2.6 Start session dialog gets legacy's **Run on** and **Project on node**
(session-link.tsx NodePicker and ProjectPicker). It shows them only while Swarm's `opencode-swarm.nodes` v2 contract
is in use. A Swarm node id is a host server key (`"local"` is this app's own).

- **Location-scoped RPCs.** Another node's project is served by its own Kanban server half, through `targetChoices`
  and `targetStart`. They take no session: the call's `{ server, directory }` picks the instance, as `boardExport`
  does. The board's own node keeps `sessionChoices` and `startSession`, which are checked against the caller's chat.
  Any authorised client can already create a chat there, so the new methods grant nothing new.
- **A goal off the board's node is the prompt.** `targetStart` takes an optional `goal` (`src/rpc.ts`, `src/index.ts`),
  and the switch is always drawn (`start-with-goal-always-shown`): on another node the goal is the prompt itself,
  because that agent cannot read this board's card. An older Kanban there answers `goal:false` and the dialog says
  to update it; a project that answers 404 has no Kanban and the dialog says so. A refused goal is reported. This replaces the earlier rule that the
  goal was offered only on the board's own node.
- **Draft on 404.** When that project has no Kanban, the RPC answers 404 and the window opens a draft there
  (`Layout.OpenDraft`). The draft is not linked, as legacy's fallback was not.
- After a start elsewhere, the chat is linked with the node's key as its server, and Swarm is asked to follow it
  (`track`). A node change takes Swarm's `nodesMatch` best project.

**Lesson (Desktop 2.6.4 off-screen capture).** A large plugin dialog's frame draws only the body.
`DialogSpec.title` is the dialog's accessible name and is not shown. Without `ui.dialogHeader` the dialog has no
heading and no close button, and its text sits flush on the frame's edge. Draw `ui.dialogHeader({ title,
description })` (16 in from the frame) and pad the body 16 to match. A button's icon is always leading, so a
picker-style button reads "⌄ name"; use a neutral button with no icon. A multiline `ui.field` ignores `h: "full"`;
`grow: 1` makes it fill. New card and Find card also draw this header; see `gui/lib/card-dialog.js` and `tests/gui_dialogs.test.mjs`.

Proof: `tests/settings_rpc.test.ts` (targetChoices/targetStart in the location's directory, with a prompt or a goal
and a refused goal); `tests/gui_start.test.mjs` (scopes, link server, tab, track, the project prompt, the goal on
another node, draft on 404); captures and checklist in `docs/planning/evidence/vf-12-5-remaining-2-6-20261218/k-start-node/` (repository root).
