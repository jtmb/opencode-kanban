<p align="center">
  <img src="assets/splice.png" width="224" height="224" alt="Splice, the house mascot: an ink-drawn cyborg with a cable braid and red accents">
</p>

<h1 align="center">opencode-kanban</h1>

<p align="center">A per-project kanban board in the OpenCode Desktop side panel.</p>

<p align="center">
  <a href="#installation">Installation</a> ·
  <a href="setup.md">Setup guide</a> ·
  <a href="#documentation">Documentation</a>
</p>

---

A kanban board for each project, in the OpenCode Desktop side panel. It is a port of the task board from
the Veyra (formerly Ingenium) dashboard, rewritten for the OpenCode plugin host. See
[docs/PORTING.md](docs/PORTING.md) for what was carried over and [docs/PARITY.md](docs/PARITY.md) for the
feature-by-feature record.

## Features

- **One board per project.** The OpenCode server resolves the current session's project, so sessions and
  worktrees of that project share a board on that server. The Desktop panel and agent tools use the same
  server-side plugin storage. No other service or plugin is needed.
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
- **Cards.** Each card has a title, Markdown description, column, priority, type (epic, story, task, subtask), a
  parent, an assignee, start and due dates, and time tracking with a progress donut. Custom fields come in ten
  types, including a `"<field> + N days"` formula. A card also has threaded comments with 👍 / 👀 reactions,
  links (blocks / blocked by / relates to) and an activity log.
- **Start a session from a card.** This opens a new chat in the project with the card's title and description as
  the prompt; you can edit the prompt before it is sent. Choose the agent and model, or leave the defaults. The model
  list has a search and the chat picker's provider and name order; it does not show favorites, recents or hidden-model
  choices. **Start with goal** sets the card as the chat's goal, using the `/kanban_goal` rules for that card and its
  subtasks; it is off by default and works on the board's own machine. The chat is linked to the card, which lists it
  with an "Open chat" action. Both goal modes tell the agent to act on a failed check rather than just report it.
  They also tell the agent to:
  - keep the board current, subtasks included. On start, on resume and before ending a turn, it pages through every
    card and subtask in scope, at all levels, reads the comments on each one in review, and fixes anything stale;
  - post the delivery comment before moving a card to review, and act once, at once, on the independent verdict for
    the current delivery (the newest review after its latest delivery comment; older verdicts are history), so a
    reviewed card or subtask never sits in review;
  - follow its role. An orchestrator, which may not edit or run commands, delegates work and checks, dispatches the
    next step as each result arrives, and marks an item unresolved if no subagent can run it, without pausing to ask.
    A single agent does the work itself, and may delegate. If no `@Reviewer` can run, it posts a labelled self-review
    and leaves the card in review. A self-review never counts as approval unless the owner explicitly allows it.
  For example, if no release contains a fix, the agent should trace the failure and, where authorized, build and test
  a local fix. An owner stop takes effect immediately. Otherwise, if nothing in scope can proceed, the agent must
  leave the goal open and record what failed, which alternatives it tried, and exactly what would unblock it.
  These instructions apply when a goal is sent; they do not rewrite goals in existing chats.
- **Bulk edit, search, filters and quick find.**
  - **Bulk edit:** move several cards, or set their priority or assignee, in one step.
  - **Search and filters:** search the cards and filter by priority, type and assignee.
  - **Quick find:** `mod+shift+j`.
- **@mentions and notifications.** Descriptions and comments complete agent names after `@`. Assignments and
  mentions appear in the board's Inbox, and a system notification is sent when the configured user is named.
- **Board settings.** Add, rename, reorder and delete columns (a deleted column's cards move to a column you
  pick), set WIP limits, mark which columns count as done, and manage the custom fields.
- **Panel-width layout.** The header, view tabs and search/filter toolbar respond to the side panel's own
  measured width. A narrow panel (~400px) stacks the header actions and tab toolbar so Project, Inbox, every
  view tab and every toolbar control stay reachable; the board's status columns also stack full width instead
  of hiding the later statuses behind a horizontal pan. A wide panel (~790px) keeps the one-row header and the
  horizontal kanban grid, bounded to the panel width so a long card wraps instead of inflating the board. Long
  card titles, column labels and metadata wrap instead of being clipped.

## Requirements

