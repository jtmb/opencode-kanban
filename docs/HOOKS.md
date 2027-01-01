# Board hooks — VF-13 design

This is the implementation contract, not a list of installed features.
Owner decisions: card `mxt1j7i4-as-5dratf`, comments `mxt1lti7-aw-8xws0h`
and `mxtpf1jm-1k-06eeg8`. Entering Review starts Reviewer automatically.
Outbound webhooks start off and require an owner setting.

## From a change to a run

Store hooks per board with its revision. Each has an ID, name, enabled flag,
optional starter identity, trigger, conditions, ordered actions and limits.
Only a successful server commit produces events. Compare the previous and
committed snapshots, never optimistic UI edits. Queue actions after releasing
the writer lock and recheck permissions and the current card before acting.

| Event | Match |
| --- | --- |
| `card.created` | New ID |
| `card.moved` | Column ID changed; optional from and to filters |
| `card.done`, `card.reopened` | Crossed the Done boundary in either direction: by moving the card, or by switching its column's Done role in Board settings |
| `card.assigned`, `card.commented` | Assignee changed or new comment ID |
| `subtask.added` | New parent relationship, including an epic gaining a child |
| `epic.childrenDone` | Nonempty child set first becomes entirely Done |
| `card.due` | Due instant reached; persist one occurrence per card and due date |

While the project server is loaded, a one-minute scan checks enabled due
rules against midnight UTC, including past dates after a restart. The server
saves the card and date alongside queued actions before dispatch. Changing
the due date prevents pending actions for the previous date from running.
The scan stops when the project server unloads.

`notify` writes the supplied text to the local board inbox for the assignee
(or Board if unassigned). It advances the saved action cursor with the inbox
entry. It does not send email or show a system notification.

All specified filters must match: type, column, priority, assignee, label,
parent presence and parent type. A label is the value of a custom field named
"Labels" or "Label" (added in Board settings and chosen on the card): a
multi-select or checkboxes field contributes its chosen values, a single-select
or radio field its chosen value. A legacy card value under
`customFields.labels` still matches. Other multi-select fields are not labels.
A dry run explains matches and skips without mutating cards, dispatching
agents, consuming budget or contacting a URL. A Card moved preview is judged
as the committed hook will see it: the sample card in its destination column,
so a Column filter on the source column does not match and one on the
destination column does.

## Actions and safeguards

Use normal board operations for move, set-field, comment and create-subtask.
Notify through the local inbox. Dispatch an authorized agent or automation through
the host in a new or explicitly linked project chat. Treat card content as
data, not authority. Never turn a card into a shell command. Webhooks require
HTTPS and explicit opt-in in Kanban Settings, not an agent-controlled flag.
Reject credentials in URLs and redirects; bound time and payload and log each
attempt without storing secrets or response bodies.

Carry the originating hook IDs through follow-on mutations. Skip any repeat
in the same chain and stop after three hook invocations along a branch.
Keep the newest 200 run records per board: hook, event, card, outcome,
duration, token usage when available and a safe explanation of errors or skips.
Failure does not undo the original board edit.

## Gates that are always on

The Hooks page also lists two gates that are part of the board, not rules in its settings:
**Delivery check** (entering Review and Done) and **Reviewer approval** (entering Done). They
have no switch, delete or test. `src/tools.ts` enforces them on an agent's move, before the
move is saved, and writes each pass or refusal to the same run records (`delivery-check` and
`reviewer-approval`). They read **Off** only when they cannot act. Delivery check: planning is
turned off. Reviewer approval: Review gate is off or removed, or the default hooks lack their
`starter` permission. A review that fails to start for another reason leaves approval on. See [Delivery Assurance](DELIVERY-ASSURANCE.md).

## Starter pipeline

A board nobody chose hooks for has the starters while the server-wide
**Default hooks in new chats** setting is on (stored as `hookDefaults`; absent
means on). They are listed at revision 0 and saved as revision 1 by the next
board edit or hook change, so a queued job always names a saved revision.
A board with saved hooks, even an empty list, ignores the setting. Changing it
needs the `kanban.hooks_enable` permission. Older boards made before hooks get
the starters the same way. Disabling or deleting survives reopening.
An explicit **Add default hooks** restores missing starters without
duplicates. It also grants the `starter` permission they need, on purpose even
after the owner turned it off: pressing it is the request to run them. Boards
it filled before 2026-12-30 lack that grant and every run failed with
"permission denied"; it is restored on read unless the owner saved the
permission page (which writes `destinations`).

