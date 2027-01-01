# Delivery Assurance

How a request becomes finished, approved work on the board. Delivery Assurance is one
built-in part of Kanban. It covers the plan, the evidence, the delivery check and the
Reviewer's approval. Until 2026-12-31 the planning half was called Plan Accountability.

## The path of a card

```mermaid
flowchart LR
  A[Request] --> B[Card in Todo]
  B --> C[In Progress]
  C --> D[Update docs and memory]
  D --> E{delivery_check}
  E -- refused --> C
  E -- passed --> F[Delivery comment]
  F --> G{Move to Review}
  G -- no pass or no comment --> C
  G -- accepted --> H[Reviewer reads code, docs and notes]
  H -- CHANGES REQUESTED --> C
  H -- ACCEPT --> I{Move to Done}
  I -- no ACCEPT, or code changed --> C
  I -- accepted --> J[Done, commit]
```

| Step | Who | What runs | What stops the card | Where you see it |
| --- | --- | --- | --- | --- |
| 1. Request | Agent | `kanban_create` | Nothing, but a new card cannot start in Review or Done while planning is on. | The board |
| 2. Plan, when asked for | Plan agent | The Plan instructions and the `delivery-assurance` skill | Nothing. This step is guidance. | The plan file, linked from the card |
| 3. Work | Agent | Kanban notes each file changed by the edit, write and patch tools and reminds the agent that a check is due | Nothing | The card in In Progress |
| 4. Docs and memory | The same agent | Ordinary edits for docs. The project's memory tool for notes. | Checked in step 5 | The files |
| 5. Delivery check | Agent | `delivery_check` | Tests failed or not run, docs missing or untouched, a note that does not exist or was edited by hand, a main `HANDOFF.md` that was not updated or still names finished work as the next action, or no reason given | **Docs and memory** on the open card |
| 6. Delivery comment | Agent | `kanban_comment` with kind `delivery` | A comment without a file path or link does not count | The card's comments |
| 7. Move to Review | Agent | **Delivery check**, always on | No delivery comment, no pass for this card, an old pass, or code changed since | **Hooks**, under Entering Review and in Run history |
| 8. Review | Reviewer | **Review gate** hook | `CHANGES REQUESTED`. The Reviewer also reads the docs and notes and rejects wrong ones. | The Reviewer's reply on the card |
| 9. Move to Done | Agent | **Delivery check** and **Reviewer approval**, always on | No `ACCEPT` on the latest delivery, or a reviewed file changed since | **Hooks**, under Entering Done and in Run history |
| 10. Commit | Agent | The move returns a reminder with the card ID | Nothing | The commit |
| 11. Maintenance | Agent | **Docs and memory maintenance** hook opens one card when an epic is finished or the memory index is too big | That card follows the same path | The board |

## One tool for each job

| Job | Tool | Not to be confused with |
| --- | --- | --- |
| Is this work ready for review? | `delivery_check` | The project's own tests. The agent runs those itself and hands over the result. |
| Is this work right? | The Reviewer | `delivery_check`, which cannot judge a text or a reason. |
| Save, check or find a memory note | `repo_memory.py` in the Project Memory plugin | `project_memory_read`, which only reads. |
| Move, comment on or read a card | The `kanban_*` tools | Nothing else changes a card. |

## What is not enforced

- **People are not stopped.** Moving a card yourself in the window skips both gates.
- **Planning is guidance.** Nothing refuses a card because it has no plan.
- **A reason is only checked for length.** Whether it is true is for the Reviewer.
- **The test result is what the agent reports.** The check demands a fresh log inside the
  project and records its fingerprint, but it does not run the tests.
- **Turning Review gate off, or removing it, turns Reviewer approval off**, because no verdict can arrive.
  The same happens when the default hooks have no permission to run. The Hooks page then shows
  it as Off and names these three causes. A review that fails to start for another reason, such as
  Reviewer being switched off in Subagents, does not turn approval off: Run history says why, and
  you can move the card yourself.
- **Turning planning off turns the delivery check off.** That is `planning: false` in the
  plugin's options. A new card can then also start in Review or Done.

## The old name

Nothing you see or set is called Plan Accountability any more. Two places keep the old ID so that
older data keeps working:

- The skill's description says "formerly the plan-accountability skill". An old `/goal` line that
  names that skill leads the agent to `delivery-assurance` through the skill list. OpenCode has no
  aliases for skills, and a second copy under the old name would show the name again.
- [`migration/legacy-planning-state`](../migration/legacy-planning-state/index.ts) has the old
  plugin's ID, because OpenCode only lets a plugin read storage saved under its own ID. It runs
  only when you follow the migration steps below.

## Files

- [`src/planning/register.ts`](../src/planning/register.ts) registers `delivery_check`, the
  reminder, the optional `blockCommit` rule and the
  [`delivery-assurance` skill](../skills/delivery-assurance/SKILL.md). The reminder follows
  successful edit, write and patch calls, and a passing check clears it.
- [`check.ts`](../src/planning/check.ts), [`git.ts`](../src/planning/git.ts) and
  [`paths.ts`](../src/planning/paths.ts) are the check. [Its contract](DELIVERY-CHECK.md)
  lists every input, rule and failure code.
- [`src/planning/prompt.ts`](../src/planning/prompt.ts) holds the instructions for the Plan
  and Build agents.
- [`src/tools.ts`](../src/tools.ts) holds the two gates. [Board hooks](HOOKS.md) covers the
  Reviewer and the maintenance card.

Set `planning: false` in the Kanban plugin's options to turn the planning layer off without
disabling the board. `blockCommit` is off by default. Enable it to refuse a commit or push
while a check is due. See the [setup guide](../setup.md#delivery-assurance).

Run `npx --yes bun run check:all` from the Kanban package for its Bun tests, the Node
planning suite and the design check.

## Preserve pending checks when upgrading

OpenCode stores each plugin's pending edits separately. If you used the former
Plan Accountability plugin, use the one-time [migration procedure](../setup.md#preserve-pending-planning-checks).
Kanban merges the pending paths from the old plugin with its own paths. It skips
a legacy path only when a passing Kanban check already covered that path at or
after the legacy record's timestamp, or when the same transfer row was already
merged. A check for different paths cannot clear unseen legacy edits. Older
session-wide clear times cannot establish which paths were checked.

[`legacy-state.ts`](../src/planning/legacy-state.ts) saves the merged paths and
the transfer marker together for each session. A later delivery check clears
pending paths without clearing that marker. Reloading with the same transfer
resumes any unfinished rows and retries failed reminder updates using the
current pending paths. If the configured transfer cannot be imported,
`delivery_check` reports the failure and the optional `blockCommit` guard keeps
blocking commits and pushes until a reload can import it. Kanban never deletes
the old plugin's stored records. A new install needs no transfer.
