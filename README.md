<!-- plugin-readme: v1 ui -->
<p align="center"><img src="assets/splice.png" width="224" height="224" alt="Splice, the house mascot: an ink-drawn cyborg with a cable braid and red accents"></p>
<h1 align="center">Kanban</h1>
<p align="center">A per-project kanban board in the OpenCode Desktop side panel.</p>
<p align="center"><a href="#installation">Installation</a> · <a href="setup.md">Setup guide</a> · <a href="#features">Features</a> · <a href="#documentation">Documentation</a></p>
<p align="center"><img src="assets/readme/hero.png" width="800" alt="A chat titled Plan the spring sale beside the Board panel for the made-up project acme-web on OpenCode Desktop 2.6.7: a header row with the project name, GitHub, Inbox 8, More and New card, a row with the Board, List and Timeline tabs, search, filter and view options; Todo, In Progress and the start of Review, with priority, type, due date and assignee on each card, and the Spring sale landing page story's Subtasks list showing 1/3 done"></p>

---

A kanban board for each project, in the OpenCode Desktop side panel. It is a port of the task board from
the Veyra (formerly Ingenium) dashboard, rewritten for the OpenCode plugin host. See
[docs/PORTING.md](docs/PORTING.md) for what was carried over and [docs/PARITY.md](docs/PARITY.md) for the
feature-by-feature record.

The screenshots and animation below are off-screen captures of the Kanban GUI on OpenCode Desktop 2.6.7 (the GitHub
Sync and Hooks images on 2.6.5, neither showing the board header) with
made-up cards in a made-up `acme-web` project and a synthetic server. The GitHub Sync image is an owner-state
preview with the server name masked and a scratch-only same-machine gate override, as its caption states.

## Features

### Project board

One board per project, in the side panel: columns with WIP counts, compact or rich
cards, swimlanes, and a **Subtasks** line with a progress bar on each parent card.
Drag cards between columns, or use the card menu or Alt+Arrow; every move offers Undo.
The controls take two rows at every width: the project, GitHub Sync, Inbox, **More** and **New card**; then the
views, search, filter and view options.

<p align="center"><img src="assets/readme/board.png" width="644" alt="The Board panel for acme-web, its header row showing the project name, GitHub, Inbox 8, More and New card, and its toolbar row the views, search, filter and view options: Todo with two cards, In Progress with the Spring sale landing page story and its three subtasks (one done) and the Cart total rounding bug, and the start of Review with Sale banner copy"></p>

### List and timeline views

**List** is a sortable table with click-to-edit title, assignee and priority.
**Timeline** draws start-to-due bars over a day grid, with a marker for today.

<p align="center"><img src="assets/readme/views.png" width="644" alt="The Timeline view: labeled bars for the made-up cards over a day grid from Dec 18 to Jan 1, a line for today (Dec 22), and No dates for the three subtasks"></p>

### GitHub Sync settings

**Settings > Kanban GitHub Sync** shares a project's board through an existing private
GitHub repository: the status, the project, the repository and branch, and **Test
connection** before **Connect**. Sign-in uses the server's approved GitHub credential
helper; a token is never typed here.

<p align="center"><img src="assets/readme/github-sync.png" width="800" alt="Settings > Kanban GitHub Sync for acme-web: Status Not connected, the OpenCode project picker set to acme-web with the server name masked, Board storage set to Dedicated board repository, an empty owner/repository field, Branch at Repository default, Test connection and the Connect heading"></p>

**Owner-state preview:** to show the owner controls in this README capture, a scratch copy of the window script
overrode the same-machine owner gate (`isLocal: () => true`) against a synthetic local server with made-up
settings; the server name is masked. A remote server or non-owner profile shows the read-only page instead.

### Board hooks

Open **Hooks** on the board to see what happens when a card moves.
Two checks are always on and cannot be switched off there. **Delivery check** stops an
agent's card before Review and Done until its tests, documentation and memory notes are
recorded. **Reviewer approval** stops it before Done until the Reviewer accepts the latest
delivery. Run history shows each time they let a card through or stopped it, and an open
card lists its documents and notes under **Docs and memory**.

Two removable hooks are on from the start. **Review gate** starts a Reviewer when a card
enters Review. **Docs and memory maintenance** opens one card when an epic is finished or
the memory index is too big; that card goes through Review like any other. Subtasks of one epic or story that enter Review
together share one Reviewer, and each card gets its own verdict. A verdict is a reply, not a move to Done. Reviewer runs as a subagent of the
chat that delivered the card and answers there.

**Default hooks in new chats**, the switch at the top of Hooks, decides this
for every board on this computer whose hooks you have not changed. It starts
on. A board where you turned off, removed or added a hook keeps its own rules.

Every hook that runs an agent has its own **Who does it** choice: **Main agent**
or **Subagent**. A hook you add starts as a subagent.
The main agent does the work in the chat that delivered the card, with no child
chat. Without one, the card's linked chat gets it, then the chat you saved the
hook from. If none can take it, the hook's own agent does it as a subagent.
Reviewer is always a subagent.