- OpenCode Desktop with the 2.3.2 GUI plugin API.
- The server half of this plugin must be loaded on the OpenCode server that owns the session. If it is
  unavailable, the panel reports that instead of writing a separate local board.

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
| **Board** in the left sidebar, under Automations | Shows the board, or hides it when it is showing |
| Task icon in the chat header | Opens the board; shows a count when cards are open, with a **Board** tooltip |
| Command palette **Open board**, `mod+shift+k` | Opens the board |
| Command palette **Find card**, `mod+shift+j` | Quick find over the project's cards |
| `/card <title>` | Opens the new-card dialog with the title (or the composer text) filled in |
| `/card-open <id or title>`, **Open card…** | Opens one card's detail view |
| `/kanban_goal <goal>` | Sends the goal to the current chat under the board's binding rules: todo › in progress › review › done, a `@Reviewer` check on every card entering review, done only when every card on the board is genuinely complete, no stale cards or subtasks, prompt follow-up on review verdicts, and rules for both orchestrator and single-agent layouts (a self-review is never approval unless the owner allows it). With no goal text, the chat takes the goal from the conversation. Served by the server half, so it needs the server plugin loaded |
| Project menu → **Add card…** | Opens the new-card dialog |

Keyboard on a focused card: Enter opens it, Alt+Arrow moves it, and Space selects it in bulk mode.

### Agent tools

| Tool | What it does |
|---|---|
| `kanban.list` | Lists up to 30 columns and cards per page; filter by `assignee`, `column` (name or ID) or `parentID` (the subtasks of that card). Each card shows its `parentID`. |
| `kanban.get` | Shows a card by `cardID` with its `childCount` and up to 12 subtasks (`children`), comments, links and activity entries per page. |
| `kanban.create` | Adds a card with `title` and optional `description`, `assignee`, `priority`, `type`, `column` and `parentID` (puts it under another card). |
| `kanban.update` | Changes a card's title, description, assignee, priority, type or `parentID`. Set `parentID` to `null` to remove the parent. A missing parent, the card itself or one of its own descendants is refused. |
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
Comments from another session with the same title prefix, or older comments without a session ID, do not count.

### Reading a full comment with `kanban_get`

The card listing previews up to 12 comments per page and cuts long bodies at about 1,000 characters.
Call `kanban_get` with `cardID` and the `commentID` from the truncation notice. When the displayed ID is
shortened, use the fixed-length `commentHandle` shown in the listing instead. Pass only one of these
two identifiers. The result contains just that comment. For a body larger than roughly 48 KiB, repeat
the call with the same identifier and the returned `nextCommentOffset` as `commentOffset`, then join the
body text in order. A `null` offset means there is no more text.

### Upgrading from the window-stored board

