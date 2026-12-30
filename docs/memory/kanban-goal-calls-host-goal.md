---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"kanban-goal-calls-host-goal","title":"/kanban_goal must call the host goal command","tags":["goal","kanban-goal","command"],"kind":"tested-lesson","updated":"2026-12-30","verified":"2026-12-30","sources":["src/goal-command.ts","src/goal-command.test.ts","tests/live-hooks.mjs"],"claims":[{"id":"goal-not-prompt","type":"tested-lesson","status":"active","evidence":["src/goal-command.test.ts","tests/live-hooks.mjs"]}]}
---

# /kanban_goal must call the host goal command

- **Cause:** the command sent its text with `ctx.session.prompt`, so the chat got a long message and no goal existed.
- **Fix:** `ctx.session.command` with the host's own `goal`. Over 4,000 characters the request is posted first without
  starting a turn and the goal points to it. A failure is shown; it is never sent as a prompt instead.
- Seen on OpenCode 2.7.0 only.