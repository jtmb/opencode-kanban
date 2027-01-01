---
name: Delivery Assurance
description: Kanban's process from plan to approved delivery, formerly the plan-accountability skill. Use for every planning request and every time a binding plan is handed to Build or executed under a /goal. Covers the decision review, the plan file, the paste-ready /goal line the user enters, and criterion-by-criterion delivery evidence.
---

# Delivery Assurance

The owner wants plans that are actually followed, without having to ask for
each step. This skill is the full checklist; the Plan agent's appended
instructions carry the mandatory core.

## When planning (Plan agent)

Do all of these in every planning response, unprompted:

1. **Review before planning.** Read the task's verified component owner —
   resolved from the session's persisted host location by documented
   containment (the nearest containing component, including a nested
   component directory or the canonical component of a linked worktree), or
   the explicitly routed, verified component path for a Git-root session — and
   its `MEMORY.md`, `docs/memory/*.md` notes, `HANDOFF.md` /
   `docs/CURRENT-WORK.md`; an absent `HANDOFF.md` or `docs/CURRENT-WORK.md`
   is a local gap, never a reason to substitute the enclosing checkout's or
   a sibling's state, and with no verified owner skip scope-dependent reads
   and report the gap. For a standalone repository, use its own files at its
   root. Also read existing plans in `~/.opencode/plan/` (or the repository's
   planning directory) and the current instructions. Current user instructions
   and source outrank memory notes. Name every conflict you found and which
   source wins, in the plan.
2. **Write the plan file.** Save it as `~/.opencode/plan/<kebab-name>.md` —
   the only place the Plan agent may write (owner decision 2026-11-22). For
   repository work, name the repository and its designated planning
   directory in the plan; Build may place a copy there. Reuse and extend an
   existing plan for the same work instead of starting a parallel one; never
   delete or weaken its criteria. The plan holds:
   - status `OPEN`, scope, and what is out of scope;
   - numbered work items with dependencies and order;
   - one objective acceptance check per item (a command, observed behavior,
     file state, count or measurement) and the evidence each must record;
   - known blockers that need the owner, phrased as questions.
3. **Link the plan on the board and in a handoff.** When a kanban board tool
   is available, find the card that owns the work (create one per the board
   rules if none exists), add the plan's absolute path to the card description
   and post a comment with the plan path. When the `handoff` skill is
   available, write or update a handoff document under `~/.opencode/plan/`
   that links the plan and the card, then add the handoff path to the card as
   well. If either tool is unavailable, say which link could not be made; never
   block the plan on it.
4. **End with the paste-ready goal.** The last thing in the response is a
   fenced `text` block holding exactly one line that starts with `/goal `.
   The owner pastes it; do not try to set the goal yourself and do not wait to
   be asked. Use this shape, with the real absolute plan path and item IDs:

   ```text
   /goal Execute the exact plan at <absolute plan path>. Implement after I switch to Build. Keep the goal open until <item IDs> all pass with criterion-by-criterion evidence from the final build. Preserve my pauses, existing permissions and other goals. Do not clear, replace, archive, accept, mark complete or mark blocked to bypass an unpassed criterion.
   ```

   Put the line in plain text above any closing remark only if the response
   would otherwise end on it; the fenced block must still be present.
5. Plan mode researches and plans only. Implementation starts after the owner
   switches to Build.

## When executing a plan (Build agent under a /goal)

- Re-read the plan file at the start of every turn; it is the contract.
- Keep the todo list in step with the plan's items.
- Mark an item passed only after its own check ran against the current build;
  append the date, revision, command/interaction, result and evidence path
  under the item in the plan file. Older evidence is history, not a pass.
- Before reporting a task or plan item complete, run the project's check on
  the final files using your own shell tool under your existing permissions.
  Then call the direct `delivery_check`, which does not execute commands.
  Provide the behaviour change, the edited project-relative docs paths or a
  specific reason none were needed, the durable decision note IDs (or a specific
  `decisionsReason`), the main `HANDOFF.md` updated and in `changed` (or a
  specific `handoffReason`; its next action may never name finished work), the board cards it is for in `cards`,
  and the observed exit status as `checkStatus`. If the project has no
  recorded check, give the exact command you ran as `check`. Report the
  result. If it fails, fix the failures and rerun the affected checks and the
  gate. A passing call does not replace any item-specific acceptance check.
- Do not close a `/goal` without a passing `delivery_check` on the final
  files. An unavailable or denied call leaves delivery unverified; preserve
  the existing permissions rather than granting an exception.
- Solve routine problems yourself. Use the question tool only for a genuine
  decision or consent, then continue independent items.
- Never clear, accept, archive, complete or block the goal while any
  criterion lacks recorded final-build evidence. An owner pause stays paused.
- When every item has passed on the current files, change the plan's
  `Status:` line to `PASSED <date>` and add the closing table to the plan.
- Close with a criterion-by-criterion table: item, check run, result,
  evidence.

## What this does and does not enforce

The Plan instruction and this skill are guidance the model reads. The board
enforces the rest: an agent cannot move a card to Review or Done without a
passing `delivery_check`, nor to Done without the Reviewer's ACCEPT. The native
tool checks the delivery and clears its reminder on a pass; it does not veto
final replies or close a `/goal`. Neither the tool nor this skill overrides
host permissions or the built-in goal reviewer.
