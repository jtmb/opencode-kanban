---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"launch-then-link","title":"A started chat is not a failed launch when its card link races a board edit","tags":["kanban","sessions","dialog"],"kind":"lesson","updated":"2026-12-19","verified":"2026-12-19","sources":["gui/init.js","gui/lib/start-dialog.js","tests/gui_start.test.mjs"],"claims":[{"id":"launch-then-link","type":"tested-lesson","status":"active","evidence":["gui/init.js","gui/lib/start-dialog.js","tests/gui_start.test.mjs"]}]}
---

# A started chat is not a failed launch when its card link races a board edit

A shared panel can change callers while the new chat starts. Previously an unconfirmed link threw into the launch error handler and re-enabled Start. Pin the original caller, project and card before starting. A returned chat ID ends the launch; close its dialog and open the tab. Read the original board before writing and after uncertain writes, checking the server and chat ID before appending. Retry link never starts another chat. The GUI tests cover caller changes, stale revisions, lost acknowledgements and real launch refusal.
