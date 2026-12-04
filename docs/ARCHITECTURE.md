# Architecture

## Halves

- **Window half:** `src/gui.tsx` is built to `dist/gui-experimental.cjs`. It is SolidJS and registers:
  - a side-region `Panel` (`opencode-kanban:main`);
  - the `session.panel` `+`-menu item;
  - four `Command`s: open, find, `/card` and `/card-open`;
  - the `session.header` and `session.location.menu` slots.
- **Server half:** `src/index.ts` owns the boards and registers the `opencode-kanban.server` RPC and direct
  `kanban` agent tools. The panel uses the session's server client and needs this half to read or write a board.
  It also registers the server-side slash command `/kanban_goal` (`src/goal-command.ts`) through the host's
  `command.transform`, which sends the goal prompt to the current session. A host without that domain skips only
  this command.

## Modules

| Module | Role | Host-free |
|---|---|---|
| `src/model.ts` | Board document types, Ingenium defaults, `migrate()`, `decodeBoard()` / `encodeBoard()` | yes |
| `src/board.ts` | Pure operations: ranks, cards, moves, bulk, search / filters / swimlanes, WIP, columns, custom fields + formula, comments + reactions, links, hierarchy, list sort, time-pie geometry | yes |
| `src/dnd.ts` | Drag threshold, drop index, drop → move, swimlane index mapping, keyboard moves | yes |
| `src/notifications.ts`, `src/mentions.ts`, `src/quickfind.ts`, `src/timeline.ts` | Notifications, @mentions, quick find, timeline geometry | yes |
| `src/store.ts`, `src/board-client.ts` | Legacy storage schema, project location, read-only migration flow, preferences | yes |
| `src/server-store.ts`, `src/server-board.ts`, `src/board-ops.ts` | Versioned board persistence, project identity, notifications, and dispatch into pure board operations | yes |
| `src/sync/config.ts`, `projection.ts`, `changes.ts`, `local.ts` | Explicit binding validation, shareable data projection, guarded changes and local attribution restoration | yes |
| `src/index.ts`, `src/rpc.ts`, `src/tools.ts` | Host registration, RPC schemas, permission-aware agent tools | no |
| `src/sync.ts` | Cross-window preferences and board-summary sync over a `BroadcastChannel` (not board documents) | yes |
| `src/ui/*.tsx` | Solid views using host `ctx.ui` components and `--v2-*` tokens | no |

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
  or `doc: null`. `mutate` takes an operation with the expected version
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
- **The canonical directory is also a project identity.** The host can hold more than one project row for one
  directory (its `project` table has no unique worktree key; observed three ids for `demo-board`). A chat whose id
  differs from the instance's is therefore accepted when `sameDirectory()` says both name one canonical directory;
  the board still keys and stores under the **chat's** verified id, never the instance's, so the two ids keep separate
  keyspaces. A different directory is never accepted through this path. A same-id session in a different directory
  remains the documented worktree rule: one project, several directories, one board. The diagnostic lists the host's
  project rows so a duplicate id is named as the host data problem it is, not as a comparison guess.
- **Migration.** On open, an absent or unmarked server board triggers a read of the old `{ server, directory }`
  Desktop store. If the old board has cards, `upload` installs the whole document only when the server key is
  absent. Otherwise, `importLegacy` adds only cards with new IDs and returns `{ imported, doc, version }`.
  Imported cards use an existing column by ID, then by name; a known legacy column is appended only if an
  imported card needs it and its ID is absent. Cards with no matching legacy column use the first non-done
  server column. The merge leaves server cards and other collections intact. Both paths set `legacyImported`
  with the write; later opens skip the legacy store. The old copy is neither updated nor deleted.
- **Optimistic writes and events.** The SDK supplies `get`/`set`, not compare-and-swap. Writes, uploads and
  legacy merges serialize within the server process. A stale panel write fails and re-reads instead
  of overwriting; tools retry a limited number of conflicts. Each successful write, upload or merge emits
  `changed { projectID, version }`. Open panels listen for their server's matching project ID and re-read;
  older revisions are ignored. RPC events are live-only, not replayed across disconnects.
- **Permissions and identity.** Direct tools derive the project and author from the host's calling session
  and assert their own `kanban.<tool>` action on `project:<id>` before storage access. Panel RPC runs on the
  authenticated host client and the SDK does not expose transport caller session identity to handlers; the
  supplied session ID selects a session, not a caller identity. Agent comments record the host tool context's
  exact `sessionID`. Agent moves into Review or Done require a marked delivery comment with a path or URL from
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
  invalid identity contents fail fast.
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
  worker until the last scope closes. On reload an already-submitted request drains before a replacement can
  start. A GitHub rate-limit deadline is saved with the bound board under its storage lock, even if the last
  location has already closed. Reopening, resuming and Sync now honor the saved deadline. The documented host
  scope drives cleanup; activation for locations the installed host has never initialized is not assumed.
