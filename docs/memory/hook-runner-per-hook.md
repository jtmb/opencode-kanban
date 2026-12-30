---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"hook-runner-per-hook","title":"Each hook chooses main agent or subagent","tags":["hooks","main-agent","subagent","reviewer","owner-decision"],"kind":"decision","updated":"2026-12-30","verified":"2026-12-30","sources":["src/hooks-engine.ts","src/hooks-agent.ts","src/hooks-starters.ts","docs/HOOKS.md"]}
---

# Each hook chooses main agent or subagent

- **Owner, 2026-12-30:** "make the toggle for main agent/subagent be part of the hook not a generic setting ... future
  hooks the user adds outside default need to support main/subagent switch." Reviewer is always a subagent.
- **Default, same day:** Docs and Memories use the main agent; the user can switch them to subagents. An added hook starts
  as a subagent.
- The choice is the action field `runner`; when absent, these defaults apply. A page-wide `hookMaintainer` setting existed for one day and was never
  released. Do not bring back a global setting for something that belongs to one hook.
- An added hook's work goes to the chat that delivered the card, else its one linked chat, else the chat that saved the
  hook. With none, the named agent does it as a subagent.