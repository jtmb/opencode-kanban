---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"tool-line-in-chat","title":"What a plugin controls of a tool call in the chat","tags":["tools","desktop","chat"],"kind":"tested-lesson","updated":"2026-12-31","verified":"2026-12-31","sources":["src/tools.ts","src/hooks-tools.ts","src/tool-chat-line.test.ts"],"claims":[{"id":"description-is-the-sentence","type":"tested-lesson","status":"active","evidence":["src/tools.ts","src/tool-chat-line.test.ts"]}]}
---
# What a plugin controls of a tool call in the chat

Tested on Desktop 2.7.0 by drawing made-up calls off-screen (`description-is-the-sentence`, card `mybgat8s-1e-a0piu4`).

- **A direct call shows** its name, the input named `description` without its label, then simple inputs as `name=value`. Metadata (title, summary, files), the result and output are not drawn. There is no plugin hook to draw it.
- **A running call** has the same line; OpenCode shows "Working" below it. A sample chat marked as finished hides that.
- **A Code Mode call** is drawn as a chip, `swarm.status (id: "job_1")`, with no work from us.
- **The recorded input is the AI's own.** OpenCode stores the call before `execute.before` runs, so a hook cannot add the title. It has to be an input the AI fills in.

**Rule.** A direct tool that takes IDs gets the optional `chatLine` input from `src/tools.ts`, holding the card's or hook's title only: the line does not wrap, and a whole sentence hid the column name.