Reviewer, Memories and Docs come with the plugin. An agent of the same name that
you or a project already have is used instead. To give one a model or turn it
off, set `agents.Reviewer.model` or `agents.Docs.disabled` in `opencode.jsonc`.
A project entry that only sets permissions or a model adds to these agents; it
never replaces them, however the name is spelled.
Reviewer can read, search and look at the board; every other tool is denied
unless you allow it under `agents.Reviewer.permissions`.

Choose **Test** and a sample card to preview a saved rule without running it.
Run history shows what happened and why an action was skipped. Only the
project owner can grant permissions in **Board hook permissions**. Webhooks
need separate approval for sending and for the exact HTTPS address.
See [Board hooks](docs/HOOKS.md) for limits and recovery.

<p align="center"><img src="assets/readme/hooks.png" width="800" alt="The Hooks page: Delivery check and Reviewer approval are always on, and Review gate and Docs and memory maintenance are enabled"></p>

## See it in action

<p align="center"><img src="assets/readme/demo.gif" width="800" alt="Animation on OpenCode Desktop 2.6.7: the made-up acme-web board switching from the Board view to the List table and then the Timeline view"></p>

Switching the made-up acme-web board between its three views in an off-screen OpenCode Desktop 2.6.6 run with
synthetic data. The cards were created through the plugin's own server RPC.

## Installation

**Let your assistant handle setup.** Copy this prompt into a coding assistant
with repository and terminal access; it is not a shell command:

```text
Read setup.md (plugins/kanban/setup.md in the monorepo) and the checkout's AGENTS.md when it has one: use the steps for my operating system, dry-run first, preserve my settings and permissions, leave optional integrations off, then verify the install and show me the result.
```

**Prefer the terminal?** On Linux, follow [Linux setup (Arch and Ubuntu)](setup.md#linux-setup-arch-and-ubuntu).
For the existing checkout setup, add the plugin to the `plugins` array of your
OpenCode config (`opencode.json` or `opencode.jsonc`):

```jsonc
{
  "plugins": [
    { "package": "./plugins/kanban", "options": { "user": "me" } }
  ]
}
```

`options.user` (optional, default `"me"`) is your name on the board. It is the author of your comments, the
actor in the activity log, and the name that triggers a system notification when someone assigns or mentions it.

A new local plugin is loaded when the background service starts:

```powershell
& "$env:LOCALAPPDATA\Programs\ai.opencode.desktop\resources\opencode-cli.exe" service restart
```

On macOS, use `opencode service restart`. Settings → Extensions → Plugins then lists `opencode-kanban`.

## Usage

| Entry point | What it does |
|---|---|
| `+` menu before the panel tabs → **Board** | Opens the board tab in the side panel |
| **Board** at the top of the left sidebar, with New session, Home, Search and Automations | Shows the board, or hides it when it is showing |
| Task icon in the chat header | Opens the board; shows a count when cards are open, with a **Board** tooltip |
| Command palette **Open board**, `mod+shift+k` | Opens the board |
| Board header → **More** → **Find card**, or `mod+shift+j` | Quick find over the project's cards |
| Board header → **More** | Find card, Hooks and Board settings |
| Board toolbar → **View options** (the eye) | Group by assignee, priority, type or epic; compact cards; bulk edit |
| Board header → the project's name | With Swarm: opens another project's board, or pins one |
| `/card <title>` | Opens the new-card dialog with the title (or the composer text) filled in |
| `/card-open <id or title>`, **Open card…** | Opens one card's detail view |
| `/kanban_goal <goal>` | Sets a real OpenCode goal in the current chat (as `/goal` does), with the board's binding rules: todo › in progress › review › done, done only when every card on the board is genuinely complete, no stale cards or subtasks, and prompt follow-up on review verdicts. The Review gate hook starts the review, so the goal does not. With no goal text, the chat takes the goal from the conversation. Served by the server half, so it needs the server plugin loaded |
| Project menu → **Add card…** | Opens the new-card dialog |

`/kanban_goal <goal>` sets a real goal in the current chat, the same as OpenCode's own
`/goal`, with the board's binding rules added: todo › in progress › review › done, and no
stale cards or subtasks. It
continues until it is met. `/kanban_goal pause`, `resume` and `clear` work as they do for
`/goal`. OpenCode limits a goal to 4,000 characters, so a request that does not fit is
posted in full first and the goal points to it. If OpenCode then refuses the goal, that
message stays in the chat.

Keyboard on a focused card: Enter opens it, Alt+Arrow moves it, and Space selects it in bulk mode.

#### Agent tools

| Tool | What it does |
|---|---|
| `kanban.list` | Lists up to 30 columns and cards per page; filter by `assignee`, `column` (name or ID) or `parentID` (the subtasks of that card). Each card shows its `parentID`. |
| `kanban.get` | Shows a card by `cardID` with its `childCount` and up to 12 subtasks (`children`), comments, links and activity entries per page. |
| `kanban.create` | Adds a card with `title` and optional `description`, `assignee`, `priority`, `type`, `column` and `parentID` (puts it under another card). A Done parent moves back to In Progress (see below). |
| `kanban.update` | Changes a card's title, description, assignee, priority, type or `parentID`. Set `parentID` to `null` to remove the parent. A missing parent, the card itself or one of its own descendants is refused. An open card put under a Done one moves that card back to In Progress. |
| `kanban.comment` | Adds a `body`; `kind: "delivery"` marks a delivery comment. |
| `kanban.move` | Moves a card by `cardID` to a `column` (name or ID), optionally at a zero-based `index`. |

Move entries in `kanban.get` include the source and destination column IDs as `from` and `to`, plus `fromName` and
`toName` snapshots. The card's Activity history shows each as `Name (id)` and uses the snapshots so later column
renames do not rewrite the record; older entries without name snapshots still resolve their IDs against the current
columns. The names stay local: shared schema-2 activity contains only the IDs, preserving compatibility with older
installations. Sync also strips these optional name snapshots when it replays queued move activity, validates an
incoming shared document, or exports a shared document; the source and destination IDs remain. This recovers move
operations queued by the earlier implementation without changing the schema or requiring a board migration.
Normalization happens before safety screening on queued operations and library reads. The single-file writer uploads
the canonical bytes of the normalized, validated document, while other unsafe fields continue to be rejected.

These are direct tools. OpenCode displays namespaced tool IDs with underscores (for example, `kanban_list`).
Each call uses the calling session's project and checks its own permission. The title prefix before ` | ` (or the
full title if there is no separator) is a display name, not proof of identity. To move into Review or Done, add a
`kind: "delivery"` comment from that exact session with a file path or URL, for example `docs/ARCHITECTURE.md`.
The card also needs a passing [`delivery_check`](docs/DELIVERY-CHECK.md) that named it.
Comments from another session with the same title prefix, or older comments without a session ID, do not count.