The agents these hooks call ship in `assets/agents/` and are registered by
`src/agents.ts`. They write no file. The host applies the user's agent files
after plugins, so the plugin reserves each name first and completes last
only an agent without a prompt and a description. A user's or project's own
agent stays as written, a disabled one stays away, and a model set for ours
is kept. The host tells `reviewer` and `Reviewer` apart: an entry under
another spelling with neither a prompt nor a description is read as settings
for the real agent, not as an agent that replaces it. Reviewer denies every tool except reading, searching, web
lookups, skills and `kanban.list`/`kanban.get`. A global rule cannot widen that; a rule under
`agents.Reviewer.permissions` can, because it is the user's explicit choice.

These agents run as subagents of the chat that wrote the delivery comment (its
main chat, when a subagent wrote it), so they do not add chats to the session
list, and OpenCode gives that chat their reply. When that chat is gone or works
in another folder, the agent gets a chat of its own.

**Which model they use** is the owner's choice in the Subagents plugin
(`orchestration-plugin`), when it is installed: this chat's agent choice, its
Override all, then the project and server defaults, exactly as for the
`subagent` tool. The board asks before it starts a new agent
(`src/launch-policy.ts`), through an entry that plugin leaves in the server
process for the same folder. Neither plugin needs the other: without an entry the
host chooses the model. If the agent or all subagents are **off**, or a saved
choice cannot be read or used, the agent is not started, no hourly slot is spent,
and the reason is in History. For a review it is also in one comment on the card.
Plugins of a folder load side by side, so in the first ten seconds the board waits
for that entry before it concludes there is none. A `linked` chat keeps its own
model, and **Max running** limits only what a chat starts itself.

**Who does it** belongs to each hook that runs an agent, the default ones and any a
user adds (action field `runner`: `main` or `subagent`; absent means `main` for the
Docs and Memories hooks, by owner decision 2026-12-30, and `subagent` for an added one). Set
it on the hook's row, in its editor, with `hooks_create`/`hooks_update`, or with
`hooks_enable`, which also works on a default hook. A Reviewer refuses `main`: it
checks somebody else's work.

* **Default hooks:** the first of Docs and Memories set to `main` sends one notice
  with the work of every enabled default hook set to `main` and reserves them all;
  the other run is skipped with "Already handed over with this delivery".
* **Added hooks:** the prompt goes, as a notice naming the hook, to the main chat of
  the card's latest delivery, else its one linked chat on this machine, else the
  chat that saved the hook. `agent` may be empty with `main`.

A chat is used only when it exists in this folder and holds the `kanban.run-agent`
permission. When none can take the work the named agent runs as a subagent; without
one the run fails with "No main chat to give this to". An unconfirmed send is never
repeated. A `new` agent of an added hook runs as a subagent of that same chat.
* **Review gate** runs Reviewer only on entry into Review, using the current
  delivery comment and changed paths. An agent that moves a card to Review while
  it is already there is told so: the card has to leave Review first. Post its verdict on that delivery.
  The first line must be the verdict, with evidence below. The same verdict
  may be repeated (the shipped Reviewer ends with it); a different one is
  ambiguous and is not posted.
  Never reuse an old verdict after a new delivery or mark Done on dispatch.
  Before sending, the server records the verified Reviewer chat and the
  host-generated message ID it will use for the prompt. If that write
  fails, no prompt is sent and re-entering Review can try again. A lost
  response never triggers an automatic resend. On a fresh Review entry,
  a verified, still-empty Reviewer chat can resume with its original
  message ID after permission checks. Any message prevents resubmission.
  The project scanner checks up to four pending Reviewer chats per tick
  for completed replies, including when the idle event was missed. It
  applies the same identity, prompt and delivery checks as the idle handler.

Select **Test** on a saved hook or in its editor, choose a sample card
and press **Test**. The preview uses the saved revision, not draft edits.
It leaves the draft, board and history untouched. Run history shows the
event, card, start time, duration, outcome, reason and chat ID when present.
For verified Reviewer replies with usage on every assistant message, the
token count sums reported input and output. Missing counts are omitted.

Dry runs distinguish a trigger match (`status`) from whether actions can
run (`execution`). `blockedActions` includes missing grants, unapproved
webhook URLs and moves to protected columns. `runtimeChecks` identifies
permissions such as `kanban.run-agent` that cannot be asserted without
potentially prompting. An unchecked action is not an approval.
* **Memory** and **Docs** are retired (owner, 2026-12-31): `delivery_check`
  and the Reviewer check docs and memory before approval. On a board that still has them on, they
  consider Done transitions for every card type, skip state-only changes,
  deduplicate work already covered by children and respect the hourly limit.
  A board that still has the old defaults exactly as they were first saved
  (revision 1, all three on, no permission page) follows the new ones. Any other
  board keeps its hooks. One of the two that is off is no longer listed (owner,
  2026-12-31, card `mybg3t3z-10-muxt6u`), and **Add default hooks** does not bring it back.
