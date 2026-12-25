---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"start-with-goal-always-shown","title":"Start with goal is always shown, off with a reason when it cannot be used","tags":["kanban","start-session","goal","dialog","swarm"],"kind":"decision","updated":"2026-12-22","verified":"2026-12-22","sources":["gui/lib/start-dialog.js","src/index.ts","src/rpc.ts","tests/gui_start.test.mjs"],"origin":"tested-lesson","claims":[{"id":"goal-switch-always-drawn","type":"decision","status":"active","evidence":["gui/lib/start-dialog.js","tests/gui_start.test.mjs"]},{"id":"goal-on-another-node-is-the-prompt","type":"decision","status":"active","evidence":["gui/lib/start-dialog.js","src/index.ts","src/rpc.ts","tests/gui_start.test.mjs"]}]}
---

# Start with goal is always shown, off with a reason when it cannot be used

Owner report 2026-12-21, card mxy8580w-1z-smm3fe: Start with goal was missing from Start session.

- **Cause.** `gui/lib/start-dialog.js` left the switch out, with no word why, when another machine was chosen under Run on, while the choices were loading, when they failed to load, or without a `/goal` command. Which of these the owner met is not known.
- **Decision.** The switch is always drawn. When it cannot be used it is off, and a line says why. A goal picked while the choices load is turned off by an answer that rules it out, and the line says it was turned off.
- Only a 404 answer means that a project has no Kanban. After any other failure the goal can still be tried, and the server says so if it cannot run.
- **On another machine** the goal is the prompt itself (`targetStart` with `goal: true` in `src/index.ts` and `src/rpc.ts`), because that agent cannot read this board's card. An older Kanban there still answers goal:false, and the dialog says to update it.
- A failed goal is reported, never dropped quietly.
- **Proof.** `tests/gui_start.test.mjs`.
- This replaces the earlier statements in this memory root that the goal was offered only on the board's own machine (`start-session-on-swarm-node`, `start-session-choices`).