**A Done card never gains open work.** Creating an open subtask under a Done card, putting an open card under one, or
moving a subtask out of Done moves every Done card above it back to In Progress in the same save. Switching off a
column's Done role in Board settings is the same thing for the cards already in that column: they stay in the column,
their completion date is cleared, and every finished card above them reopens. So it applies to the agent tools, the
panel, bulk edits and hooks alike; the agent's reply lists the cards under `reopened`. A finished subtask leaves its
parent in Done.

**Commit on Done.** When the calling session's project is inside a Git repository, moving a card or subtask to a done
column returns a `commit` field. It tells the agent to commit that card's finished work now: stage only the paths the
work changed (never `git add -A`), put the card ID in the message, push only where approved, and report the hash on the
card. The plugin looks for a `.git` folder or worktree file in the project directory and its parents. It starts no
`git` process. Outside a repository, the result is unchanged. The `/kanban_goal` and "Start with goal" rules carry
the same instruction.

#### Reading a full comment with `kanban_get`

The card listing previews up to 12 comments per page and cuts long bodies at about 1,000 characters.
Call `kanban_get` with `cardID` and the `commentID` from the truncation notice. When the displayed ID is
shortened, use the fixed-length `commentHandle` shown in the listing instead. Pass only one of these
two identifiers. The result contains just that comment. For a body larger than roughly 48 KiB, repeat
the call with the same identifier and the returned `nextCommentOffset` as `commentOffset`, then join the
body text in order. A `null` offset means there is no more text.

#### Upgrading from the window-stored board