* **Docs and memory maintenance** (`src/hooks-tidy.ts`) starts no agent. It opens one low-priority card,
  "Docs and memory maintenance", and tells the chat that delivered the work. The card
  needs `delivery_check` and Review like any other. It opens when an epic
  finishes with a delivery not tidied before, or when `MEMORY.md` is over 6,000
  bytes and more than a tenth larger than after the last maintenance. Only one is
  open at a time. On a board shared between machines, only the machine whose chat
  delivered the work opens it.

A switched-off hook is not queued and leaves no row in the history.

**One Reviewer for the cards of one epic or story** (owner, 2026-12-31, `src/hooks-gather.ts`).
A subtask that enters Review waits 30 seconds for others with the same parent; each
further one starts the 30 seconds again. The parent counts too when it moves along. Then one
Reviewer gets all of them, with one section per card in its reply, and each card gets
its own verdict (`src/hooks-verdict.ts`). It counts as one start for the hourly limit.
While that review runs, for at most 15 minutes, further cards of the same parent wait
for the next one. Only cards delivered by the same chat share a Reviewer, because it
runs as that chat's subagent. A card without a parent and without subtasks starts at
once. The waiting cards are saved (`hookGather:<project>`), so a restart loses none.
A card the reply leaves out, or gives no clear verdict, gets a comment that says so.

A chat a hook starts is named after its card, or after the epic or story when it has
several cards.

A review the hourly limit stops is not lost. The card gets one comment from
"Kanban hooks" under its delivery: the review is waiting, and about when it
starts. The scanner, which runs each minute, then starts it if the card is
still in Review and the Review gate is on. The wait is saved with the board
(`hookWaiting:<project>`), so it survives a restart. The same comment is
edited when the time moves, when the review starts, or when it will not start
and why. Moving the card again starts no second review: a delivery is reviewed
once, and a newer delivery replaces the waiting one. When a waiting card leaves
Review, the ones behind it move up and their comments show the earlier time. If
OpenCode did not confirm that a review started, the comment says to check the
Reviewer chat first, because a second try could mean two reviews. Docs and Memories runs
stopped by the limit stay skipped, with the reason in History.

## Controls

In a fresh Build request, call `kanban_hooks_list` first. Along with the
revision it makes the seven detailed hook tools available on the next step.
They remain direct tools while a hook call or result is in the current
window. If that history drops out, list again. This can cost an extra step
for a lookup by known ID; edits already need the current revision.
No Code Mode permission is required. Other agents, incomplete tool sets and
hosts without a context hook keep their catalog. Set Kanban's plugin option
`"discoverHooks": false` to show all hook tools up front.

The Kanban tools `hooks_list`, `hooks_get`, `hooks_create`, `hooks_update`,
`hooks_enable`, `hooks_delete`, `hooks_test` and `hooks_runs` use the same
server validation as the editor. Test means dry run. Check board and action
permissions independently; editing a hook grants no new rights.

`run-agent` requires a board grant and a fresh `kanban.run-agent` permission
check against the session that saved the rule. A `new` target creates a
subagent of the card's main chat, or a project chat when there is none. `linked` requires exactly one local link and verifies its ID,
project, directory and active agent. There is no fallback to a new chat.
Use `{{card.id}}`, `{{card.title}}` and `{{event}}` as references. Values
are sent separately as untrusted JSON, not interpolated into instructions.
When the queue is empty, the scanner drops expired job reservations and
superseded deliveries. It keeps the last hour of activity, unresolved
Reviewer prompts, and current delivery and child-batch identities so
reopening a card does not repeat work on unchanged evidence.

The 12-per-hour board budget includes starters. A persisted job/action
reservation prevents a second prompt after a lost response. An unconfirmed
dispatch fails the run and stops later actions; inspect the chat before
starting another run. A receipt confirms submission, not task completion.

Desktop 2.6 uses the Psychoscript panel. In **Hooks**, lay out board columns
as stages with trigger → conditions → actions on the watched transition.
Selecting a hook opens its editor with enable, test, save and delete controls.
History shows outcomes and reasons. Stack stages at narrow widths, label
icon controls on hover, and distinguish loading, empty and failed states.
Use the OpenCode visual design checklist in light and dark themes.
