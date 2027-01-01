# Architecture

## Halves

- **Window half:** `gui/` is the OpenCode Desktop 2.6 Psychoscript GUI (contract 1.21/1.22, plain `.js`, no build). `package.json` exports `./gui-experimental` -> `./gui/plugin.toml`. It registers:
  - a side-region `Panel` (`opencode-kanban:main`);
  - the `session.panel` `+`-menu item;
  - four `Command`s: open, find, `/card` and `/card-open`;
  - the `session.header`, `session.location.menu`, `sidebar.section` slots and the `github-sync` settings page.
  There is no app half and no Electron main process: everything privileged runs on the server. The legacy
  SolidJS window half (`src/gui.tsx`), its Vite/SolidJS bundle (`dist/gui-experimental.cjs`), the DOM sidebar
  placement files and the legacy-only happy-dom smoke test were removed in card 12.2.
- **Server half:** `src/index.ts` owns the boards and registers the `opencode-kanban.server` RPC and direct
  `kanban` agent tools. The panel uses the session's server client and needs this half to read or write a board.
  It also registers the server-side slash command `/kanban_goal` (`src/goal-command.ts`) through the host's
  `command.transform`, which calls the host's own `goal` command in the current session. A host without that domain skips only
  this command. It also runs the GitHub Sync settings methods (`settings*`, see the settings writer below), which
  OpenCode 2.6 needs because it has no Electron main process.
- **Project move RPC (Swarm card 06.5):** `boardExport` and `boardImport` (`src/rpc.ts`, `serverBoard.moveExport` /
  `moveImport` in `src/server-board.ts`). They take no session: the call's location picks the Kanban instance, so the
  board is that instance's own `projectKey`, the key a chat in that folder resolves to.
  - Export returns the `veyra-kanban-board` file.
  - Import is one version-checked write. `remapSessions` (`src/board-transfer.ts`) rewrites card session links (ID and
    server key) and comment authors through the move's ID map. A comment author is kept only when `ctx.session.get`
    finds that session on this server.
  - A board with cards answers `choose` unless a `mode` (`replace`/`merge`) is given. With a choice, the server
    requires the displayed `expectedVersion` and refuses a missing or stale version before writing.
  - Kanban never calls Swarm.
  - Observed on 2.5.1: the route answers `{ output }`. A location whose plugins are still loading answers 400 "RPC is
    unavailable", the same as a server without Kanban.
- **Desktop 2.5 main half (retired):** the old Electron `opencode-kanban.settings` IPC in `src/gui/settings-ipc.ts`
  and its `inspectAccess` HTTP probe in `src/gui/main.ts` were removed with the legacy GUI. On 2.6 the same settings
  methods run as owner-checked server RPCs; see the settings-access section.