On first open, the panel uploads a populated old board if the server has no board yet. If an agent already
created the server board, the panel adds only legacy cards whose IDs are not already present. It never
overwrites or deletes existing cards. Both paths mark the migration complete on the server and leave the old
window copy untouched. The server checks that the panel's selected session belongs to the destination project.
After migration, panel and agent changes reach open panels through server events.
See [storage and migration](docs/ARCHITECTURE.md#storage).

## GitHub Sync

Use the Board's compact GitHub status icon or search **GitHub Sync** in Desktop Settings. The icon is text-free: a muted GitHub mark when connected, paused or off; a spinner only while a request is really in flight; and a warning mark with a positive conflict count when someone is needed. Its tooltip and accessible name describe the state. Clicking it opens Settings → Kanban → GitHub Sync for the Board's project. Choose the exact OpenCode project and server there; the Board shortcut supplies its project directly. Only the Desktop owner can change settings for its built-in server. On another server, the page shows status without offering owner controls. The Board gear still edits columns and custom fields, and Sync now, pending counts, last-check times and cadence stay in Settings.

**The project picker comes from open session tabs.** The picker is built from `ctx.sessions.list()`, so it offers only the projects of sessions that are currently open as tabs. A project that has no open session tab cannot be chosen there: open one of its sessions as a tab first, or use the Board shortcut, which supplies its own project. Sessions the host reports as pending are skipped.

**A server name is not the RPC identity.** The built-in server can display a device name, while the id used by RPC calls is `sidecar`. A picker label or display name is never the identity used by RPC: the Settings writer and every RPC scope use the id, and the Desktop owner check rejects any other id. When you read a probe or refer to a server in settings, use the id, not the display name.

Enter an existing **private** GitHub repository dedicated to board data. Use **Test connection** to see the signed-in account, branch, and whether GitHub reports write access. It does not write to either board. **Seed** publishes the local board's shared fields to a branch without a board document; **Join** downloads an existing shared board. Both show the target and counts, save a local backup and ask for confirmation. Both act on the project selected above, so keep one of that project's session tabs open while you choose it, seed or join. Sign in through the server's GitHub credential helper, not through Kanban. Do not make a populated repository public: task text stays in GitHub's commit history.

New connections default to a 1-minute idle cadence. The presets 15 seconds, 30 seconds, 1 minute, 2 minutes and 5 minutes are minimum idle spacing; GitHub's `x-poll-interval` or error backoff can make the next check later, never earlier. **Pause** and **Disconnect** keep the local copy, pending changes and backups; an update already submitted may still land. Reconnect to the same target to resume its queue. A different target is refused while the prior connection's history is retained; there is no in-app move-to-another-repository flow.

**No relay or webhook.** GitHub cannot push a change to this computer, and Kanban runs no relay server. Each computer watches with a cheap conditional check of the branch head and board document (`If-None-Match`); a `304 Not Modified` means nothing is read, decoded or written. This is not an instant push: a peer's change appears at the next conditional check. The Board therefore shows only connected, syncing or attention, not a live notification feed.

**Verified.** A real private-GitHub round trip has been verified against a private test repository: seed, both-way sync, conflict recovery, and a restart that published an unconfirmed edit exactly once. The automated suite and its counts are in [docs/TESTING.md](docs/TESTING.md).

### Joining from another computer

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

**Disconnect.** Settings → Kanban → GitHub Sync → **Disconnect**. Sync stops, the board, pending changes and backups
stay on that computer, and GitHub history is untouched. Reconnect to the same repository to resume.

## Planning and delivery gate

Kanban includes Plan and Build instructions, the planning skill, and
[`delivery_check`](docs/DELIVERY-CHECK.md).
Checkout-wide staged and unstaged paths are report-only.
Paths from an explicitly requested range qualify for
docs coverage, memory-root selection, and check-log freshness.
See [Planning and delivery gate](docs/PLANNING.md) for options and checks.

## Build

Bun is not assumed to be installed; `npx --yes bun` runs it without a global install.

```powershell
npx --yes bun install
npx --yes bun test
npx --yes bun run typecheck
npx --yes bun run build      # writes dist/gui-experimental.cjs (committed)
```

## Limits

- **The sidebar entry depends on the app's own markup.** The plugin API has no top-level sidebar registry, so the
  entry is placed next to the app's Automations row (checked on Desktop 2.4.3). If the app has no such row, for
  example with tabs along the top, the entry is not shown and the other entry points still work.
- **Draft fallback cannot link.** If a server cannot create sessions through the API, "Start session" opens a
  draft chat with the prompt filled in. That draft cannot be linked to the card.
- **WIP limits are advisory.** As in Ingenium, they warn but never block a move.
- **Alt+Arrow and host shortcuts.** The app also binds Alt+Arrow. If it takes the key first, use the card menu's
  "Move to", "Move up" and "Move down".
- **A non-owner or isolated Desktop profile is read-only with a named reason.** The settings page asks Desktop's
  main process through `opencode-kanban.settings` `access` and receives a record instead of a thrown error: either
  `owner`, or a reason code and the failing check (`no-endpoint`, `not-same-machine`, `session-refused`,
  `project-mismatch`, ...) with the compared values. It says whether this profile is not the owner or the host refused
  the call, states that the board, sync status and conflict review still work, hides the owner controls and offers
  **Check again**. The record never contains a header, password or token. A normal owner profile is unchanged.
  See [server sync lifecycle](docs/ARCHITECTURE.md#server-sync-lifecycle).
- **Not ported.** Ingenium's capture-from-mail/chat/docs, tenancy, task reservations and the Veyra jobs API have no
  OpenCode equivalent (see [docs/PARITY.md](docs/PARITY.md)).

## License

MIT
## Swarm integration (optional)

With Swarm active, **Project** switches between boards grouped by server, and
**All boards** shows the projects and the latest counts saved by this manager.
**Start session** can target a project on another connected node. The card
links to that chat and shows its live status. To open another project's board,
that project needs an existing session and its server needs the Kanban plugin.
Without Swarm, the normal per-project board works without these controls.

## Documentation

- [Setup guide](setup.md) — prerequisites, dry run, applied changes, rollback and verification.
- [Architecture](docs/ARCHITECTURE.md) — server storage, sync lifecycle and project resolution.
- [Parity](docs/PARITY.md) — the feature-by-feature record against the Veyra board.
- [Porting](docs/PORTING.md) — what was carried over and what was deliberately not.
- [Testing](docs/TESTING.md) — unit, GUI and isolated-host checks.

## You stay in control

Cards are ordinary project data on your own server; nothing is sent to another
service. Moving a card always offers Undo, and a non-owner or isolated Desktop
profile is read-only with the reason named. Swarm controls appear only when
Swarm is installed, and the board keeps working without it.

<p align="center">
  <sub>Logo: <code>assets/splice.png</code> from
  <a href="https://github.com/jtmb/computer-use">jtmb/computer-use</a>
  (<a href="https://raw.githubusercontent.com/jtmb/computer-use/main/assets/splice.png">source</a>, MIT);
  448×448 (56 KB) — 2× the 224×224 display size — a high-quality downscale of the 1024×1024 original.</sub>
</p>