- Desktop main is the private settings writer for the built-in server, through the `opencode-kanban.settings` IPC
  in `src/gui/settings-ipc.ts`. It resolves the submitted session using
  the host-owned local endpoint and rejects a project mismatch. The renderer only receives a display name from
  the writer; every board and sync read stays on the server. The renderer keeps no board or settings copy, and the
  panel gets status and non-secret settings through the selected-project service. The bridge accepts no
  supplied filename or token. It atomically replaces the fixed settings file and saves revision-labelled backups
  under `backups/` (8 MiB per document, `0600` where the platform supports file modes). Do not share
  `OPENCODE_KANBAN_HOME` between independent replicas.
- The Settings project picker is built from `ctx.sessions.list()`: one entry per distinct project location among the
  sessions currently open as tabs, and sessions the host reports as pending are skipped. A project with no open
  session tab is not offered in the picker; the Board shortcut passes its own target without it. Choose the project
  while its tab is open, and keep it open through Seed or Join.
- A picker label displays the host's server **name**, but that name is not the identity used by RPC calls. The
  built-in server can display a device name; its id is `sidecar`. Every scope handed to RPC and the
  main-process owner check in `src/gui/main.ts` use the id, and that check rejects any other id before it reads
  settings. Settings and RPC code must use `sidecar`, never the display name.
- The owner write gate returns a record, not a thrown error: `opencode-kanban.settings` `access` answers `owner` or a
  reason code (`not-sidecar`, `no-endpoint`, `not-same-machine`, `endpoint-id`, `session-refused`, `session-mismatch`,
  `project-mismatch`, `aborted`) with the failing check and the compared values. Main also writes that record at
  `debug` level to the desktop log; endpoint headers, passwords and tokens are never read into it, and the endpoint is
  named by host and port only. The page separates "this Desktop profile cannot change this project's sync settings"
  from "the desktop host refused the ownership check", says that the board, sync status and conflict review still work,
  hides the owner controls, and offers **Check again**. This replaces the opaque
  `[plugin] opencode-kanban [object DOMException]` trace and the old generic `Read-only here.` sentence. An isolated
  profile can still be read-only, but it now says which check failed instead of presenting an editable-looking page
  that silently refuses. A normal owner profile takes the same path and shows the same controls as before.
- A new file entry defaults to Join and does not start networking on its own. `syncBind` rereads the entry,
  validates the private repository, uses an exact branch head, and backs up the original board before changing it.
  Seed verifies the document is absent and requires reported write access. Join downloads without publishing.
  **A Seed never creates a duplicate beside a registered project.** When a project has no local binding and
  `boards/index.json` lists projects, preview reports `selection` — each project's name, ID, file and the board
  file's `updatedAt` — and `required: true`; the Settings page offers a project picker instead of Seed, and bind
  refuses a Seed with a message naming the registered projects. Choosing one runs preview again with the chosen
  board ID, so the config that is saved carries it, and the Join binds to that project's board without writing to
  the repository. A board ID already saved in owner settings is used silently, exactly as before: no picker, no
  extra reads. An absent or empty index keeps today's Seed behaviour and preview states why in `selection.reason`;
  a corrupt or unreadable index refuses instead, because it may name the owner's projects. Adding a genuinely new
  project to a populated repository is the explicit `register` entry point, never an automatic Seed.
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
  A stale head or lost reply triggers read-back of the remote receipts. The worker retries only still-pending IDs.
- The watcher sends conditional requests: `If-None-Match` with the last branch-head and document ETags. GitHub
  answers `304 Not Modified` when neither representation changed; that answer is not decoded, does not write the
  store, and emits no status event. A head or document ETag change is the only pull trigger. GitHub's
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
  existing message. Publishing is never retried, so an accepted commit cannot be duplicated; a lost reply is
  still read back and reconciled before any resend.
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
  the `selection` list described below. RPC never edits `sync.json`.
  `syncChanged` reports status, while the existing `changed` event still refreshes boards on revision changes.
  Conflict review shows the retained and attempted values as text; Keep and Reapply use the normal versioned
  board edit route. Reapply is available for recoverable local operations only.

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
   `syncReload` rereads the settings file. RPC never writes `sync.json`.

The recorded proof reloaded the project location (`POST /api/location/reload`), confirmed `opencode-kanban: active`
in `GET /api/plugin`, then previewed and bound; the joining profile ended `connected` with the owner's counts. See
G5 evidence and
G6 evidence.

### Private GitHub transport

- The adapter accepts a pinned numeric GitHub repository ID and its exact canonical `owner/name`. It checks
  that the repository is private and that the reply did not report a redirect. Writes recheck identity and
  privacy and target the verified branch's GitHub ID with the expected head commit. Do not make a populated
  sync repository public: a client privacy check cannot undo an administrator's visibility change.