Desktop 2.5's window client could upload a populated old per-window board on first open (merging only legacy
card IDs the server did not already have). That one-time import of the 2.5 per-window store is not carried into
the Desktop 2.6 GUI: 2.6 starts fresh plugin stores safely and the server board remains authoritative. The
server-side `upload`/`importLegacy` RPCs and merge rules remain for older clients and tooling; they never
overwrite or delete existing cards, mark `legacyImported` once, and check that the calling session belongs to
the destination project. Panel and agent changes reach open panels through server events.
See [storage and migration](docs/ARCHITECTURE.md#storage).

### When a project's ID changes

OpenCode gives every project an ID, and a board is saved under it. The ID can change while the folder stays the same:
when you add a Git remote, when the repository is renamed, and when OpenCode itself changes how it makes the ID
(OpenCode 2.7.0 did, for addresses with capital letters). Kanban then brings the board along when the folder opens:

- An empty new board takes over the old one, with its hooks.
- If the new board already has cards, the old cards are added once. Nothing already there is changed.
- The old copy stays saved and is not changed.
- A board connected to GitHub Sync is left alone. If the old board was connected, connect the new one again in Kanban
  settings.

See [how it finds the earlier board](docs/ARCHITECTURE.md#storage).

### Export and import a board

**Board settings → Export and import** moves a board between projects or machines:

- **Export board** saves everything the board holds to a `.json` file: columns, cards, subtasks, comments, links,
  custom fields and activity.
- **Import board** reads such a file and asks how to use it:
  - **Add to this board** adds what is missing and keeps everything already here.
  - **Replace this board** makes it an exact copy of the file.

Before anything is written, a confirmation says what will be added, what is already here, and what a replace would
remove. The import is one edit with **Undo**, and it is refused if the board changed meanwhile. A file that is not a
board export, or that is larger than 20 MB, is refused with the reason.

The file format is `{ "format": "veyra-kanban-board", "version": 1, "exportedAt", "source": { "label" }, "board" }`.
A newer format is refused with a request to update the plugin.

**Moving a project to another machine** (the Swarm plugin's project move) uses the same file through two server
methods, `boardExport` and `boardImport`. They act on the board of the folder the call names. Kanban works without
Swarm, and these methods do nothing until something calls them:

- The move's chat ID map rewrites each card's linked chats and each comment's author.
- A comment keeps its author only if that chat exists on the new machine.
- A board that already has cards is never replaced without a choice.

### Everything the board does

- **One board per project.** The OpenCode server resolves the current session's project, so sessions and
  worktrees of that project share a board on that server. The Desktop panel and agent tools use the same
  server-side plugin storage. No other service or plugin is needed.
- **Live updates with a bounded catch-up.** An open Board follows the server's board-change events, and a
  visible panel also re-reads quietly every 15 seconds, with at most one catch-up read in flight (the event
  fast path may overlap it). On return to visibility, focus or page resume, the mounted panel asks for
  the current board immediately rather than waiting for a suspended timer. Hiding the window cancels a
  pending catch-up read. A read that stalls for a minute is cancelled so the next check can proceed.
  Neither cancellation affects an edit or the event subscription. The read is skipped while the window is
  hidden, stops when the panel closes or changes board, uses only the destination and project it already
  resolved, and never replaces a newer board or a working one with an error. A successful catch-up clears a
  transient read error. The chat header count stays event-only.
- **Board, List and Timeline views.**
  - **Board:** columns with WIP counts, compact or rich cards, and swimlanes by assignee, priority, type or
    epic.
  - **Subtasks:** a parent card shows a minimized **Subtasks** line with a progress bar. Open it for one compact row per
    unfinished subtask, with its status and assignee; finished ones fold behind an "N done" row. Rows leave out the topic the parent's title starts with. On
    narrow cards a coloured dot stands for the status (its name is in the hover text), and "under X" names a parent
    that is not in the same list. The
    opened card lists them too, with a status you can change there. **Filter › Show subtasks** turns the board lists off
    and on, and the choice is remembered. Grouping by epic draws subtasks as cards instead. WIP counts cover the cards
    shown; filters do not change them. Bulk edit unselects cards that a search, filter or grouping hides.
  - **List:** a sortable table with click-to-edit title, assignee and priority.
  - **Timeline:** start-to-due bars over a day grid, grouped epic → story.
- **Moving cards.**
  - **Drag and drop** across columns and within a column; the order is saved.
  - **Keyboard:** the card menu ("Move to", "Move up", "Move down"), or Alt+Arrow on a focused card.
  - **Undo:** every move shows an Undo toast.
- **Copy a card's ID or goal.** The card menu on the Board and the "…" menu on an open card both have
  **Copy card ID** and **Copy goal**. They copy straight to the clipboard with no dialog and show "Card ID copied"
  or "Goal copied". **Copy goal** copies the card's own goal: the same text that Start session's "Start with goal"
  sends when the prompt box is empty. If the clipboard is unavailable or refuses the text, an error toast appears.
- **Cards.** Each card has a title, Markdown description, column, priority, type (epic, story, task, subtask), a
  parent, an assignee, start and due dates, and time tracking with a progress donut. Custom fields come in ten
  types, including a `"<field> + N days"` formula. A card also has threaded comments with 👍 / 👀 reactions,
  links (blocks / blocked by / relates to) and an activity log.
- **Start a session from a card.** This opens a new chat in the project with the card's title and description as
  the prompt; you can edit the prompt before it is sent. Choose the agent and model, or leave the defaults. The model
  list has a search and the chat picker's provider and name order; it does not show favorites, recents or hidden-model
  choices. **Start with goal** sets the card as the chat's goal, using the `/kanban_goal` rules for that card and its
  subtasks. It is off by default. On another machine the goal is the prompt itself. If a goal cannot be started, the
  switch turns off and the dialog says why. The chat is linked to the card, which lists it
  with an "Open chat" action. Both goal modes tell the agent to act on a failed check rather than just report it.
  They also tell the agent to:
  - keep the board current, subtasks included. On start, on resume and before ending a turn, it pages through every
    card and subtask in scope, at all levels, reads the comments on each one in review, and fixes anything stale;
  - post the delivery comment before moving a card to review, and act once, at once, on the independent verdict for
    the current delivery (the newest review after its latest delivery comment; older verdicts are history), so a
    reviewed card or subtask never sits in review;
  - leave starting the review to the board's Review gate hook, and continue other work meanwhile. With that hook off,
    the agent finishes the card without a verdict.
  For example, if no release contains a fix, the agent should trace the failure and, where authorized, build and test
  a local fix. An owner stop takes effect immediately. Otherwise, if nothing in scope can proceed, the agent must
  leave the goal open and record what failed, which alternatives it tried, and exactly what would unblock it.
  These instructions apply when a goal is sent; they do not rewrite goals in existing chats.
- **Bulk edit, search, filters and quick find.**
  - **Bulk edit:** **View options → Bulk edit** moves several cards, or sets their priority or assignee, in one
    step; **Done** ends it.
  - **Search and filters:** search the cards and filter by priority, type and assignee. In a narrow panel the
    search icon opens the field in place of the views; closing it clears the search.
  - **Quick find:** `mod+shift+j`.
- **@mentions and notifications.** Descriptions and comments complete agent names after `@`. Assignments and
  mentions appear in the board's Inbox, and a system notification is sent when the configured user is named.
- **Board settings.** Add, rename, reorder and delete columns (a deleted column's cards move to a column you
  pick), set WIP limits, mark which columns count as done, and manage the custom fields.
- **Panel-width layout.** The header and the toolbar are one row each, and every control stays available at every
  width of the side panel. Below 400 points the machine's name moves to the hover text, and below 340 New card
  becomes an icon and the search, filter and view icons move under the tabs. Below 740 points the search field folds into an icon. Below 560 points the board's status
  columns stack full width instead of hiding the later statuses behind a horizontal pan, and a column with
  nothing to show takes one line. A wider panel keeps the horizontal kanban grid, bounded to the panel width so a long card wraps instead of inflating the board. Long
  card titles, column labels and metadata wrap instead of being clipped.

### GitHub Sync in detail

Use the Board's compact GitHub status icon or search **GitHub Sync** in Desktop Settings. The icon is text-free: a muted GitHub mark when connected, paused or off; a spinner only while a request is really in flight; and a warning mark with a positive conflict count when someone is needed. Its tooltip and accessible name describe the state. Clicking it opens Settings → Kanban → GitHub Sync for the Board's project. Choose the exact OpenCode project and server there; the Board shortcut supplies its project directly. Only the Desktop owner can change settings for its built-in server. On another server, the page shows status without offering owner controls. **More → Board settings** still edits columns and custom fields, and Sync now, pending counts, last-check times and cadence stay in Settings.

**The project picker comes from open session tabs.** The picker is built from `ctx.sessions.list()`, so it offers only the projects of sessions that are currently open as tabs. A project that has no open session tab cannot be chosen there: open one of its sessions as a tab first, or use the Board shortcut, which supplies its own project. Sessions the host reports as pending are skipped.

**A server name is not the RPC identity.** A machine's built-in server displays the computer's name, while the id used by RPC calls is `sidecar`. A picker label or display name is never the identity used by RPC: the Settings writer and every RPC scope use the id, and the Desktop owner check rejects any other id. When you read a probe or refer to a server in settings, use the id, not the display name.

Enter an existing **private** GitHub repository dedicated to board data. Use **Test connection** to see the signed-in account, branch, and whether GitHub reports write access. It does not write to either board. **Seed** publishes the local board's shared fields to a branch without a board document; **Join** downloads an existing shared board. Both show the target and counts, save a local backup and ask for confirmation. Both act on the project selected above, so keep one of that project's session tabs open while you choose it, seed or join. Sign in through the server's GitHub credential helper, not through Kanban. Do not make a populated repository public: task text stays in GitHub's commit history.

If the repository has one valid registered board, Settings suggests **Join**.
With several boards, choose one explicitly. In either case, check the
repository, branch, board name, registered file and board ID in **Target**
and in the final confirmation. For example, Beta might use `boards/beta.json`
in a dedicated repository or `.kanban/boards/beta.json` on `kanban/data`.
Previewing never connects a project. If the suggested destination changes
before you confirm, review the new target first. After connection the
project's own worker runs automatically; no external timer or script is needed.

The **Status** section tells you what to do next:

| What you see | What to do |
| --- | --- |
| Choose a project | Open a project session, then search by project name. Use the server and folder under each result to tell similar names apart. |
| Checking access | Wait while Desktop checks whether you can change sync settings. |
| Could not check access | Read the error and choose **Check again**, or select another project. |
| Read-only | Use **Access details** to see why settings are locked. You can still review conflicts when there are any. |
| Not connected | Enter the repository, then choose **Test connection**. The Branch field can stay blank to use the repository default. |
| Shared project needed | Select the shared project to join, or test again. |
| Local data needs review | Review the data Kanban set aside, then test again. |
| Write access not verified | Check GitHub permissions, then test again. Kanban will not seed without confirmed write access. |
| Ready to connect | Review the target and counts, then choose **Seed**, **Join**, or **Reconnect**. |
| Setup saved | Test the saved connection to finish setup, or choose **Remove setup entry** from the Board connection menu. |
| Connected | Choose **Sync now** to request a check, or **Pause** to stop automatic sync. A retry deadline tells you when the next check is allowed. |
| Automatic sync paused | Choose **Resume** before requesting another sync. |

If conflicts need attention, open **Review conflicts** in Status. Before any setup
has been saved, Automatic sync and Status and recovery show only an availability hint.

New connections default to a 1-minute idle cadence. The presets 15 seconds, 30 seconds, 1 minute, 2 minutes and 5 minutes are minimum idle spacing; GitHub's `x-poll-interval` or error backoff can make the next check later, never earlier. **Pause** and **Disconnect** keep the local copy, pending changes and backups; an update already submitted may still land. Reconnect to the same target to resume its queue. A different target is refused while the prior connection's history is retained; there is no in-app move-to-another-repository flow.

**One registered board belongs to one project.** Ownership is the board ID, numeric repository ID and branch together. The configured path does not make a second owner: once a board is registered in `boards/index.json`, that index resolves its file by board ID. Kanban refuses to save a new project binding on a board another project already owns, and refuses a new Seed or Join while such an entry exists, even if it is paused. The preflight only reads owner settings: it never rewrites, pauses or removes an existing entry, and it does not change an already attached connection. If two entries already share a board, remove one project's setup entry before binding again.

**Repository-local boards (opt-in).** An approved checkout can keep an ignored `.kanban/` copy of its saved board. Sharing is a separate choice for a verified private repository on `kanban/data`. See [setup and limits](setup.md#repository-local-board-snapshots-in-development). Existing boards are not moved.

For a **new connection**, open the project at its Git root. **Review checkout** checks that Git ignores `.kanban/` and that the private GitHub repository has a separate, non-default `kanban/data` branch. If needed, **Prepare storage** asks before adding a local Git exclusion or creating the branch with only an empty board index. Neither happens automatically. Never switch the code checkout to the data branch.

In **GitHub Sync → Board storage**, choose **Repository-local .kanban/**. Enter `owner/repository` and choose **Review checkout**. Verify the local folder, private repository and branch, including who can read board descriptions and comments. **Approve checkout** saves this computer's permission and enables the ignored local copy. It does not publish or replace the board. Review the automatic preview, then confirm **Join** or **Seed** separately. Each teammate approves their own checkout.

For a fresh project with an approved checkout and repository, GitHub Sync shows **Approved for this checkout** and the fixed `kanban/data` branch. Choose **Test connection** without retyping the repository. Check its name, destination and board ID before confirming. Only the first computer should create the new board; the other joins that exact board. An approval alone does not seed or join. While the approved project is loaded, the worker exchanges changes automatically; unloading its last location stops that worker. Pending edits and conflicts stay in server storage. Reopen the same checkout to resume; do not edit the snapshot or create another board to resolve a conflict.

This is not a migration procedure. Leave existing connections and retained history in place. A new scoped connection is marked `repoLocal: true` by the preview and saved settings. An older connection on a default branch named `kanban/data` keeps its ordinary layout. Do not edit the marker by hand. If Git stops ignoring the snapshot or tracks it, subsequent writes are refused. Switching an existing board would require a separately reviewed transfer preserving its ID, history and pending work. No live cross-platform deployment of this opt-in mode is claimed here.

**Moving an existing board is a different operation.** A private repository
dedicated to board data can keep its `main` branch and move its registered
files under `.kanban/`. This requires a coordinated move and explicit
approval on each computer. Do not change the saved connection to `repoLocal`
or create a second board. A computer that already has the connection resumes
it without re-running setup; a brand-new client joins the moved board through
the paired owner approvals, never by seeding. See
[Moving an existing board](setup.md#moving-an-existing-board) and
[Joining a moved board from a new client](setup.md#joining-a-moved-board-from-a-new-client).

**Independent teammates.** Each installation needs its own GitHub sign-in
and access to the private repository. Connect to the same board, not to
another person's OpenCode server. Swarm and a shared network are not needed.
Keep the original connection on the computer that first created the board;
do not seed a second copy.

**No relay or webhook.** At the 15-second setting each client asks GitHub's
GraphQL API for the current Git commit, private repository identity and
branch in one request. That is up to about 240 idle queries an hour per
board, plus work to fetch and publish changes. Longer settings use
conditional REST reads (`If-None-Match`). Both respect server delays and
rate limits. An unchanged commit avoids a download but does not discard
pending edits. This is polling, not instantaneous push: publishing, the
next check, downloading and rendering all add time. A minimized window
can catch up when restored.

**Verified.** A real private-GitHub round trip has been verified on `jtmb/kanban-board-sync`: seed, both-way sync, conflict recovery, and a restart that published an unconfirmed edit exactly once. The automated suite and its counts are in [docs/TESTING.md](docs/TESTING.md).

#### Complete board by default

The board draws every synced card by default: subtask folds start open (open
and finished parts) and column counts include subtasks, so both machines show
the same complete board — for example 283 Done cards, not 153 top-level ones —
with no manual unfolding. The card detail view keeps its finished fold closed.
Turning **Show subtasks** off in the Filter menu restores the classic ticket
view (top-level cards, subtasks hidden).

An open card follows saved changes from the other computer while you
are not editing. If the card changes while you have unsaved edits, the
panel keeps your text and disables Save to avoid overwriting the newer
card. Copy your edits, then choose **Discard my edits** and confirm to
show the latest version. Text you type while your own save is in progress
stays available for the next save.

#### Automatic sync without an open board tab

A board's location can unload when its tab closes, which stops that location's
sync worker. The plugin keeps a persistent default-location owner for every
saved project, prefers its fresh store across reloads, and caps one check so a
closed tab's request cannot wedge the loop. The stored cadence is a minimum:
GitHub's `X-Poll-Interval` or a backoff can make the next check later. For a
tick independent of the app, run an OS timer that calls the `syncNow` RPC; the
machine record documents the systemd user timer (Linux) and the Scheduled Task
(Windows).

#### Joining from another computer

One person publishes the board. Everyone else joins that copy. There is no relay server: each computer signs in
to GitHub itself and talks to GitHub directly.

1. **Install the same build.** Get the same plugin build through the channel the owner used. Every computer needs a
   build that understands the same shared file.
2. **Use your own GitHub account.** Sign in as yourself, then accept the repository access the owner grants. Never
   use the owner's sign-in and never share a token.
3. **Open the project and the Board.** The Kanban server half must be loaded on the server that owns the project.
   Open one of the project's sessions as a tab: the GitHub Sync picker lists only the projects of sessions that are
   open as tabs.
4. **Open Settings → Kanban → GitHub Sync.** Choose that project — it appears in the picker only while its session
   tab is open — then run **Test connection**. It names the account and branch and says whether GitHub reports
   write access. It writes nothing.
5. **Make a backup, then choose Join.** Join reads the shared board and keeps a local backup first. Do not choose
   **Seed**, and never upload your old board.
6. **Check the result.** The card, comment and column counts should match the owner's. The Board status icon
   should be the muted GitHub mark; hover it, or read its accessible name, for **Connected**. A warning mark
   means attention is needed, and a spinner means a check is running. If Settings says **Paused**, choose Resume.
7. **Keep working.** Each computer's conditional check sends its own changes and picks up the others'. A peer's
   change appears at the next check, not instantly.

**Shared:** cards and their fields, columns and their order, comments, card links and activity.
**Stays on that computer:** preferences, Inbox read markers, linked sessions and chats, the server's identity
file, settings, backups and logs.

**Safety.** The repository must stay private: task and comment text live in its commit history, so making it public
exposes all of it. Deleting a card does not erase its commit history. Do not copy `identity-*.json` between active
servers: each server needs its own copy ID, or the two copies cannot tell their edits apart. Keep each server's
Kanban data folder separate; when you copy only the board store, sync uses the destination server's identity and
keeps the edits waiting to be sent. The shared document uses schema 2; an older document stops sync instead of
treating old sequence counters as proof that edits arrived.

**Restore a local backup.** Setup names the file it wrote, under `backups/` in the Kanban data folder (see
[server sync lifecycle](docs/ARCHITECTURE.md#server-sync-lifecycle)). That file is your exact earlier board. Kanban
never replaces a board that already has cards, so import the backup into an empty project, or reconnect to the same
shared board. A restore never rewrites GitHub.

**Disconnect.** Settings → Kanban → GitHub Sync → Board connection menu → **Disconnect**. Sync stops, the board, pending changes and backups
stay on that computer, and GitHub history is untouched. Reconnect to the same repository to resume.

### Delivery Assurance

Every step from request to approved work, in [one map](docs/DELIVERY-ASSURANCE.md): who does
it, what runs, what stops a card and where you see it. It includes the Plan and Build
instructions, the `delivery-assurance` skill and
[`delivery_check`](docs/DELIVERY-CHECK.md).
Checkout-wide staged and unstaged paths are report-only.
Paths from an explicitly requested range qualify for
docs coverage, memory-root selection, and check-log freshness.
People moving cards in the window are not stopped.

## Configuration

`options.user` (optional, default `"me"`) is your name on the board; see
[Installation](#installation). Columns, WIP limits, done columns and custom fields
are set under **Board settings**; GitHub Sync is set under **Settings > Kanban:
GitHub Sync**.

### Swarm integration (optional)

With Swarm active, **Project** switches between boards grouped by server, and
**All boards** shows the projects and the latest counts saved by this manager.
**Start session** can target a project on another connected node: choose the
machine under **Run on** and one of its projects under **Project on node**. The
agents and models listed are that project's own. **Start with goal** works
there too: the goal is the prompt itself, because that agent cannot read this board.
It needs a Kanban on that machine that is new enough; the dialog says so if it is not.
The card links to that chat and shows its live status. To open another project's board,
that project needs an existing session and its server needs the Kanban plugin.
Without Swarm, the normal per-project board works without these controls.

#### Remembering another project's board

Switching with **Project** is temporary. To keep the board you are looking at, choose
**Pin this board for &lt;project&gt;** in the same menu; it remembers the board only for the
project the Board was opened from. The next Board in that project starts on the pinned board,
and the header names the board and marks it **pinned**. Every other project still opens its
own board.

- **Back to this chat's project** returns to the chat's own board for now; the pin stays for the next open.
- **Stop pinning &lt;project&gt;** forgets it and returns to this chat's project, the same as an unpin from another window.
- If the pinned project, its server, or a session in it is unavailable, the Board says so and offers
  **Try again**, **Back to this chat's project** and **Stop pinning**. It never substitutes another board.
- `/card`, `/card-open`, Find card and the other board commands always act on the chat's own project,
  even while another project's board is shown.

## Requirements

- OpenCode Desktop 2.6.4 or later (Psychoscript GUI; `./gui-experimental` exports `gui/plugin.toml`, verified on
  2.6.4 and 2.6.5; 2.6.3 is not checked because the 1.21 manifest uses 1.22-only `keys`/`onKey` props). Desktop
  2.5 is no longer supported: the legacy SolidJS bundle was retired.
- The server half of this plugin must be loaded on the OpenCode server that owns the session. If it is
  unavailable, the panel reports that instead of writing a separate local board.

## Documentation

- [Setup guide](setup.md) — prerequisites, dry run, applied changes, rollback and verification.
- [Delivery Assurance](docs/DELIVERY-ASSURANCE.md) — the path of a card from request to Done.
- [Architecture](docs/ARCHITECTURE.md) — server storage, sync lifecycle and project resolution.
- [Parity](docs/PARITY.md) — the feature-by-feature record against the Veyra board.
- [Porting](docs/PORTING.md) — what was carried over and what was deliberately not.
- [Testing](docs/TESTING.md) — unit, GUI and isolated-host checks.

### Build

Bun is not assumed to be installed; `npx --yes bun` runs it without a global install.

```powershell
npx --yes bun install
npx --yes bun run build      # stamps src/build-id.ts and compiles gui/lib/core.js (both committed)
npx --yes bun run verify     # build + core freshness + Bun tests + typecheck + design check + planning tests
npx --yes bun test
npx --yes bun run typecheck
```

Desktop 2.6 runs the window script in `gui/` as it is (plain `.js`, no GUI bundle build): the package's
`./gui-experimental` export is `gui/plugin.toml`. Its board rules are `gui/lib/core.js`, compiled from `src/` by
`npx --yes bun run build`; `npx --yes bun run verify` fails when that file or the build-id stamp is stale, so rebuild and commit
both after changing a board module. The legacy Vite/SolidJS `dist/gui-experimental.cjs` build and its happy-dom test
harness are removed. Before shipping, check `git diff --exit-code HEAD -- gui/lib/core.js src/build-id.ts`.

## Limits

- **The sidebar entry is where the app puts the sidebar's action area.** On Desktop 2.6 the Board row is contributed
  to the app's `sidebar.header` slot, the action area at the top of the sidebar (seen on 2.6.4). A layout that draws
  no such area shows no Board row; the other entry points (the session-header Board button, the location-menu
  `Add card…` item, commands and shortcuts) still work. The legacy desktop-markup sidebar placement was retired
  with the 2.5 bundle.
- **Draft fallback cannot link.** If the chosen project on another machine has no Kanban plugin, "Start session"
  opens a draft chat there with the prompt filled in. That draft cannot be linked to the card.
- **WIP limits are advisory.** As in Ingenium, they warn but never block a move.
- **Alt+Arrow and host shortcuts.** The app also binds Alt+Arrow. If it takes the key first, use the card menu's
  "Move to", "Move up" and "Move down".
- **A non-owner, remote-server or isolated profile is read-only with a named reason.** On Desktop 2.6 the settings
  page asks the project's server through `settingsAccess`; only a server on this computer that confirms the chat
  belongs to the project is the owner (the window's same-machine gate refuses remote servers as `not-same-machine`
  without asking them). Otherwise the page shows a reason code and the failing check (`session-refused`,
  `session-mismatch`, `project-mismatch`, `not-same-machine`, `host-unavailable`, ...), states that the board, sync
  status and conflict review still work, hides owner controls and offers **Check again**. Access records never contain
  headers, passwords or tokens, and a request's directory is ignored: the server takes it from the confirmed session
  record. See [server sync lifecycle](docs/ARCHITECTURE.md#server-sync-lifecycle).
- **Very large boards.** On Desktop 2.6 the board panel runs inside a 64 MB memory limit. Every chat of a project
  shares one copy of its board, also when the board is opened from another chat's Project menu, pin or All boards,
  so opening it from many chats costs no more than one. A closed chat lets go of the boards it showed, and a window
  keeps at most eight boards. The panel now loads comment counts, then fetches comments and recent activity
  when you open a card. Unchanged refreshes skip the document. Very large individual discussions, imports,
  exports and boards on older servers can still reach the limit. Undo applies only to the newest edit and
  expires if the server restarts or evicts its saved copy. See
  [the memory budget](docs/ARCHITECTURE.md) and `tests/board-memory.mjs`.
- **Not ported.** Ingenium's capture-from-mail/chat/docs, tenancy, task reservations and the Veyra jobs API have no
  OpenCode equivalent (see [docs/PARITY.md](docs/PARITY.md)).

### You stay in control

Cards are ordinary project data on your own server; nothing is sent to another
service. Moving a card always offers Undo, and a non-owner or isolated Desktop
profile is read-only with the reason named. Swarm controls appear only when
Swarm is installed, and the board keeps working without it.

## Credits and licence

A port of the task board from the Veyra (formerly Ingenium) dashboard; see
[docs/PORTING.md](docs/PORTING.md). License: MIT.

Logo: `assets/splice.png` from [jtmb/computer-use](https://github.com/jtmb/computer-use)
(MIT); 448×448, 2× the 224×224 display size, downscaled from the 1024×1024 original.
