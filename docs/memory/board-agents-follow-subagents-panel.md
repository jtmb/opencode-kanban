---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"board-agents-follow-subagents-panel","title":"Agents the board starts follow the Subagents settings","tags":["hooks","reviewer","subagents","model","orchestration-plugin","integration"],"kind":"decision","updated":"2026-12-30","verified":"2026-12-30","sources":["src/launch-policy.ts","src/hooks-starters.ts","src/hooks-agent.ts","src/hooks-waiting.ts","src/index.ts","src/tools.test.ts","docs/HOOKS.md"]}
---

# Agents the board starts follow the Subagents settings

- **Defect (cause), 2026-12-30:** the owner set Reviewer to a deepseek model in the Subagents panel; the board started it on
  Claude Opus. The board creates the agent's chat with `ctx.session.create` and named no model, and the panel acted only in
  the hook on the native `subagent` tool, which a created chat never passes through.
- **Rule:** anything that starts an agent by creating a chat must ask the panel first. A tool hook does not cover it.
- **How they meet:** the orchestration plugin leaves an entry under `Symbol.for("opencode-orchestration.launch-policies.v1")` on
  `globalThis`, one per mounted folder. The board takes the newest entry of its own folder. No imports, no hard dependency.
- **Refuse, never guess:** Off, an unreadable setting or an unavailable model stops the start before any reservation, so it
  costs no hourly slot and the same delivery can start later. A refused review says so once on its card.
- **Startup order:** plugins of a folder load side by side and the board may have queued work, so for ten seconds an absent
  entry is treated as late, not as "not installed".
- A linked chat keeps its own model: it is the user's chat, not a new agent.