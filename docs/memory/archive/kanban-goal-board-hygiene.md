---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"kanban-goal-board-hygiene","title":"Kanban goals keep the board fresh, follow up reviews, and cover both agent layouts","tags":["kanban","goal","review","subagents"],"kind":"decision","updated":"2026-12-14","verified":"2026-12-14","sources":["src/goal-text.ts","src/goal-command.test.ts","tests/gui_smoke.test.mjs"],"claims":[{"id":"goal-board-hygiene","type":"decision","status":"active","evidence":["src/goal-text.ts","src/goal-command.test.ts","tests/gui_smoke.test.mjs"]}]}
---

## Decision

On 2026-12-04 the owner asked that every Kanban goal carry these instructions.
This covers both `/kanban_goal` and the board's "Start with goal":

- Do not let board state go stale, subtasks included.
- Follow up on subtasks that have been reviewed.
- Continue the subagent delegation cycle.
- Account for runs that use no subagents, and cover both single-agent and
  orchestrator layouts.

`src/goal-text.ts` holds them once, in the shared `BOARD` block that both entry
points use:

- On start, on resume and before ending a turn, page through every in-scope
  card and subtask at all levels, read the comments on each one in review, and
  fix anything stale.
- Post the delivery comment before the move to review. Act once, at once, on
  the independent verdict for the current delivery: the newest review after the
  latest delivery comment. Card comments are kept, so older verdicts are
  history and must not trigger a move.
- **Orchestrator** (may not edit or run commands): delegate work and checks,
  and dispatch the next step as each result arrives. If no subagent can run an
  item, mark it unresolved and continue; never pause to ask.
- **Single agent** (may delegate, need not): do the work itself. If no
  @Reviewer can run, post a labelled self-review and leave the card in review.
- A self-review never counts as approval unless the owner explicitly allows it.
  This follows the reviewer gate in `docs/RULES.md`.

The shortening kept the earlier safeguards: "a board update or a list of next
steps is not progress", "never repeat an unchanged check", "finish on the
signed-in page", "why alternatives fail" and "never claim missing proof".

## Constraint

The host's `/goal` refuses an objective over 4000 characters (`GOAL_LIMIT`).
`PROMPT_ROOM` (100) keeps a one-card goal with a 200-character title under
`GOAL_LIMIT - PROMPT_ROOM` (3,900), short enough to leave room for the owner's prompt. Start session refuses anything
longer with a clear message. Keep rules short, and fold duplicates rather than
adding lines.