- A read uses an exact commit ID, never a moving branch name in the file request. It checks the raw file
  against GitHub's reported blob ID (the fingerprint of the file bytes). `commit` in the result is the
  branch commit; `blob` is the file fingerprint. The worker must use `assertDescendant` with its last good
  commit before accepting a new head; a missing branch, missing file or rewritten history is not a seed.
- The default file is `board.json`. Schema 2 contains the shared board, up to 2,000 exact accepted operation IDs
  per replica in `{ ids: [...] }`, and the latest 100 conflicts in acceptance order. IDs are never inferred
  from sequence alone or compacted. If a publish would cross the cap, status reports that the receipt window
  is full (`receipt_window_full`) and the queued edits remain local. Schema 1 and schema 2 files with a sequence floor are unsupported.
  Test connection, bind and sync say to update the plugin on every computer and report that nothing was published.
  Updating the plugin does not migrate or overwrite an older file. The whole file
  is capped at 2 MiB. Encoding is deterministic and preserves column order; timestamps never choose the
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

Drag and drop is built on Pointer Events, with no library.

1. **Press.** A press on a card arms a drag.
2. **Drag.** After 8px of travel, a floating overlay follows the pointer.
3. **Target.** `document.elementFromPoint` finds the column (`data-kb-column`, `data-kb-lane`). `dropIndex()`
   then uses card midpoints to find the slot, and a 2px focus-colour line marks it.
4. **Drop.** Releasing the pointer resolves the move (`resolveDrop`, `laneIndexToColumnIndex` with swimlanes) and
   commits it with Undo.

Escape cancels a drag. The keyboard alternatives are the card menu and Alt+Arrow (`keyboardMove`).

## Sessions

"Start session" runs these steps:

1. A dialog shows the editable prompt (title, then description) and the target project's agents and chat models.
   Changing the target reloads both lists and resets the picks. A list that fails leaves its default.
   Models use the host's searchable `dialogs.select`, with the chat picker's order copied from Desktop 2.4.3. The app keeps
   favorites, recents and model visibility in its own store with no plugin API, so every enabled chat model is listed.
2. `server.client.session.create({ title, location: { directory }, agent?, model? })`; defaults send neither field.
3. `session.prompt({ sessionID, text })`. With **Start with goal**, `session.command({ sessionID, name: "goal", text })`
   instead: `cardGoal` in `src/goal-text.ts` names the card ID and shares its rules with `/kanban_goal`. It is offered only
   when the server lists a `goal` command, and only on the board's own server. The host limit is 4000 characters.
4. `linkSession` records `{ sessionID, server, title, createdAt }` on the card and logs `session_started`.
5. `ctx.tabs.open({ server, id }, { focus: true })`.

The fallback is `ctx.layout.draft(...)`, which cannot be linked to the card.

## Panel layout

The side panel is resizable, so the shell responds to the panel's own content width, not the window
viewport. `src/ui/layout.tsx` observes the panel root with `ResizeObserver` and also re-measures on a window
resize, then gives `HeaderBar`, `TabStrip` and `BoardView` the measured width. The breakpoints live in
`src/ui/responsive.ts`:

| Content width | Layout |
|---|---|
| below 430px | Header actions stack; the tab toolbar stacks; the search field takes a full row |
| below 560px | Board status columns become one full-width vertical stack; drag auto-scroll follows the stack |
| below 600px | Header actions get their own row so the title, project name and actions never overlap |
| below 740px | The tab toolbar moves under the tab row, keeping the 1px tab underline aligned |
| 740px and wider | The wide one-row header and tab strip |

At 560px and wider the board keeps the horizontal kanban grid with horizontal scrolling. Below it, each status
is a full-width column in a vertical stack, so every status stays reachable without a horizontal pan. Swimlane
groups repeat the stack per lane. The pointer drag still targets `data-kb-column`, and its edge auto-scroll now
moves vertically when stacked; Alt+Left/Right still moves to the previous/next status and Alt+Up/Down reorders
within the status.

The wide board list is `width: 100%` with `min-width: 240px × columns + 16px × gaps` (1008px for four columns).
That definite width stops a `1fr` track from resolving to a long card's max-content width: a long title wraps
inside its column, and the board only overflows horizontally when the panel is narrower than the intended
column minimums.

All wrappers use `flex-wrap`, so a host without `ResizeObserver` still wraps naturally instead of clipping.
Tab labels are `white-space: nowrap`; only the end control group wraps. The shared `HeaderBar` allows long
card titles and project metadata to wrap instead of truncating them, and the toolbar keeps a 120px minimum
search width before the full-row rule applies.

## Optional Swarm integration

Kanban defines a local token for `opencode-swarm.nodes` and exposes extra
controls only while protocol version 1 is active. Boards are stored on the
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