- **OpenCode 2.6 window half (Psychoscript GUI):** `gui/` (contract 1.21, plain `.js`, no build):
  - `plugin.toml` declares only `server-write`, plus the legacy `prefs` and `index` stores;
  - `init.js` registers the K3 entry points under their old ids: the `main` panel, the `session.panel` item, the
    `open`, `find`, `card` and `open-card` commands, the `session.header` slot and the `github-sync` settings page.
    The sidebar entry and the location-menu "Add card…" item came with placement (K7, below);
  - `gui/lib/core.js` is the shared board logic, compiled from `src/gui-core.ts` (`bun run build:gui-core`), so the
    GUI and the server apply the same rules. Board changes still go through the server's `mutate` RPC;
  - the board panel (K4). Each chat the panel shows gets a controller for each board it shows (`entryKey`: the board,
    and the viewing chat when it is another chat's board), and each project location (server and directory) one board
    session shared by all its chats. A project on the machine the window works with is always read with server `""`, also when it is
    opened from the Project menu, a pin or All boards, where Swarm names that machine by its key (`"local"` for this computer)
    (`projects.js` `boardServer`), so it has one session, one index entry and Board settings' file actions. Both are
    kept in the window and created outside a render (a render only schedules it), because they make host editors and
    start a read:
    - `lib/session.js`, the board session: the first `read`, the server's `rpc.opencode-kanban.server.changed`
      events (`Server.OnEvent`), a 15 s catch-up read while any chat showing it last drew as `active` (60 s deadline;
      dispose cancels a running read; K9 confirms that a hidden panel draws inactive), and one queue of
      `mutate` calls, each on the version the last one saved, with Undo toasts. Its calls name the chat that showed it
      last (`use`). It ports `src/ui/controller.ts`. It
      does not carry over the one-time import of the 2.5 per-window board store or the second-directory fallback;
      the board-index summary (K7) and new-notification alerts (K5) use its `onAccept` hook;
    - **memory budget.** The whole window script runs inside the host's 64 MB limit, and a busy project's board
      document reaches megabytes (this repository's: 6.86 MB, 470 cards, 4,235 comments and 6,647 activity entries,
      2026-12-19). One copy per chat stopped the live panel with "Execution exceeded its memory limit of 67108864
      bytes" once two chats of the project had shown it. So `init.js` shares one session per project. Each board entry
      records the chats whose panels showed it; when they are all closed (`Sessions.Open`, checked on
      `Sessions.Changed` and when a chat first shows a board) the entry goes, and the session goes with the last entry
      that uses it (`dropClosed`, `dropBoard`), so a closed chat neither keeps a decoded board nor a catch-up read.
      Open chats keep theirs (a hidden panel only pauses its catch-up read), and at most eight entries are kept
      (`MAX_BOARDS`, the oldest shown goes first), which also bounds a host without `Sessions.Open`.
      Panel reads and edits return cards and comment totals without the comment or activity arrays' contents.
      A matching `known` revision skips decoding and returns no document. Change bursts share an in-flight read.
      A detail loads only its own comments and latest 50 activities, scoped to its project and revision.
      Export and import require a full, same-version read; never save a panel summary as a board.
      Undo sends a one-use reference to the server's previous document (last reversible edit per project,
      four projects per server instance, expires on restart or eviction). Older servers still return full documents.
      `node tests/board-memory.mjs 8 16000` exercises the projection in off-screen Desktop;
    - **run budget.** The host also stops any window script that runs 250 ms without awaiting ("Stopped drawing:
      The program ran longer than 250ms without awaiting", seen live on this repository's board, 2026-12-19). A draw
      is one such run, so it must stay linear in the board: `lib/board-view.js` takes every card's comment, link and
      subtask counts from one `core.countsMap(board)` per draw, and `core.getCard` looks cards up through a verified
      position index. Before, each drawn card scanned all comments, links and cards (`core.counts`), and one draw of a
      470-card, 4,235-comment board took 145 ms inside the 2.6.4 engine off-screen (51 ms after), close enough to the
      limit that a busy machine crossed it. `tests/gui_draw_cost.test.mjs` fails if the draw's cost grows with
      comments x cards again;
    - `lib/controller.js`, the panel controller: the view, filters, bulk selection, inline add and list edits, drag
      state and subtask folds, and the actions the views call (card and filter menus through `Menu.OpenAsync`, the
      delete confirmation through `Dialog.ConfirmAsync`);
  - `lib/board-view.js`, `list-view.js`, `timeline-view.js`, `subtasks.js`, `toolbar.js` and `panel.js` draw from
    them. Drag and drop is `ui.dragItem` / `ui.dropZone` with one group; `lib/board-layout.js` holds where each card
    is drawn, for drops, Alt+Arrow moves and the menu. `lib/theme.js` maps the legacy colours to 2.6 tokens and passes
    any text a person wrote as a `{1}` argument, never as the text pattern. `lib/rpc.js` wraps `Server.RpcAsync` and
    unwraps `{ output }` or the RpcError message;
  - K5 part 1:
    - `lib/inbox-view.js`, the notifications screen;
    - `lib/find-dialog.js`, quick find. `createFinder` holds its debounced query and active row; `init.js`
      registers one `find` dialog per window, with its search field made in setup, and opens it with the panel's
      board key (`Dialog.Open("find", { key })`);
    - the header's Inbox button, Find card in its More menu, and Copy card ID and Copy goal in the card menu (`System.CopyText`);
    - a command's request carries the routed chat (`Sessions.Routed()`) and a nonce, because `Store.Memory` is
      shared by every window. Only that chat's panel runs it (find, open, create), once its board is ready, and the
      deferred run checks the nonce and chat again. With no routed chat the command says so and stores nothing;
  - K5 part 2: `lib/create-dialog.js`, the New card dialog. `createCreator` holds the form (five host editors made in
    setup, the selects, the error and the busy flag); `init.js` registers one `create` dialog per window, and
    `openCreate` fills a fresh form for the panel's board and records its project, so a card is never saved into
    another project. The due date is a `YYYY-MM-DD` field checked before saving, because 2.6 has no date picker;
  - `lib/settings-view.js`, the Board settings screen (More → Board settings). `createSettingsActions` is made with the
    controller, so its add-form fields exist before any drawing. A column's or field's name, a WIP limit, field
    options and a formula change through `Dialog.PromptAsync`, because per-row fields would need editors made while
    drawing. Export saves to the downloads folder with `Workspace.SaveDownloadAsync` (manifest capability
    `workspace-write`). Import picks a file with `Workspace.PickFileAsync`. A picked file can be anywhere, so with a
    local server the server half reads it (`readBoardFile`, below); with a remote server the window reads it with
    `Workspace.ReadFileAsync`, which reads only inside the workspace. `init.js` (`boardFiles`) passes these only when
    all three Workspace methods exist. The board file code (`board-transfer`) is in the compiled core, and its size
    check counts UTF-8 bytes without `TextEncoder`, which the sandbox lacks;
  - `lib/detail.js` and `lib/detail-view.js`, the card detail. `createDetail` is made with the controller and holds
    the form: one host editor per fixed field and per text-like custom field (made when a card loads, never while
    drawing), the selects and choice fields, the errors and the saving flag. Untouched, the form follows the saved
    card: a draw that sees a newer saved card reloads the form in a deferred step. With unsaved edits, a change
    elsewhere is a conflict, as in the legacy view. A custom-field definition added or removed elsewhere rebases the
    form (new fields take their saved value and an editor) without counting as an edit. After a save with keystrokes
    since, only those keystrokes stay; every other field takes the saved, possibly normalised value. A linked chat's
    title is the host's live one (`Sessions.Get`; `Sessions.Changed` redraws the boards that link it). @mention suggestions use the server's agent names (`agents`,
    below) at the caret; editor selections are UTF-8 byte offsets, so they are converted to string indices.
    `lib/subtasks.js` `detailSubtaskList` draws the detail's subtasks with a status select per row;
  - `lib/sync-page.js` and `lib/sync-page-view.js`, the GitHub Sync settings page (K6). The project picker lists one row
    per server and directory from `Sessions.List()` (default: the routed chat), and every call goes to that project's
    server (`rpc.js` passes `server`). The legacy Desktop IPC calls are the server's owner-checked `settings*` methods; the
    window's own check is the plan's "same machine" gate (owner controls only for a server on this computer, see the
    settings-access section). The page keeps the legacy flows: test, preview and connect (seed,
    join, reconnect, with a backup), Review checkout, interval and pause, Sync now, disconnect, and the conflict review
    (`syncConflicts`, `resolveSyncConflict`). `syncChanged` events update the status. The page-state rules, intervals,
    repository pattern and access reasons come from the compiled core (`github-settings-state`, `sync/config`,
    `settings/access`, `sync/status`);
  - the GitHub Sync control (`lib/toolbar.js` `syncControl`): each board reads `syncStatus` once and follows
    `syncChanged` for its project; the button names the state and conflicts and opens the page
    (`Layout.OpenSettings("github-sync")`). It is one fixed 24×24 slot: while a sync runs the spinner takes the
    icon's place in it, as legacy did, because a spinner beside the icon widened the header and shifted the panel on
    every sync (owner, 2026-12-19). It sits in the header at every width;
  - `lib/start-dialog.js`, Start session (the detail's Sessions section, its card actions and the card menu). `init.js`
    registers one `start` dialog per window. Its choices come from the server (`sessionChoices`); the server creates
    the chat (`startSession`); the window links it to the card (`linkSession`, server `local` for this app's own server)
    and opens its tab (`Tabs.Open`; a legacy `sidecar` link opens as `local`). With Swarm's contract in use, **Run on**
    and **Project on node** (legacy NodePicker and ProjectPicker) pick another node and one of its listed projects;
    a node change takes Swarm's `nodesMatch` best project. That target's own Kanban server half answers through
    `targetChoices` and `targetStart`. Neither needs a session: the call's location (`{ server, directory }`) picks
    the instance, as `boardExport` does. With Start with goal the goal there is the prompt itself, because that
    agent cannot read this board's card. The window links the chat with the node's key as its server and asks Swarm to follow it
    (`track`). A project with no Kanban answers 404, and the window then opens a draft there (`Layout.OpenDraft`),
    which is not linked. The dialog draws `ui.dialogHeader` itself: Desktop 2.6.4's large dialog frame draws only
    the body;
  - the error screen (`lib/panel.js`, controller `diagnose`, `exportRaw`, `resetBoard`): Diagnose shows the server's
    `diagnose` report in `Dialog.AlertAsync`; with a stored document that does not read, Export raw JSON saves it to
    the downloads folder (else copies it) and Start an empty board commits `reset` after a destructive confirmation
    bound to the document and version on screen;
  - K7 entry points (`init.js`): every loaded board writes its summary (open, in progress, done) to the global `index`
    store, keyed by directory. The topbar shows only the task icon and a positive open-card count.
    With zero or no summary it shows the icon alone. Hover and accessibility keep “Board” or “Board (16 open)”.
    The `session.location.menu` slot's Add card… asks the create dialog for that chat with the composer's text; and the
    `sidebar.section` Board row toggles the panel. It sits below Automations, above sessions.
    Drag the right-hand arrows to reorder Board, Secrets and Assistant. The native navigation rows are fixed.
    Each package ships `gui/lib/sidebar-rows.js` and provides only its own open action. The first available
    renderer (Kanban, then Secrets, then Assistant) owns the stack and its global `sidebar-order` preference.
    Disabling the renderer switches to the next plugin's own saved order; reinstalling it restores its order
    if Desktop retained its settings. No shared files or sibling installation required;
  - the Swarm features (restored 2026-12-19, card mxu3nkvz-39-uis2f4). Swarm is optional, so with it absent, off or on
    another contract version, none of these show:
    - `lib/swarm.js` reads Swarm's `opencode-swarm.nodes` contract version 2 (`plugins/swarm/docs/CONTRACT.md`) in
      both forms Swarm picks at startup. In the `live` form it follows `Contracts.Use`; in the `event` form it re-reads
      `nodesSnapshot` on the local server on each `rpc.opencode-swarm.jobs.nodes` event. Its operations are functions
      in the value, or `nodes*` RPCs with JSON text. Swarm republishes on every heartbeat and after every follow, so
      the reader redraws only when a fingerprint of what the board draws changes (nodes, projects, session states),
      never on the contract's `Generation()`, and follows each chat once per window (at most 20, a refused one again
      after a minute). Redrawing and following again on each publish made a loop (`gui_swarm.test.mjs` "never loops");
    - `lib/projects.js` chooses each chat's board. The panel starts on the chat's own project. The project's
      name in the header is a button that opens the Project menu (Back, Pin / Stop pinning, Refresh projects, projects grouped by machine) and the All boards tab
      (`lib/all-boards-view.js`) open another listed project's board, and a pin opens one per project, with its
      Opening and Not-available screens.
    - The server half answers only for its own project's chats (`src/index.ts` `resolve`). So another project's board
      is read through that project's newest top-level chat on its own server (`Sessions.List({ server, directory })`,
      then every call with `{ directory, server }`; a project on this computer is read with server `""`, this
      window's own, see `boardServer` above; which machine the window works with comes from `Servers.Current()`, since
      `Server` has no `Current`). With no chat there, the board says "Open a session in that
      project before opening its board.", as legacy did. One press of Try again on a failed pin is enough: `retryPin`
      resolves the pin again once per new project list, since the project may be listed only by that refresh (its
      answer is not the list: the executor republishes it 500 ms later, and the board redraws on that). A command's request (find, create, open) switches back to
      the chat's own board first;
    - a card shows the Swarm state of each chat linked on another machine (`lib/board-view.js` `linkedStatuses`,
      which asks Swarm to follow it). This computer's own chats show none, as in legacy;
  - `init.js` draws the panel under one `view.Memo`. Its version joins the session's revision, the controller's state
    and search-field versions, the `prefs` store version, the width breakpoints and the date;
  - `gui/package.json` only marks the folder CommonJS for Node-based tests.

  It has no app half: everything privileged runs on the server. Desktop 2.6.4 refuses the legacy
  `dist/gui-experimental.cjs` bundle; it and its Vite/SolidJS build were removed in card 12.2 (K8/K10), so
  `package.json` exports `./gui/plugin.toml` as the only GUI.

- **What 2.6.4 enforces at draw time** (found live 2026-12-19; each one stops the whole panel with "Stopped drawing"):
  - an unknown prop on a node (`unknown prop keys`): in contract 1.22 only `ui.frame` takes `keys` with `onKey`
    (`ui.field` takes `keys` with `onSubmit`, and `ui.col`/`ui.row` take neither), so the card body and list row
    are `ui.frame({ direction })`;
  - a prop of the wrong type (`shrink must be a boolean, got number`): `shrink`, `wrap`, `center`, `focusable` and
    the other flags are booleans, never `0`/`1`.

  `tests/ui-props.json` is generated from the contract's API reference (`scripts/ui-props-schema.mjs <api.md>`), and
  `tests/ui-props-guard.mjs` checks every tree the GUI tests read against it.
- **The 2.6.4 plugin runtime has no locale data.** `toLocaleDateString("en-US", …)` returns the ISO date, so date
  labels are spelled out by `src/dates.ts` `monthDay()` ("Dec 29"). Avatars draw the legacy mix (`hsl(hue 55% 60%)`
  at 45%) as `#RRGGBB73`, with `text-strong` initials so they read in both themes.

## Modules

| Module | Role | Host-free |
|---|---|---|
| `src/model.ts` | Board document types, Ingenium defaults, `migrate()`, `decodeBoard()` / `encodeBoard()` | yes |
| `src/board.ts` | Pure operations: ranks, cards, moves, bulk, search / filters / swimlanes, WIP, columns, custom fields + formula, comments + reactions, links, hierarchy, list sort, time-pie geometry | yes |
| `src/dnd.ts` | Drag threshold, drop index, drop → move, swimlane index mapping, keyboard moves | yes |
| `src/notifications.ts`, `src/mentions.ts`, `src/quickfind.ts`, `src/timeline.ts` | Notifications, @mentions, quick find, timeline geometry | yes |
| `src/store.ts`, `src/board-client.ts` | Legacy storage schema and read-only migration flow; `store.ts` re-exports `location.ts` and `prefs.ts` | yes |
| `src/location.ts`, `src/prefs.ts`, `src/dates.ts` | Project locations and keys, saved preferences (`decodePrefs`, pins), date labels. No `effect` import, so the 2.6 GUI compiles them in | yes |
| `src/server-store.ts`, `src/server-board.ts`, `src/board-ops.ts` | Versioned board persistence, project identity, notifications, and dispatch into pure board operations (including the card 31 `import` op) | yes |
| `src/board-transfer.ts` | Card 31 board export/import: the `veyra-kanban-board` v1 file, untrusted-file parsing, merge/replace and the preview text | yes |
| `src/sync/config.ts`, `projection.ts`, `changes.ts`, `local.ts` | Explicit binding validation, shareable data projection, guarded changes and local attribution restoration | yes |
| `src/index.ts`, `src/rpc.ts`, `src/tools.ts` | Host registration, RPC schemas, permission-aware agent tools | no |
| `src/gui-core.ts` → `gui/lib/core.js` | The board logic the Psychoscript GUI runs: the host-free modules `src/gui-core.ts` lists (`model`, `board`, `dnd`, `timeline`, `quickfind`, `mentions`, `notifications`, `location`, `prefs`, `board-index`, `dates`, `destination`, `ui/responsive`, `goal-text` and `board-transfer`), compiled by `scripts/build-gui-core.mjs` to one CommonJS file with no imports. Generated; never edit it by hand. `bun run verify` fails when it is stale. | yes |
| `src/board-file.ts` | The server's read of a picked board file for the 2.6 GUI's import: an absolute path to a regular `.json` file within the import limit, returned as the parsed board, never the file's text; its errors never quote the file | yes (Node file system only) |
| `src/settings/access.ts`, `ownership.ts`, `server-access.ts`, `handlers.ts`, `checkout-approval.ts` | GitHub Sync settings: the access codes and sentences, the shared session/project comparison, the server's ownership check, the owner-checked settings methods, and the repository-local checkout approval | yes (Node file system only) |
| `src/sync.ts` | Cross-window preferences and board-summary sync over a `BroadcastChannel` (not board documents) | yes |
| `src/ui/responsive.ts`, `github-settings-state.ts`, `settings-diagnostic.ts`, `link-name.ts` | Pure kept helpers (responsive breakpoints, Sync page state machine, diagnostic formatting, linked-chat name) with their tests; the SolidJS `.tsx` views were retired with the legacy GUI | yes |

## Storage

- **One canonical board per project on its OpenCode server.** The plugin uses the host's flat KV store, with
  key `board.<projectID>` and value `{ doc: string, version: number, legacyImported?: boolean, sync?: SyncState }`. `doc` goes
  through the board codec; `version` is a separate storage revision. Tools resolve the project from the host's
  calling session. OpenCode uses the `global` sentinel for non-repository sessions; Kanban keys those boards
  by `path:<normalized session directory>` instead of sharing a catch-all board.
- **RPC.** The panel routes `read`, `mutate`, `upload`, and `importLegacy` to the **session's own location
  directory** (`session.location.directory`), which the host resolves to that session's project. It never sends a
  project worktree as the destination: a worktree, a stale project record or the `global` sentinel can resolve to a
  different project, while the session's own directory is the same scope `boardIdentity` checks. Worktrees of one git
  project still share one board because keying is by `projectID`, not by the directory sent. The server resolves the
  selected session with `ctx.session.get({ sessionID })` and refuses it
  before board access if it does not match `ctx.location.project.id`. For `global` locations, both sides use
  the same normalized directory key. `read` returns the resolved `projectID` and `{ doc, version, legacyImported }`,
  or `doc: null`. In every RPC reply `legacyImported` is an optional key. When present it must be a boolean (`read` and
  `upload` send `false` for a never-imported board; `mutate` sends `true` or leaves the key out). Never send it as
  `undefined`. The host validates replies against the schema in `src/rpc.ts` without a JSON round trip, so a
  present-but-`undefined` key fails as `rpc.invalid_output: Expected boolean at ["legacyImported"]`. The write is
  stored, but the panel reports "Could not save the board". `mutate` takes an operation with the expected version
  and configured panel author. The server applies the corresponding pure `src/board.ts` operation and returns
  `{ doc, version }`. Undo restores the prior document only at the revision created by the original operation.
  Unreadable server documents are not silently overwritten: export then explicitly reset. The existing `ping`
  and `expandPath` RPC methods remain available. If the first destination is refused, the panel retries exactly once
  with the project scope (`projectLocation().directory`) and then reports one actionable message naming the
  session's project; the identity check itself is unchanged.
  The refusal names the chat's project and directory, the bound instance's project and directory, the target
  `opencode.jsonc` (the chat project's own) and the two `{ "package": ... }` entries to add, plus the reload. That is
  the only non-weakening fix: a project-config registration makes the host create an instance whose fixed
  `ctx.location` is that project. `diagnose` (same session ID, read-only) returns the chat's and instance's project
  IDs and directories, the derived board keys, which comparison matched (`project id`, `directory`, `none`), the
  failed comparisons and what the host lists for that project's plugins; the panel shows it behind the **Diagnose**
  button, followed by the host's project rows for the chat's directory. Nothing in this path writes.
- **Read-only helpers for the 2.6 GUI** (K5), with the same session check as `read`:
  - `agents` returns the server's agent names (`ctx.agent.list()`), unique and sorted, for @mention suggestions;
  - `sessionChoices` returns the primary agents, the chat models with their efforts, the default model and whether a
    `goal` command exists (`src/session-start.ts`);
  - `startSession` creates a chat titled by the card in the calling chat's own directory, with the chosen agent and
    model, and sends the prompt or runs `goal`; a refused goal comes back as `goalError` because the chat exists;
  - `readBoardFile` reads a board file the user picked (`src/board-file.ts`) and returns `{ doc, label, exportedAt }`,
    the parsed board only. The window uses it only when `Server.IsLocal()`, so the server and the picked path are on
    one machine.
- **The canonical directory is also a project identity.** The host can hold more than one project row for one
  directory (its `project` table has no unique worktree key; observed three ids for `crazy-racer`). A chat whose id
  differs from the instance's is therefore accepted when `sameDirectory()` says both name one canonical directory;
  the board still keys and stores under the **chat's** verified id, never the instance's, so the two ids keep separate
  keyspaces. A different directory is never accepted through this path. A same-id session in a different directory
  remains the documented worktree rule: one project, several directories, one board. The diagnostic lists the host's
  project rows so a duplicate id is named as the host data problem it is, not as a comparison guess.
- **A changed project ID.** `src/board-carry.ts` runs once per folder at plugin start, before anything reads the board.
  OpenCode's ID is the repository's first commit until it has a remote, then the SHA-1 of `git-remote:<host>/<path>`,
  in lowercase since 2.7.0. The earlier ID comes from three places: `place:<directory>`, which holds the ID and first
  commit the folder had last time (used only while the first commit is the same); the `origin` address in both
  spellings; and the first commit. Copies of a repository share the first commit, so `firstCommit:<commit>` names the
  one project that may take that board; it is written only when nothing was refused. An empty board takes the old one
  whole, hook queue included; a board with cards gets the missing ones through `applyImport(…, "merge")`. Hook settings,
  runs and webhook receipt come along too, also from an old board without cards. `carried:<id>` lists the earlier IDs, so a
  deleted card never returns, and a chat in this folder that still has an earlier ID is served by the current board.
  The source is never written, and its GitHub Sync connection is not copied. A board cannot be taken while one of the
  two is unreadable or the target is connected to GitHub Sync. Every start tries again: the folder's last ID waits in
  `place:` for that, and the other two are derived anew.
- **Migration.** On open, an absent or unmarked server board triggers a read of the old `{ server, directory }`
  Desktop store. If the old board has cards, `upload` installs the whole document only when the server key is
  absent. Otherwise, `importLegacy` adds only cards with new IDs and returns `{ imported, doc, version }`.
  Imported cards use an existing column by ID, then by name; a known legacy column is appended only if an
  imported card needs it and its ID is absent. Cards with no matching legacy column use the first non-done
  server column. The merge leaves server cards and other collections intact. Both paths set `legacyImported`
  with the write; later opens skip the legacy store. The old copy is neither updated nor deleted.
- **Optimistic writes and events.** The SDK supplies `get`/`set`, not compare-and-swap. Writes, uploads and
  legacy merges serialize within the server process. A stale panel write fails and re-reads instead
  of overwriting; tools try up to 12 times, with a short random pause, so a burst of hook writes does not refuse an agent's edit. Each successful write, upload or merge emits
  `changed { projectID, version }`. Open panels listen for their server's matching project ID and re-read;
  older revisions are ignored. RPC events are live-only, not replayed across disconnects.
- **Permissions and identity.** Direct tools derive the project and author from the host's calling session
  and assert their own `kanban.<tool>` action on `project:<id>` before storage access. Panel RPC runs on the
  authenticated host client and the SDK does not expose transport caller session identity to handlers; the
  supplied session ID selects a session, not a caller identity. Agent comments record the host tool context's
  exact `sessionID`. Agent moves into Review or Done also need a passing `delivery_check` for the card (`src/delivery-pass.ts`,
  [contract](DELIVERY-CHECK.md)). They require a marked delivery comment with a path or URL from
  that session; the author slug is display-only. Older comments without session attribution remain readable.
  Panel edits and imported documents cannot create session-attributed delivery evidence.
- **Window-only state.** Density, swimlane, the subtask lists and list sort live in global `prefs`. The optional overview stores
  derived counts only, not a second board. BroadcastChannel sync is limited to preferences and these summaries.
  Command dialogs still open outside the consuming effect so re-running it does not close the dialog.

### Shared-board storage and merge

- An unbound project has no sync state. Bindings are explicit and keyed by the host project, not by a checkout
  path or repository name. Worktrees of the same host project share the record; independent servers must use
  independent host stores. Setup keeps the exact prior document and revision locally. Explicit Join can install
  a checked shared snapshot with the binding in one write, without carrying the old board into the pending queue.
  The server owns the copy ID in `identity-<project hash>.json` under the sync data folder, not in `sync.json`.
  A copied board store uses the destination installation's ID. Pending edits keep their order, sequence and
  payload; only their IDs change. Never copy an `identity-*.json` file between active servers: a shared copy ID
  makes two servers drop each other's edits as duplicates. A legacy board with no identity file can adopt its
  saved ID if that ID is not already in the remote acceptance history. New bindings do not reuse IDs in that
  history. The identity file is written atomically through a temp file plus rename/link; transient Windows locks
  on the destination are retried up to 10 times with bounded backoff, cleanup failures are best-effort, and
  invalid identity contents fail fast. Under Bun on Windows a hard-linked file can refuse replacement for good, so
  from the third attempt the old file is moved aside first, and put back if the new one cannot take its place.
- Local edits to a bound board save the document, revision and pending changes in one host storage write.
  New operation IDs use a stable replica identifier, increasing sequence, and a random token. Pausing or changing the check interval
  does not reset the queue; target changes cannot redirect it. Bound panel Undo accepts only the server's
  saved prior document for the current revision and matching panel actor; this is not caller authentication.
  It cancels only the last panel change's unsent operations and restores the local snapshot. Undo refuses a
  change that may already have reached GitHub or would bring back data removed by a peer. It sends no inverse.
- The data meant for publication is an explicit field list. Session links, exact-session delivery proof,
  notifications, read status and preferences remain local. The selected checkout root is local-only; path
  substitutions and known-secret screening run before constructing operations. A decoded view checks up to four
  rounds of percent encoding, including mixed encodings in URL values and conflict actor and reason text.
  Windows extended, device and extended UNC paths are omitted, including mixed slash forms.
  Recognized machine roots and paths in the selected checkout are scrubbed; ordinary routes such as `/users/alice` are kept.
  A literal path in an `http(s)` URL before `?`/`#` is a public route and stays unchanged (for example, a first
  segment named `home`, `Users` or `mnt`); escaped machine paths, `file:` URLs, query/fragment values and plain
  text are still scrubbed.
  The remote reader rejects documents containing these paths rather than silently accepting them. Screening
  cannot guarantee that arbitrary text is safe. When reconciliation changes a screened local board, the old copy can be
  retained in local-only storage. The projection reports counts and redacted quarantine references, not paths.
  After screening secrets and replacing session references, plain text with no slash, backslash
  or percent sign needs no path decoding. Other text still uses the full path scanner, including
  nested percent escapes. This avoids allocating a position map for large plain descriptions.
  Move-name snapshots from the earlier local implementation are also removed when queued activity is replayed and at
  both shared-document boundaries (validation and export); `from` and `to` remain. This accepts old remote payloads
  and prevents old pending operations from making an otherwise valid document unsafe. Queue and library-file
  normalization happens before their secret/path screening, so the remaining fields still pass every safety check.
  The legacy single-file writer uploads the canonical bytes of the normalized document it validated, never the
  original name-bearing bytes.
- A worker can apply a validated snapshot or guarded changes under the same project lock. It must perform
  network work outside that lock. Before sending, it must obtain the queue through `preparePublish` with
  the checked head and binding, so Undo cannot cancel or reuse a sequence that might already be in flight.
  Acknowledge only exact operation IDs, including accepted conflicts. On a restored copy, verify and read the
  current head without publishing, reconcile those receipts and conflicts, and only then give unconfirmed
  edits new IDs in the same locked write. Previous IDs stay local until those edits leave the queue so a late
  reply under an original ID still counts. If verification fails, leave the saved board and queue alone.
  Rebuild the working copy from the remote base plus still-pending changes, without enqueuing received
  changes or advancing the revision when the working copy did not change.
- The first accepted field or move wins; the later value is kept in a local conflict with its actor and
  operation ID. A column reorder changes the complete order in one step; a competing order is retained as
  a conflict, and reapply requires the original full order to match again. A confirmed local conflict can be
  reapplied with a fresh operation ID if it still passes the board rules at the latest revision.
  An unchanged comment can retain locally proved delivery attribution
  after a reaction or pull; a peer edit invalidates it. Shared data cannot grant tool permissions or start sessions.

### Server sync lifecycle

- The server reads the owner's `sync.json` and manages separate per-project identity files. `OPENCODE_KANBAN_HOME`
  overrides the folder; otherwise the folder is `opencode-kanban` under the platform's per-user data directory:
  `%LOCALAPPDATA%` on Windows, `~/Library/Application Support` on macOS, and `$XDG_DATA_HOME` (default
  `~/.local/share`) elsewhere. Contents are `{ "version": 1, "projects": { … } }`,
  keyed by the same host identity as the board. A missing file is off; invalid contents stop network work and
  show Needs attention. The shared service interface cannot write this file or choose another target.
- A plugin location registers at setup, not when the Board opens. Locations for the same project share one
  worker until the last scope closes. Desktop can import the plugin separately for the
  background location and the open checkout. They share a versioned worker registry
  and project write queue in the same JavaScript environment. The registering module
  still classifies its own transport and starts its worker so private checkout approval
  never depends on another module's identity table. There is one versioned registry for
  every module graph: a second key would let two workers own one project. A moved-board
  transport is classified from a target string naming the approved repository ID,
  branch, board ID and migration commit, so it never shares a worker with a plain
  default location or another approval. An approved checkout outranks it, and it
  outranks a plain default location. Competing moved approvals are probed strictly
  against the owner files and the saved authorization before one displaces another.
  That probe fails closed for a paused or missing entry, unlike the worker's own
  settings read, and a stale owner is skipped. While a moved registration exists the
  project stops rather than hand the worker to a plain default transport: a stale or
  partial approval must produce Needs attention, never writes to the unapproved
  repository root (the stop-writes precondition). Releasing the moved location returns
  the project to the default owner, so an approved rollback resumes the ordinary
  transport. An older module graph that predates moved classification registers a moved
  transport as `default`, and the registry cannot tell it apart from a plain default
  owner. Mixed plugin versions are therefore ambiguous and unsupported: a full service
  restart, which rebuilds every loaded location, is required before relying on
  moved-board sync. Separate processes still rely on
  Git's expected head and exact operation IDs. On reload an already-submitted request drains before a replacement can
  start. A GitHub rate-limit deadline is saved with the bound board under its storage lock, even if the last
  location has already closed. This includes limits while fetching sealed receipt files: the worker
  keeps the server's delay and retries the failed read rather than reporting corrupt history.
  Each sealed receipt is small enough for one GitHub Contents response at the exact commit.
  Both layouts verify the returned path, file type, size, base64 bytes and Git blob ID before
  the existing index checksum and receipt checks. No receipt is reused across different heads.
  The sync worker reads at most two sealed files together. Both reads settle before
  checking their bytes in index order. A failed pair stops later requests and any
  rate limit takes precedence, using the longer delay if both replies limit requests.
  Migration and library reads remain sequential.
  For a moved board on `main`, one complete Git root listing at the exact
  commit proves `boards`, `receipts` and `board.json` are all absent.
  A truncated listing or any matching entry stops the check. Transports
  without that batch operation must prove each absence individually.
  Each moved-board authorization reads the saved entry afresh and decodes
  the document as usual. Only a copy of the binding, the receipt head and
  the receipt and remote-board shape checks survive the read. This avoids
  copying queues and backups while identity and settings are checked.
  The final settings read still lets a pause stop publication.
  Reopening, resuming and Sync now honor the saved deadline. The documented host
  scope drives cleanup; activation for locations the installed host has never initialized is not assumed.
- The private settings writer is the set of owner-checked methods in `src/settings/handlers.ts`. Two hosts run them:
  - **Server (OpenCode 2.6).** `KanbanRpc` `settingsAccess`, `settingsRead`, `settingsCheckout`, `settingsWrite`,
    `settingsRemove` and `settingsBackup` take `{ sessionID, projectID }`. `serverAccess`
    (`src/settings/server-access.ts`) requires the chat to exist in this server's own session store and
    `boardProjectKey(session.projectID, session.location.directory)` to equal the requested project, and takes the
    checkout directory only from that record. A failed check is the RPC error `settings_refused` with
    `data.code`; invalid input and storage failures are `board_error`. A record with a present but malformed id is
    refused (`session-unidentified`); an absent id is the in-process record looked up by the requested id. The
    Psychoscript window (plan item K6, `gui/lib/sync-page.js`) shows owner-only controls and makes settings calls only
    when the project's server is on this computer (`Servers.Endpoint(server).sameMachine`, else `Server.IsLocal()`),
    the "same machine" gate; otherwise the page is read-only with `not-same-machine` and asks the server nothing.
    A direct API caller already holds the server password, so the boundary adds no capability. Owner decision Q6 in
    the 2.6 migration plan records this boundary. The legacy Desktop 2.5 main-process IPC was removed with the
    legacy GUI.
  The server ownership check uses the shared comparison (`src/settings/ownership.ts`), run by `settings_rpc.test.ts`. The ordinary settings read returns a display
  name. For repository-local setup, the writer derives the directory from the verified session and
  checks the real Git root, ignore rules, private numeric repository identity and dedicated data branch.
  The checkout method returns that destination for confirmation and repeats the checks before atomically
  saving one project in `repo-local.json`. No renderer-supplied path selects the checkout. An exact-project
  `syncInfo` call can then activate the checkpoint and replace the default worker without a reload, only
  for fresh connections. Project IDs sharing a directory cannot use one another's worker. Seed and Join
  require separate consent. The renderer keeps no persistent board or settings copy, and the
  panel gets status and non-secret settings through the selected-project service. The bridge accepts no
  supplied filename or token. It atomically replaces the fixed settings file and saves revision-labelled backups
  under `backups/` (8 MiB per document, `0600` where the platform supports file modes). Do not share
  `OPENCODE_KANBAN_HOME` between independent replicas.
- The Settings project picker is built from `ctx.sessions.list()`: one entry per distinct project location among the
  sessions currently open as tabs, and sessions the host reports as pending are skipped. A project with no open
  session tab is not offered in the picker; the Board shortcut passes its own target without it. Choose the project
  while its tab is open, and keep it open through Seed or Join.
- A picker label displays the host's server **name**, but that name is not the identity used by RPC calls. Every
  scope handed to RPC uses the session's server id (the window's own server is `""`/`local`, another machine its
  Swarm node key); settings and RPC code use ids, never the display name.
- The owner write gate returns a record, not a thrown error: the server's `settingsAccess` answers `owner` or a
  reason code (`invalid-session`, `invalid-project`, `not-same-machine`, `session-refused`, `session-unreachable`,
  `session-mismatch`, `session-unidentified`, `project-mismatch`, `host-unavailable`, `aborted`; codes and sentences in
  `src/settings/access.ts`) with the failing check and compared values. Headers, passwords and tokens are never read
  into it. The 2.6 page shows read-only with the reason when not owner or when the server is on another computer,
  says that the board, sync status and conflict review still work, hides owner controls and offers **Check again**.
  A normal owner profile shows the owner controls. Legacy Electron endpoint probe codes exist only in shared
  access-reason text kept for compatibility.
- A new file entry defaults to Join and does not start networking on its own. `syncBind` rereads the entry,
  validates the private repository, uses an exact branch head, and backs up the original board before changing it.
  Seed verifies the document is absent and requires reported write access. Join downloads without publishing.
  **A Seed never creates a duplicate beside a registered project.** When a project has no local binding and
  `boards/index.json` lists projects, preview reports `selection` — each project's name, ID, file and the board
  file's `updatedAt`. A fresh draft with no retained history or chosen ID suggests the only valid registration
  at the same commit (`required: false`); it still requires a confirmed Join. A broken sole registration
  stops preview. Multiple registrations require the project picker instead of Seed, and bind
  refuses a Seed with a message naming the registered projects. Choosing one runs preview again with the chosen
  board ID, so the config that is saved carries it, and the Join binds to that project's board without writing to
  the repository. A board ID already saved in owner settings is used silently, exactly as before: no picker, no
  extra reads. An absent or empty index keeps today's Seed behaviour and preview states why in `selection.reason`;
  a corrupt or unreadable index refuses instead, because it may name the owner's projects. Adding a genuinely new
  project to a populated repository is the explicit `register` entry point, never an automatic Seed.
  **One registered board has one owner.** Effective ownership is the board ID, numeric repository ID and branch.
  Once a board is registered, `boards/index.json` resolves it by board ID, so the configured path is only legacy
  detection and two entries that differ only in path still name one board. A new owner-settings binding and a new
  Seed or Join are refused while another project owns that board; existing entries are only read, never rewritten,
  paused or removed, and an already attached connection is not changed.
  The native confirmation pins the approved head and local revision; replacing a non-empty working copy requires
  both. A local board change invalidates a stale preview. If GitHub accepted Seed but the response was lost or
  the local receipt could not be saved, Seed refuses to overwrite that document on retry; inspect it before
  considering a confirmed Join. The original local document remains in the backup.
- Restore is a local import, not a remote write. Setup names the exact backup file it saved under `backups/`;
  that file is the prior board document. `upload` refuses a board that already has cards, `mutate` cannot rewrite
  a whole document, and Join needs an explicit approval to replace a non-empty board, so a backup is restored by
  importing it into an empty project on the same server. Reconnecting the same target is the supported way to get
  the shared board back. A restore never rewrites GitHub, and backups stay in owner user data, never in the
  checkout.
- Pause, disconnect, malformed settings and mismatched targets do not erase queued work. If the owner settings and the
  retained binding no longer name one target, the worker reports needs-attention — the queue cannot be redirected and
  needs an explicit disconnect/reconnect — then waits the normal interval instead of retrying in a tight loop.
  Removal stops polling
  the remote but retains the last binding, copy ID, board and queue; only reconnecting the same target resumes
  them. A different target cannot accidentally receive that queue. The server watches the owner file for
  replacement or removal without a restart; it does not reset invalid contents.
- The worker checks on startup and then as a silent watcher. New connections default to a 1-minute idle
  cadence; the presets 15 seconds, 30 seconds, 1 minute, 2 minutes and 5 minutes remain selectable and are the
  minimum idle spacing, each with up to 5% variation. The settings page and the service validate the interval
  against that list, so an unsupported value is rejected instead of running. Settings reload reschedules the same
  worker. Panel and agent writes to host storage wake it after about two seconds, with a four-second maximum
  debounce for bursts when idle and healthy. Sync now queues the same job; it cannot bypass pause or retry limits.
  At 15 seconds the next idle deadline counts from the last successful branch probe's start,
  including download and reconciliation time. Checks stay serial, with at least one second
  after completion before another idle probe. Server delays and error backoff still apply.
  A stale head or lost reply triggers read-back of the remote receipts. The worker retries only still-pending IDs.
  The publisher validates the input snapshot and the outgoing bytes separately. It reuses the validated
  parse of those bytes as its next document instead of decoding the same outgoing board a second time.
  Text without a percent sign uses original character offsets during path screening,
  avoiding a per-character mapping on both publish and receive. Literal paths still
  pass through the same checks; encoded text retains the full decoding map.
  Parsed board files and wire documents are screened independently. Each check walks
  the JSON keys and strings directly and rejects private keys or text that would be
  rewritten, rather than copying the tree and serializing both versions for equality.
- The watcher uses `If-None-Match` with the verified branch-head tag (ETag), or an exact live-ref comparison
  at the 15-second preset. If the head is unchanged, idle checks skip decoding, store writes and status events.
  At a changed head the worker verifies ancestry and reads the index at that exact commit before requesting
  the board. On schema 2 it can learn a document ETag from a verified response and reuse it only for the
  same repository ID and name, branch, index schema, board ID, registered path and registered name.
  A document `304 Not Modified` at a changed head also requires an untagged Git metadata request for the
  registered path at that exact commit. The worker reuses the saved bytes only when the returned blob ID
  matches the raw Git blob ID it verified with the original download. The ID is for the stored file bytes,
  before the layout converts the file to the sync document. If the valid metadata names a different blob,
  the worker reads the board without a tag and verifies those bytes against that identity before reconciling.
  Missing or inconsistent proof leaves the saved snapshot and receipt untouched and clears both validators
  for the existing retry. Schema 3 always reads the board and verifies its sealed receipt files at the
  changed commit; a board ETag cannot validate any separate file.
  The document tag remains in memory, tied to the current local binding and applied snapshot. A failed check,
  changed binding, restart, publication attempt or verified response without a tag discards it.
  With local edits queued, the worker reconciles the snapshot with this installation's identity and receipts.
  Before sending a mutation, the layout rereads the registered board at the expected head and compares the
  full shared document and verified sealed receipts with the base used to replay the edits. A matching tag
  or identical receipt IDs alone do not authorize a write. A mismatch sends no mutation and keeps the edits
  queued. The next verified download can correct the local board even if an earlier `304` recorded the same
  head. Publishing an edit cannot recreate a missing registration. GitHub's
  `x-poll-interval` raises the next idle deadline above the selected preset. Errors back off exponentially from
  5 seconds up to a 5-minute cap, and a GitHub rate-limit deadline is persisted. Fast no-op checks never emit a
  transient `syncing` state: the spinner is armed after a short delay and cleared when the request finishes.
  `syncChanged` is emitted only on a meaningful transition (connected, paused, needs-attention, error, a pending
  count change, or a conflict count change), never on a fresh last-check timestamp.
- A head, ETag or document that disagrees for a moment just after our own commit or during a peer's publish is a
  read race, not an unsafe repository. The worker retries that read twice (250 ms, then 500 ms) with fresh ETags
  and keeps the delayed spinner off until the read succeeds, so a recovered race emits no status event at all and
  only moves the last-check
  time. Wrong repository IDs, non-private repositories, a missing branch or document, unsupported or corrupt
  documents, a binding mismatch and a race that survives both retries still report needs-attention once with the
  existing message. A failed publication is read back without either conditional tag, even if the branch head
  did not move. Only edits still pending after that read and reconciliation are eligible for a later publish.
- If the remote board exceeds the size limit, sync reports **Needs attention** with the size-limit message.
  This applies to normal reads, conditional downloads and the exact-commit metadata for a document `304`.
  A matching blob ID avoids decoding a board, and corrupt data or a binding mismatch still fails closed.
  It keeps the local edits queued and makes no publish attempt while the remote is over the limit. Checks retry
  automatically with the usual backoff, starting at 5 seconds. When a later remote revision validates, the
  worker reconciles it with the saved queue, publishes the remaining edits and clears the warning when it
  reports **Connected**.
- The Board shows one compact icon, not a status sentence: a muted GitHub mark when connected, paused or off; a
  spinner only while a request is really in flight; a warning mark plus a positive conflict count when someone is
  needed. Its tooltip and accessible name describe the state, and clicking it opens Settings → Kanban → GitHub
  Sync, where Sync now and conflict review live. Pending counts, last-check times and the cadence stay in Settings.
- GitHub cannot push to a computer, and Kanban runs no relay or webhook. Remote detection is therefore a cheap
  conditional check made by each computer; there is no instant notification from GitHub. The user sees only
  connected, syncing or attention on the Board.
- `syncStatus`, `syncInfo`, `syncPreview`, `syncBind`, `syncDisconnect`, `syncNow`, `syncReload`, and `syncConflicts`
  take the same selected-session route as board reads. Preview returns counts and connection metadata, not
  remote card or comment content, and writes neither to disk nor to GitHub; for an unbound project it also returns
  the `selection` list described below. The `sync*` methods never edit `sync.json`; only the owner-checked
  `settings*` methods write it.
  `syncChanged` reports status, while the existing `changed` event still refreshes boards on revision changes.
  Conflict review shows the retained and attempted values as text; Keep and Reapply use the normal versioned
  board edit route. Reapply is available for recoverable local operations only.

### Fresh moved-board Join

- **Join-only bootstrap.** A brand-new client with a paired moved-layout approval may bootstrap a Join before it
  has any saved binding. `moved-layout.json` and `moved-layout.lock.json` must both exist, agree exactly, be
  owner-only where the platform has file modes, and name the same project key, board ID, numeric repository ID,
  repository name, ordinary `main` and full migration commit. The fresh-client shape is strict: no saved
  connection, remote snapshot, accepted IDs, queue, conflict, recovery, quarantine, private backup, checkpoint,
  Undo, pending alias, cooldown, checkout, captured board, setup backup, send-through marker or installed
  identity; the receipt must be a well-formed op-ID array with no head and no IDs; the sequence must be
  untouched and the local board empty. A reconnect, a replacement or a legacy import is never a fresh Join.
  Owner settings must be `mode: "join"` with no pending `approval`; Seed, a pending setup approval, a paused
  owner and a project holding both a moved and a repository-local approval are refused. Preview pins the
  approved board ID (it never allocates one) and saving that config is the owner's explicit settings step;
  bind repeats the checks, re-reads the exact head and installs in one locked write. There is no implicit
  confirmation and no Seed alternative. A nested-layout refusal is not moved-layout authority: it is one
  clear message and never a reason to offer Seed.
- **Read-only transport handover.** Setup preview and bind run on `movedLayoutTransport` with
  `readOnly: true`: the approved scope and every verification are kept, but every commit is refused. The
  writable moved transport belongs to the worker and is used only after the binding is installed
  (`worker.reload()` then `worker.now()`). The bootstrap therefore installs a verified snapshot locally and can
  never publish or Seed. Reads are pinned to one exact head: repository metadata must match the approved
  numeric ID, private visibility and `main` as the default branch; the index and board are read at that
  commit; and the index entry must resolve the approved board ID. The latest commit's proof is cached
  because commit trees are immutable.
- **Separate read and write authorizers.** The wrapper takes a required write authorizer and an optional
  narrower read authorizer. Reads may use the fresh-Join check; a commit on a writable transport always runs
  the strict bound-client check as well (the saved binding and its identity, plus the owner settings read last
  so a pause vetoes publication). A read approval can never become a write approval, and a transport
  with no write authorizer refuses the commit instead of falling back to the read one. The worker
  transport is built with the bound authorizer for writes and the Join-aware check for reads; the setup
  transport is the read-only wrapper over the same pair.
- **Identity transaction and rollback.** A moved client reuses only its own saved identity. A fresh Join may
  create one new identity, chosen against every replica ID the shared board has already accepted. The
  transaction snapshots the identity file's exact bytes first, records whether the store created or replaced
  it, and on a failed install removes a file it created or restores the prior bytes of a file it replaced. It
  never removes a pre-existing identity, refuses an unreadable file, and a retry after rollback starts clean.
  Bind rolls back only when the install did not land: an unreadable store keeps the identity because the write
  may have succeeded, and a landed binding keeps it even when the reply is lost.
- **Ancestry floor.** The migration commit is a floor, not a pinned tree. Every read at another head proves
  that head descends from it; the migration commit's own tree is deliberately not re-read. `boards`,
  `receipts` and `board.json` must be proven absent at that exact head, by one complete root listing when the
  transport supports it and individually otherwise. A head that fails ancestry, root absence, index
  registration or the exact-commit read stops the bootstrap; nothing falls back to the repository root.

### Headless setup without the Settings page

The supported headless route applies the same validation and binding as the Settings page. Do not add a second
writer and do not edit board storage directly.

1. Write the owner settings file `<settings home>/sync.json` with one entry for the project key. An entry needs
   `version: 1`, `boardId`, `repo: { id, nameWithOwner }`, `branch`, `path` (default `board.json`), one preset
   `intervalMs`, `paused`, `replica: { name }` and `mode` (`"seed"` or `"join"`). The service rejects a wrong shape
   or an unsupported interval and stops network work; it never repairs an invalid file.
2. Call RPC `syncPreview` with the project's `sessionID`. It returns the exact branch `head`, local and remote
   counts, `private`, `writeAccess`, `localEmpty` and whether anything was quarantined. It writes to neither board.
   **To join one of several registered projects, choose it here or read the list from `syncLayout` first.**
   - `syncLayout` returns `projects[]` with `{ id, name, file, present, updatedAt }` — the same report that shows
     `index`, `registered`, `unregistered` and `problems`, with no network write.
   - `syncPreview` called with no draft returns `selection` for an unbound project: `{ required, reason,
     projects: [{ id, name, file, updatedAt }] }`. `required: true` means the repository already registers
     projects and a Seed would duplicate one; `required: false` states why a Seed is offered (absent or empty
     index). A corrupt index makes the call fail instead of returning an empty list.
   - Select by calling `syncPreview` with `draft: { repository, branch, boardId: <chosen id> }`. The reply has
     `remotePresent: true` and a `config.boardId` equal to the chosen project; save that config (step 1, `mode:
     "join"`) and bind. An ID that is not in the index is refused and names the registered projects. Calling
     `syncPreview` with a draft and no `boardId` never returns a Seed plan while projects are registered.
3. For Join over a non-empty local board, add `approval: { head, version }` from that preview. Join refuses to
   replace a non-empty board without it. Seed needs no approval, refuses when the remote document already exists,
   and requires reported write access. A Seed with no local binding also refuses while `boards/index.json` lists a
   project; join or select one instead.
4. Call RPC `syncBind` once. It backs up the original board, then seeds or joins. Its immediate reply can still be
   `needs-attention` until the worker's next tick; `connected` follows.
5. Use `syncStatus`, `syncNow`, `syncConflicts` and `syncDisconnect` with the same selected-session input.
   `syncReload` rereads the settings file. The `sync*` methods never write `sync.json`; step 1 can also go through
   the owner-checked `settingsWrite` method, which applies the Settings page's validation.

The recorded proof reloaded the project location (`POST /api/location/reload`), confirmed `opencode-kanban: active`
in `GET /api/plugin`, then previewed and bound; the joining profile ended `connected` with the owner's counts. See
[G5 evidence](planning/operations/ws-kanban-github-sync-g5-20261127.md) and
[G6 evidence](planning/operations/ws-kanban-github-sync-g6-20261127.md).

### Private GitHub transport

- The adapter accepts a pinned numeric GitHub repository ID and its exact canonical `owner/name`. It checks
  that the repository is private and that the reply did not report a redirect. Writes recheck identity and
  privacy and target the verified branch's GitHub ID with the expected head commit. Do not make a populated
  sync repository public: a client privacy check cannot undo an administrator's visibility change.
- A read uses an exact commit ID, never a moving branch name in the file request. It checks the raw file
  against GitHub's reported blob ID (the fingerprint of the file bytes). If valid metadata for that path
  identifies different bytes, it discards the raw response and fetches the named Git blob from the same
  private repository. The decoded bytes must match the declared size and fingerprint and be valid UTF-8.
  The rejected response's ETag is not kept. The document size limit is unchanged; only the base64 response
  envelope gets extra room. `commit` in the result is the branch commit; `blob` is the file fingerprint.
  The GitHub CLI's final `304 Not Modified` is accepted only for a conditional request, even if the CLI
  exits nonzero to report it. A preceding redirect still fails the request.
  The worker must use `assertDescendant` with its last good
  commit before accepting a new head; a missing branch, missing file or rewritten history is not a seed.
- The default file is `board.json`. Schema 2 contains the shared board, up to 2,000 exact accepted operation IDs
  per replica in `{ ids: [...] }`, and the latest 100 conflicts in acceptance order. IDs are never inferred
  from sequence alone or compacted. If a publish would cross the cap, status reports that the receipt window
  is full (`receipt_window_full`) and the queued edits remain local. Schema 1 and schema 2 files with a sequence floor are unsupported.
  Test connection, bind and sync say to update the plugin on every computer and report that nothing was published.
  Updating the plugin does not migrate or overwrite an older file. The whole file
  is capped at 8 MiB (`MAX_REMOTE_BYTES`; `BOARD_FILE_MAX` is the same value, and one commit may carry 12 MiB so the
  index and sealed receipt epochs fit beside it). Those numbers keep the raw text inside GitHub's practical
  `createCommitOnBranch` request size once base64-expanded. A document over the cap is reported as `oversize`
  ("larger than the sync size limit"), never as a generic unsafe repository. Encoding is deterministic and
  preserves column order; timestamps never choose the
  winner. Validate received bytes against the bound board ID before using them. On a timeout or head conflict,
  read back instead of resending blindly; a receipt already covering the queue causes no second write.
  The worker sends batches of no more than 50 operations (`PUBLISH_BATCH`) so a single commit cannot trim conflicts
  created in that same commit before read-back; the 100-conflict cap is separate. Later commits can still age conflicts
  out of the current file.
- Install `gh` on the server's executable search path and sign in there. The adapter defaults to the signed-in
  helper. An optional service environment variable, `OPENCODE_KANBAN_GITHUB_TOKEN`, is passed as `GH_TOKEN`
  only to the `gh` child. It is not a setting, command argument or stored value. The child has no shell or
  interactive prompt. Raw command diagnostics are kept in bounded memory and not returned. The read-only
  connection test reports write permission only when the GitHub repository API reports it; it never proves
  that branch protection will allow a commit.
- `gh` from PATH is always tried first. On Linux ARM64 only, one fallback is allowed after that spawn itself
  reports `ENOENT`: the official GitHub CLI 2.107.0 binary at
  `~/.config/opencode/verified-tools/gh-2.107.0-linux-arm64/bin/gh`. The location is fixed and derived only
  from the OS home directory (`os.homedir()`); there is no dedicated environment override, and no project,
  caller or credential selects it. This is opt-in: nothing downloads, installs or updates it (the release
  updater runs on the GUI client, not this headless server), and it is used only when the owner has
  deliberately staged that exact binary there.
  Before the first use, and again whenever its metadata changes, the plugin verifies the exact SHA-256
  `5570224fa0dd3c12f2a4cd32118d5321674f4418c618c2438881a1154bf7bcb4` and size 38,731,936 bytes, that it is a
  regular non-symlink file owned by the invoking user with no group or other write permission and an owner
  execute bit, and that every directory from the home directory down is a real, non-symlink directory with
  the same owner and no group or other write permission. Any mismatch fails closed: the path is never
  executed and the ordinary generic GitHub error is reported. A verified identity is cached in memory by
  inode metadata, so the 39 MB file is hashed once while unchanged rather than on every request. A timeout
  bounds the whole request, not an in-progress hash read: if the deadline expires while the file is being
  hashed, the read is not cancelled; its result is not used for that request and no fallback is launched,
  though the verification cache may still be updated for a later request.
  Verification and launch are separate steps, so a same-user process could still replace the file between
  them; the exact pin, the absence of group or other write permission, and the protected chain reduce that
  to a residual race that is accepted, not eliminated. The fallback child is launched exactly like the PATH helper, with the same
  stdin, hidden window, output caps, abort signal, timeout and error mapping, and it is attempted at most
  once. To remove it, delete the `verified-tools/gh-2.107.0-linux-arm64` directory; PATH `gh` is unaffected.
- No worker, settings, connection or deployment is enabled by this adapter alone. The fault suite uses
  scripted replies. Repeat the checks with the installed helper and the exact approved private target before
  any real board data is sent.

### Multi-project repository layout

The shared repository holds every project on one branch instead of one `board.json` per branch.

- `boards/index.json` is the only directory a reader consults. It is `{ schema: 2, updatedAt, projects,
  archived, retired }`. Each project entry is `{ id, name, file }`, so a reader resolves by project ID or by name
  without guessing. `archived` keeps `{ id, name, file, archive, archivedAt }`; `retired` lists files a slug
  migration left behind.
- `boards/<slug>.json` holds one project. The slug is lowercase, hyphenated and derived from the project name;
  accents are folded and anything else becomes `-`. Empty or symbol-only names become `project`. `index` and
  `archive` are reserved, so a project named Index gets `index-2`.
- **Collisions never overwrite.** The first project keeps the plain slug; later ones get `-2`, `-3`, … Archived
  and retired slugs stay taken, so an old link can never resolve to a different project.
- **Renames keep the slug.** `rename` updates the index name and the board document's `projectName` in one commit
  and leaves the file where it is. Only an explicit `migrateSlug` moves a file; the old file is left in place and
  added to `retired`.
- **Each file is schema 2** and carries `projectId`, `projectName`, `version` (the publish revision),
  `updatedAt`, `boardId`, `board`, `accepted` and `conflicts`. The shareable part is exactly the old wire document,
  so every existing document, receipt and conflict check still applies.
- **Deletion archives.** `archive` copies the board to `boards/archive/<slug>-<stamp>.json` and moves the index
  entry to `archived`; the original file and its Git history stay. Deleting instead would destroy the shared task
  history that the repository exists for, and Git history is not a reader's recovery path. An archived ID cannot
  be registered again; a new project with the same name gets the next slug.
- **Conflict rule: refuse.** Every write carries the branch head it read (`expectedHead`, enforced by GitHub's
  `createCommitOnBranch`) and the document `version`. If either moved, the write throws `version_conflict`,
  nothing is overwritten, and the codec re-reads. There is no blind last-writer-wins. Index plus board are one
  atomic commit, so a reader never sees an index entry whose file is missing. When an active receipt window
  would overflow, the same commit writes the new sealed segment, its hash in the schema-3 index, and the
  reduced active set. Readers verify all segments at the exact commit before replay; older readers refuse
  the schema-3 index. See [sealed receipt epochs](SYNC-MIGRATION.md#sealed-receipt-epochs).
- **Migration is explicit.** A branch that still holds the old `board.json` is reported as `legacy_layout` on
  read; the library never imports or overwrites it. `migrateLegacy` copies the old document to the new layout on
  the target branch, leaves the old branch untouched, and is idempotent.
- **Credentials.** The library uses the existing `GitHubTransport`, so the `gh` sign-in and the optional
  `OPENCODE_KANBAN_GITHUB_TOKEN` path are unchanged. No token is written to the repository.

`src/sync/layout.ts` holds the pure slug/index rules. `src/sync/library.ts` holds the codec and the repository
operations (`create`, `read`, `publish`, `rename`, `migrateSlug`, `archive`, `migrateLegacy`, `verify`). A caller that
supplies the repository's default branch is refused if it names any other branch. `GitHubTransport.commit` accepts up
to 64 file additions in one atomic commit.

`src/sync/layout-remote.ts` is the adapter that connects them to the code that actually syncs.
`layoutTransport()` presents one project's `boards/<slug>.json` as the same wire document the worker and binding
already understand and turns every write into the atomic index-plus-file commit; its `layoutStatus()` is the
read-only report behind the layout view, and `catalog()` is the read-only project list (with each board file's
`updatedAt`) the selection flow uses. `catalog()` distinguishes `absent`, `empty`, `listed`, `legacy` and
`unreadable`: a corrupt index is never presented as an empty one, so a caller cannot accidentally Seed beside
projects it failed to read. The wired path is shipped, not pending: `worker.ts` builds its remote from
`layoutTransport` and every read and write below that point resolves the project's file through `boards/index.json`
at the exact head; `bind.ts` seeds through it (a Seed is the one write allowed to register a project, and only
when no registered project was found); `server.ts`
registers, renames, archives, migrates and reports through `boardLibrary`; `rpc.ts` exposes the read-only `syncLayout`
view. A project's board ID is the identity throughout — it is the index entry's `id` and the wire document's
`boardId`, so a read cannot land on another project's file.

**A root Seed or registration is refused beside a nested layout.** A missing root index is not proof
that the repository is empty: at the same head a layout may already be published under the fixed
`.kanban/` namespace by an approved checkout (on `kanban/data`) or a moved registration (on `main`).
`src/sync/nested-layout.ts` is the shared guard. For an ordinary unscoped transport it reads
`.kanban/boards/index.json` and `.kanban/board.json` at the exact head; a hit throws `NestedLayoutError`,
which names the path or paths and says to Join the existing project in GitHub Sync settings instead of
creating a new board at the repository root. The exact-commit reads are authoritative.
`GitHubTransport.list` is optional and read-only, and it is not verify/status-only: the guard also uses
it, strictly as cross-check evidence. It asks for GitHub's object media type, which answers a directory
as `{ type: "dir", entries: [...] }`; a bare array is also accepted and anything else fails closed
(`tests/github_list_shape.test.ts` drives the real transport with that shape). A malformed or truncated listing fails closed; a marker the
listing names can never be turned into absent by a missing or inconsistent read; and both exact reads
run even when the listing looks empty. Approved scoped and moved wrappers are classified first and
their repository and branch verified, so they are never asked for `.kanban/.kanban/...` and their own
scope, branch and moved-snapshot guards are unchanged. `layoutTransport` refuses before `catalog()`
can report `absent` or a root read or write proceeds; `boardLibrary.create` and `migrateLegacy` refuse
before a commit; `migrateLegacyQueue` (the offline/operator migration) refuses before any plan, backup
or write. A nested layout at another head does not refuse the current head, and a genuine root legacy
board is still reported as `legacy_layout`, never mistaken for a nested layout.

The single-file route is not merely unused: it is asserted unreachable. `tests/layout_wiring.test.ts` wires a
server-entry-point round trip to a repository whose `commit` throws
`the old single-file publish reached the wired transport` when a commit arrives with the old `path`/`text` shape
instead of the layout's file list. A regression that sends the worker or binding back to `board.json` therefore fails
a test rather than quietly writing the old document, and the same round trip asserts that `board.json` is never
created. The library's snapshot-only `migrateLegacy` leaves the old file in place. For a bound default-branch
board with a pending local queue, use the [queue-aware migration runbook](SYNC-MIGRATION.md). It keeps the
original file on a backup branch and retires the old path in the same commit as the new layout.

### Agent lookup storage parity

Historical investigation (2026-11-23), before the server-owned board migration above:

**OpenCode Desktop 2.4.1: the window and server stores are separate.** The panel opens `board` with
`{ server: session.server.id, directory }` from `projectLocation()` and reads `{ doc: string }` through
`boardHandle().read()`. The installed renderer resolves this to the `state` table in the Electron
user-data database `drafts.sqlite`:

- `key`: `workspace:plugin.opencode-kanban.board`
- `name`: `opencode.workspace.<prefix>.<hash>.dat`, derived from the base64url-encoded project directory.
  The local server uses the directory alone; other servers prepend their resolved storage scope and a NUL
  separator. The filename prefix is the first 12 characters with unsafe filename characters replaced by
  `-`, and the hash is unsigned FNV-1a over the scope string, rendered in base 36. This derivation was
  observed on Desktop 2.4.1 and was not verified against the host source.

This is a private persistence layout, not a plugin API. Two existing rows were read with a read-only
connection and decoded by the panel's `boardHandle()`; both decoded, with 4 columns and 5 or 1 cards
respectively. No card content was logged. The shared server's own `opencode.db` `kv` table, the one used
by server plugin storage, held 78 rows, and none carried the plugin prefix
`plugin:006f00700065006e0063006f00640065002d006b0061006e00620061006e:` (the plugin id is stored as
UTF-16 hex for `opencode-kanban`). A search for the plain text `kanban` cannot match such a key, so it is
not evidence either way.

To reproduce the server-side result, load the following as the only plugin in a disposable OpenCode
2.4.1 `serve` instance with separate config and database paths. Request `GET /api/plugin` for the
disposable project to initialize its plugins, then read the probe output. Do not run the control write
against a shared server.

```ts
export default {
  id: "opencode-kanban",
  async setup(ctx) {
    const keys = ["board", "plugin.opencode-kanban.board", "workspace:plugin.opencode-kanban.board"]
    const present = await Promise.all(keys.map(async (key) => (await ctx.storage.get(key)) !== undefined))
    const { entries } = await ctx.storage.scan({ prefix: "", limit: 10 })
    await ctx.storage.set("k1-probe-control", { fixture: true }) // isolated non-board control
    console.log({ present, entries: entries.length, control: await ctx.storage.get("k1-probe-control") })
  },
}
```

The snippet reads `board` and its GUI key variants; during the probe the same `get` was also tried with
the observed namespace/key pairs. All of those reads were absent. The scan returned no entries, and the
control round-tripped in the disposable server's `kv` table as
`plugin:006f00700065006e0063006f00640065002d006b0061006e00620061006e:k1-probe-control`.
The installed SDK's `dist/promise/storage.d.ts` exposes `get(key)` and `scan({ prefix, ... })`, not the
`{ server, directory }` scope in `dist/gui/host-apis.d.ts`. The host OpenAPI exposes no Desktop storage
endpoint. [Plugin RPC](https://opencode.ai/docs/build/plugins/rpc) runs handlers on the server, not in the
Desktop window; Desktop IPC goes between the window and Electron main, not the server plugin.

No supported server-to-Desktop read was found. K1 did not ship a bridge or tools. B1 instead routes the
window to the server-owned board and only uses the separate old store as a migration source.

## Ordering

Each card has a fractional string `rank` (base 36) within its column.

- **A move rewrites only the moved card's rank**, using `rankBetween(prev, next)`.
- **Colliding ranks trigger a rebalance.** The column is respaced evenly (`spreadRanks`), then the move is retried.
- **Sort order** is `rank`, then `createdAt`.

## Drag and drop

The Psychoscript GUI uses the host drag primitives: cards are `ui.dragItem({ group: "opencode-kanban.card", data: cardId })`
and columns/board ends are `ui.dropZone({ group, onDragOver, onDrop })`. `gui/lib/board-layout.js` computes where each
card is drawn (`layoutBoard`) and `dropTarget`/`dropMove` resolve a hovered target to a concrete `move` op, mapping
through `resolveDrop`/`laneIndexToColumnIndex` with swimlanes. The dragged card dims and leaves its slot while dragging;
a 2px focus-colour indicator line marks the insertion point. Keyboard alternatives are the card menu (Move to, Move up,
Move down), Alt+Arrow (`keyboardMove`), and Enter to open. The legacy Pointer Events/DOM implementation was retired
with the SolidJS view; `src/dnd.ts` keeps the pure drop/keyboard logic and its tests.

## Sessions

"Start session" runs these steps:

1. The detail's Sessions section, its card actions and the card menu open the one `start` dialog (`gui/lib/start-dialog.js`,
   registered in `init.js`). Its initial choices come from the server RPC `sessionChoices({ sessionID })` in the calling
   chat's directory: visible primary agents, enabled chat models with their effort variants (the host's implicit
   `default` effort filtered out) and the host default model, plus whether the host has a `goal` command.
2. The dialog shows the editable prompt (title, then description) and the picks. Untouched defaults are display-only;
   a chosen agent/model/effort is sent as `startSession({ sessionID, title, text, goal, agent?, model? })`. With
   **Start with goal**, the server runs the `goal` command instead of `session.prompt` and reports `goalError` if it
   fails. `cardGoal` in `src/goal-text.ts` names the card ID and shares its rules with `/kanban_goal`; the switch is
   always drawn, and says why it cannot be used when the chosen server cannot run a goal. On another node the goal is the prompt
   itself (`targetStart` with `goal: true`), since that agent cannot read this board's card. The host limit is 4000 characters. The
   goal never copies the card description or the title-and-description prompt; only the differing middle of an edit is
   inlined (a common prefix or suffix counts as the card's text only when it is at least eight characters long), so
   appending, prepending or editing inside the description carries just the owner's text, and a one-letter card title
   cannot eat the first letter of a replaced prompt. `cardGoalPreview` clamps the result to the limit and reports the
   projected/raw length and overflow; the dialog shows the meter and **Reference the card instead**, and New card warns
   when a long title leaves little room.
3. The server creates the chat in the caller's directory (`startSession`); the window links it to the card with
   `linkSession` (server `local` for this window's own server, legacy `sidecar` links normalized), opens its tab
   (`Tabs.Open`), and shows a toast. A lost link acknowledgement is verified/retried without duplicating the chat; a
   failed goal is reported even when linking also fails.
4. With Swarm's contract active, **Run on** and **Project on node** target another node/project: the window calls the
   target's `targetChoices`/`targetStart` through that server's location (a goal goes there as the prompt), opens a draft when that
   project has no Kanban (`Layout.OpenDraft`), and otherwise links the new chat with the node's server key and asks
   Swarm to follow it. A draft cannot be linked to the card.

The legacy client-side model/config reads and the 2.5 `session.prompt` path were replaced by the server RPCs and the
interface above; the server `sessionChoices` rules are tested in `tests/session_start.test.ts`, the dialog in
`tests/gui_start.test.mjs`.
## Panel layout

The Board panel receives its width from the host (`props.width`) and derives a layout mode with `panelMode(width)` in
`src/ui/responsive.ts` (compiled into `gui/lib/core.js`). The old DOM ResizeObserver shell (`src/ui/layout.tsx`) was
retired with the legacy GUI. Breakpoints:

| Content width | Layout |
|---|---|
| every width | One header row (`panel.js` `header`) and one toolbar row (`toolbar.js`), with the same controls |
| below 400px | The **All boards** tab reads **All** (`shortTabs`), so four tabs and the tools fit |
| below 560px | Board status columns become one full-width vertical stack (`stackBoard`); drag/drop still works per column; a column with no shown cards is one line |
| below 740px | The search field folds into an icon (`stackToolbar`) and opens in place of the views |

One style per kind of control (owner, 2026-12-22): every action is a small `ghost-muted` icon button that names itself
on hover, a count sits beside its icon, and New card is the only filled button. Rare actions are named in menus: More
(Find card, Hooks, Board settings) and View options (group by, compact cards, bulk edit). `tests/gui_views.test.mjs`
"two rows at every width" fails when a row may wrap, a control takes another style or becomes unreachable; that the rows fit is
checked in the captures. The views are an underline tab strip across the whole row, with the tools pinned over its free
end, so the strip's base line runs to the edge.

At 560px and wider the board keeps the horizontal kanban grid with horizontal scrolling; `boardMinWidth` in
`src/ui/responsive.ts` gives each column a 240px minimum plus 16px gaps (1008px for four columns) so long titles wrap
inside their column instead of inflating it. The views use 2.6 `ui.*` containers with wrapping rows; long card and
column titles set `wrap`/`shrink`. The topbar Board button shows only its icon and optional
positive count. Width behaviour is tested in `tests/gui_views.test.mjs` and `tests/gui_detail.test.mjs`, and
visually in the K9 off-screen captures (`narrow`, `wide`, `settingsnarrow`, `detailnarrow`).
## Optional Swarm integration

Kanban consumes `opencode-swarm.nodes` contract version 2 through `gui/lib/swarm.js` (live and event forms) and
exposes the Swarm controls only while Swarm is active on that contract; with Swarm absent, inactive or another
version they stay hidden (`tests/gui_swarm.test.mjs`). Boards are stored on the
server that owns the selected session. A Swarm project needs an existing
session to open its board; Kanban never creates a session just to find a board.
Panels update Kanban's global overview index when accepting a board revision. Open
counts include all non-done cards; in-progress counts exclude the first
non-done column. The overview lists projects from Swarm and summaries from
this manager, not from other managers’ storage.

The card’s board and the new chat’s destination are independent. Use the
chosen server client to start the chat, then update the original board
through RPC and persist the destination server with the session ID. The optional
status view reads the linked session through Swarm without moving the card.

## Edits show before the server answers (card 11, vf-11)

The owner saw card moves take seconds to respond. The legacy controller was pessimistic, changing the board on screen
only after the server mutate returned. The 2.6 Psychoscript GUI implements the same optimistic display in
`gui/lib/session.js`:

- An edit that changes cards in place (`move`, `bulk`, `update`) is added to an optimistic list when committed. The
  panel draws `session.board()` = `displayedBoard()`: the server-confirmed board with the optimistic edits applied in
  order through the compiled core (`moveCard`, `updateCard`, `notifyForChange`, `bulkMove`/`bulkSet`). `session.confirmedBoard()`
  exposes only server-confirmed cards (the detail form uses it so its own in-flight save is not a false conflict).
- The queue sends each mutate with the version of the server-confirmed board; summaries, versions and accepted
  events use the decoded server board only. A stale optimistic entry is removed after success (server board adopted
  first, so nothing jumps back) and after failure (screen rolls back, toast explains, board is re-read).
- `session.saving(cardId)` is true while an edit to that card is shown but not yet confirmed; the card view dims it
  (opacity 0.72) and appends "Saving." to its accessible label. A create waits for the server (which mints its id),
  and Undo waits too because it must match the version first.
- A server status refusal reads as a sentence (`The server refused the change (HTTP 503). The board shows what was
  last saved.`) via `saveFailureText`; board_error reasons keep their own wording.

Tests: `tests/gui_views.test.mjs` (optimistic display and saving marks, refusal rollback, ordered queued edits, slow
catch-up/foreign reply handling), `tests/gui_detail.test.mjs` (typing during a save, `confirmedBoard` conflict).

## Hook management (VF-13)

`src/hook-discovery.ts` copies the request tool map for Build only. It never
changes tool registration or grants. See [controls](HOOKS.md#controls).

`src/hooks-tools.ts` registers eight tools through the same session and
permission wrapper as board edits. Each operation checks its own
`kanban.hooks_*` permission and the project identity. `hooks_list` returns
the shared revision. Pass that revision to `hooks_create`, `hooks_update`,
`hooks_enable` or `hooks_delete`; refresh after a conflict. Editing a
definition cannot grant an action permission or replace a starter agent.

`hooks_get` returns a single definition. `hooks_test` checks a supplied
transition and the card in its destination column for Card moved (as the
committed hook sees it), reporting missing grants without taking actions. It
does not predict an agent's response. `hooks_runs` reads
recorded history newest first (default 30, maximum 200). Neither read
recovers interrupted runs or drains queued events.
