# Testing

## Automated checks

Run these from `plugins/kanban`:

```powershell
npx --yes bun run verify           # build, all tests, typecheck, and design check
npx --yes bun test                 # unit tests: src/*.test.ts
npx --yes bun run typecheck        # tsc --noEmit
npx --yes bun run build            # dist/gui-experimental.cjs
node --check dist/gui-experimental.cjs
node scripts/verify-porting.mjs <veyra-monorepo checkout>   # PORTING.md blob SHAs
node scripts/design-check.mjs      # token / icon / pointer / uppercase / portability checks
```

| File | Covers |
|---|---|
| `src/model.test.ts` | Ingenium 020 defaults and the column-JSON round trip, snake_case import, priority normalization, corrupt and newer documents |
| `src/board.test.ts` | Ranks, cards, moves, `completedAt`, bulk actions, search and filters, swimlanes, WIP, columns, custom fields and formulas, comments, links, activity, sessions, time-pie geometry, list sort, presentation helpers |
| `src/dnd.test.ts` | Drag threshold, drop index, drop resolution, swimlane index mapping, keyboard moves |
| `src/parity.test.ts` | Hierarchy and cycle prevention, epic swimlane, timeline geometry and rows, quick find and highlighting, reactions, mentions, notifications |
| `src/store.test.ts` | Load gating, serialize/decode round trip, an unreadable value is never overwritten, project keys, preferences |
| `src/server-store.test.ts`, `src/tools.test.ts` | Server project isolation, optimistic revisions and events, one-time upload, session slug, permission assertions, delivery gating, tool/RPC registration, move-history details in `kanban.get`, legacy move rows without name snapshots, and exact distinct column IDs longer than 180 characters |
| `src/paths.test.ts` | Portable path expansion for the server half |
| `src/sync.test.ts` | Cross-window sync: delivery to other windows, key and own-echo filtering, unsubscribe, a missing channel |
| `src/sync/*.test.ts` | Shared-board storage, fresh replica IDs, unsent-only Undo, atomic column order, path screening, mixed-version-compatible move activity shape, round-one named-move replay/export/validation recovery, and scripted GitHub transport faults without a live repository |
| `src/sync/github.test.ts` | Single-file writes upload exactly the normalized validated document; queued move names are stripped before screening, while unrelated unsafe fields still fail |
| `src/sync/github.test.ts`, `tests/multi_project_layout.test.ts` | One atomic commit with several file additions, slug allocation and collision suffixes, index consistency, a three-project round trip, rename and explicit slug migration, version/head conflict refusal, old-layout detection plus explicit migration, and library reads that normalize old move names before screening |
| `tests/layout_wiring.test.ts` | The wired path end to end through the real server entry points: register, preview, bind, publish, rename and archive round trip; a stale head is refused and the peer's board survives; a version conflict refuses with every write carrying the head it read; a non-default branch is refused; a legacy board is reported and only migrated explicitly. Also asserts the old single-file publish is unreachable |
| `src/ui/responsive.test.ts` | Panel-width breakpoints for ~400px (stacked) and ~790px (wide) containers, the 560px board-stack boundary, the 1008px/four-column wide-board minimum, and invalid/unmeasured widths |
| `tests/gui_smoke.test.mjs` | Headless smoke of the **built** bundle in happy-dom with a stub host and in-memory RPC. It checks registration, core board edits and navigation, session linking, one-time migration, live updates and the missing-server state, plus resizing the same mounted panel from 400px to 790px and back: header actions, every view tab, search/filter/group controls and a multi-digit Inbox label stay reachable, and a long card title stays wrapped in the shared header. It also resizes 320 -> 500 -> 790 -> 1200px: the board stacks full-width columns below 560px, keeps all four statuses and swimlane groups reachable, wraps long column and card labels, restores the horizontal `repeat(4, minmax(240px, 1fr))` grid, and keeps the wide list at `width: 100%` with a `1008px` minimum so the long card cannot inflate it |

`bun test` runs both the `src/*.test.ts` unit tests and the smoke file. To run the smoke file on its own under
Node, use `node --test tests/gui_smoke.test.mjs`. It needs a fresh `npx --yes bun run build`.

The host components are stubbed, so the visual and interaction checks happen live in OpenCode Desktop.
happy-dom has no layout engine: the resize regression asserts the mounted panel's responsive state, wrapping
styles and reachable labels, not measured rectangles. Real geometry at the tested widths is a live check
(step 4 below) because the global browser rule forbids launching Chrome, Edge or another user browser for a
headless measurement.

**Current verified state (2026-11-30, after round-4 move-snapshot normalization):** `npx --yes bun run verify` exits 0;
the build produces 46 modules, `bun test` reports 324 pass / 0 fail with 2,231 assertions across 26 files (including the
built-GUI smoke file, 28 tests on its own), typecheck is clean, and `node scripts/design-check.mjs` reports 0 problems.

## Multi-project layout

`tests/multi_project_layout.test.ts` drives `src/sync/library.ts` against an in-memory repository that enforces the
same contract as the GitHub transport: `head`/`read` at an exact commit, and a `commit` that refuses a stale
`expectedHead`. No network, credential, clock or real repository is used.

| Check | What it pins |
|---|---|
| three-project round trip | `boards/veyra-core.json`, `boards/agent-office.json` and the collision suffix `boards/veyra-core-2.json` are created, renamed and published, then read back |
| default branch | a library pointed at a feature branch is refused when the caller supplies the repository's default branch |
| slug collision | the first project keeps the plain slug; later identical slugs get `-2`, `-3`; no file is overwritten |
| index consistency | duplicate IDs, names or files, a bad file path and a bad timestamp are refused; `verify()` reads every listed board |
| rename | the slug and file stay; index name and `projectName` change together; a duplicate name is refused |
| conflict rule | a stale document version and a branch head that moved during the write both report `version_conflict`; the newer board is unchanged |
| migration | an old `board.json` on the configured branch reports `legacy_layout` and writes nothing; `migrateLegacy` copies it once and leaves the old branch alone |

`src/sync/github.test.ts` adds one transport test: a two-file commit sends both additions in one
`createCommitOnBranch` mutation, and duplicate paths, an unsafe path, non-JSON contents or an empty set are refused
before any request.

### Wired sync through the layout

`tests/layout_wiring.test.ts` (5 tests) drives the code that actually syncs, not the library directly:
`setupProjectSync` is started on a temporary settings file with an injected clock, the real `bindingActions` Seed and
Join, and an in-memory repository that enforces the same contract as GitHub — one immutable tree per head and a
compare-and-set `commit`. No network, credential or real repository is used.

| Check | What it pins |
|---|---|
| server round trip | register creates `boards/index.json` plus `boards/wired-project.json` in one commit; preview, bind and a local edit publish the card into the board file; rename moves index and document together and keeps the slug; delete archives and leaves the original file in place; a stray `boards/*.json` is reported, not adopted |
| single-file route | the wired transport throws `the old single-file publish reached the wired transport` if a commit arrives without the layout's file list, and the round trip asserts `board.json` was never created |
| stale head | a peer commit between our read and our write is refused; the worker re-reads and re-applies its own queued change, so both cards survive instead of one being lost |
| version conflict | a stale document version reports `version_conflict` with nothing written, and a stale `expectedHead` reaches the transport as a `conflict` |
| non-default branch | a connection pointed at a feature branch is refused by `layoutTransport` and writes nothing |
| explicit migration | a wired worker reports `legacy_layout`, refuses to register over it, and `migrateLegacy` copies the board once, leaving the old file untouched; a second call writes nothing |

## Duplicate project ids for one directory

The host can hold two or more project rows for one canonical directory; the observed `demo-board` project has three.
The directory is now the primary project comparison: a chat whose id differs but whose
canonical directory matches is accepted and its diagnostic says `matched: directory`. A different directory is still
refused. The chat's own id remains the storage key.

| File | Covers |
|---|---|
| `src/registration.ts` (`sameDirectory`, `matchedBy`, `diagnostic`) | Windows drive/UNC case-insensitive path keys, project-id versus directory match, failed fields |
| `src/project-rows.ts` | Host project rows grouped by canonical directory, duplicate count and the no-unique-worktree-key verdict |
| `src/project-rows.test.ts` | Three ids for one directory, one row, no rows, case/separator matching, no secrets |
| `tests/registration.test.ts` | Real plugin bound to a scratch project: a duplicate-id chat reads and writes under its own `board.<chat id>`, a chat carrying the instance id cannot read that board, `diagnose` says `matched: directory`; a different directory with a different id still refuses |

Mutation checks: removing the directory acceptance makes the duplicate-id harness test fail (the read is refused);
restoring it makes it pass. The sync-worker fixture's "foreign" session was corrected to carry a foreign *directory*
as well as a foreign id, because a foreign id alone is now the duplicate-id case.

## Project registration and the identity diagnostic

`src/registration.ts` (host-free) owns the refusal text and the diagnostic. A chat in a project the instance is not
bound to is still refused; the message now names both projects, the chat project's `opencode.jsonc`, both
`{ "package": ... }` entries and the reload. The panel's error screen has one **Diagnose** button, which calls the
read-only `diagnose` RPC and shows the two identities, the derived board keys, the failed comparison and the host's
plugin listing for the chat's project.

| File | Covers |
|---|---|
| `src/registration.test.ts` | Message shape (entries, config path, reload, no circular "reopen"), portable display paths, host-listed versus fallback entries, `unknown` versus `missing` registration, match and mismatch diagnostics |
| `tests/registration.test.ts` | The real server plugin on a scratch project under `artifacts/temp/kanban-registration/`: a registered project's board reads and writes; a foreign chat is refused with the exact entries/config and leaves no `board.<other-project>` key; `diagnose` reports `failed: ["projectKey"]` |

The cross-project test is mutation-sensitive: it was run once with the guard disabled and failed with
`Received value: { projectID: "other-project", doc: null }`, then passed again after the guard was restored.

## Live checks

1. **Load the plugin.** Start or restart the background service so it loads (`opencode-cli service restart`).
2. **Confirm it is active.** Settings → Extensions → Plugins shows `opencode-kanban`.
3. **Run the behaviours.** Run every behaviour listed in K14 of the plan. The behaviours are also the live rows
   of [PARITY.md](PARITY.md). Record a pass or fail and a screenshot for each one in your test evidence.
4. **Resize the side panel.** With the board open, drag the panel between ~320px and ~790px. At the narrow width
   the header actions (Project, Inbox with its count, Find, Board settings, New card) and the tab toolbar must
   wrap rather than overlap or clip; Board, List, Timeline and All boards must stay on one line; the search field
   must take a full row rather than squash. The board must show Todo, In Progress, Review and Done as full-width
   stacked columns with vertical scrolling and no horizontal pan; long column names and card titles must wrap.
   At the wide width the one-row header, one-row toolbar and horizontal kanban grid must return; at a very wide
   pane (~1200px) all four columns must sit side by side within the width even when a card title is very long,
   with no horizontal scrollbar. Open a card with a long title at both widths and confirm the title and metadata
   wrap in the header.
5. **Choose the project in native Settings.** Open Settings → Kanban → GitHub Sync. The project picker is built
   from `ctx.sessions.list()`, so a project is listed only while one of its sessions is open as a tab; confirm
   that the open project appears, that a project with no open tab does not, and that the Server row shows the
   host's display name. The RPC scope and the owner check use the server id (`sidecar`), never that name.

## GitHub sync worker coverage

From the component directory, `npx --yes bun test tests/sync_worker.test.ts` runs server plugin setup
against a stand-in host, temporary settings, an injected clock and scripted transport. Advancing the
fake clock waits for every tracked worker's observable `idle()` signal instead of guessing how long
filesystem work will take; a bounded timeout reports a broken wait condition. Tests that intentionally
hold a transport request open advance the clock without flushing and wait for the specific request to
start. The built GUI smoke test (`node --test tests/gui_smoke.test.mjs`) checks project events, the
icon-only Board control, status transitions and the native Settings entry at the panel's reported widths.
Neither check launches Desktop, uses a credential, or calls GitHub; actual startup activation and pixel
geometry are separate acceptance checks.

`npx --yes bun test tests/sync_settings.test.ts` covers the Desktop main writer with a stand-in owner check,
temporary private files, and synthetic transport replies. It checks strict mode and scope, atomic replacement,
backup size and location, read-only preview, exact-head Seed/Join and failure safety. The worker tests check that
an unbound entry cannot auto-join and that disconnect keeps its queue. The GUI smoke test also mounts the built
native Settings page with fake host components; it checks project selection, the Board shortcut at 320/500/790
px, owner and denied flows, presets, pause/resume, preview, confirmation, and payloads. This is not packaged
Desktop observation. The owner still needs to confirm discovery, shortcuts, layout and persistence there.

The fourth-review regression fixtures cover a lost reply followed by a peer deletion, a late receipt under
a restored copy's original ID, 501 publishes before a competing sequence-1 token is sent, and the full
2,000-receipt limit. They also cover Windows device paths in shared text and conflicts, a rate limit received
after the last location closes, and the exact unsupported-format message through preview, bind, worker status
and the built Test connection control.

The fifth-review fixtures cover a retained queue whose owner settings name another target (needs-attention, no
network call or publish, at most one worker cycle per interval and no store call while idle), public web routes
kept unchanged while escaped, device, query, fragment, `file:` and plain-text machine paths are still scrubbed,
and a 120-operation backlog draining in 50-operation publish batches independent of the 100-conflict cap.

The sixth-review fixtures for the silent watcher are:

- Conditional 304: five idle checks with an injected clock and ETag transport produce no store write, no
  document decode, and no status event; a new branch head plus document ETag then pulls exactly once.
- `x-poll-interval` raises the idle floor above the configured preset; `worker.localWrite()` still wakes the
  same watcher within the 2-second wake window.
- Exponential backoff retries at 5 s, 15 s and 35 s while the state stays `needs-attention`; the retry
  timestamp moves but no extra status event is emitted. A later success emits one `connected` event, and
  pause/resume emits one event each.
- Built GUI: the Board status is one text-free icon; connected is the muted GitHub mark, an injected
  `syncing` state shows a spinner only, a `needs-attention` state with two conflicts shows a warning mark and
  `2`; five injected idle timestamps leave the control's outer HTML unchanged; clicking it records the
  `github-sync` settings destination; the gear stays; 320/500/790 px keep one control in the toolbar/header.

The seventh-review fixtures cover a read/compare race during an active publish. The transport answers the next
reads with a momentary head/document disagreement, and the worker must recover inside its two-retry, 250 ms
budget without telling the owner anything:

- One raced read after a peer commit, then a valid read: the retry succeeds, the peer's board is applied,
  `lastCheckAt` moves to the retry time, and no `syncChanged` event at all is emitted — no `syncing` flash, no
  `needs-attention`, no `error`.
- Two consecutive raced reads: still recovered quietly, with no event and the same connected state.
- A document that stays invalid through all three reads: exactly one `needs-attention` event with the unchanged
  safe message (`The GitHub binding, history, response, or board is unsafe.`), no commit, and the pending queue
  intact.
- Wrong repository id, `private=false` and schema 3: reported on the first failure. The schema document is read
  exactly once and no repository/head call is repeated inside the normal 5-second backoff, so these are not
  silently retried as races.
- Built GUI: injecting the recovered sequence the worker produces (`syncing`, then `connected` with only a newer
  check time) never shows the warning mark or a `Needs attention`/`Error` label, and the pending count never
  becomes text.

## RPC destination fixtures

`src/destination.test.ts` and the built-GUI smoke cover the destination rule that followed the scheduling-project
"does not belong" report:

- A session whose `project.worktree` differs from `session.location.directory` sends the location directory as the
  RPC destination and renders the board; the worktree is never the first destination.
- Two worktrees of one git project still key the same board because the key is the project ID, not the directory
  sent (unit fixture: different destinations, one `boardProjectKey`).
- A `global`-sentinel session ignores the sentinel worktree (`/`) and keys by its own normalized path.
- A destination refused at both steps produces exactly two reads (one fallback, no loop) and one message that names
  this chat's project, the target `opencode.jsonc`, both package entries and the reload, e.g. `project "scheduled"`,
  instead of only the generic sentence. A bare refusal from an older server is rewritten without the circular
  "reopen this chat" advice.
- Built GUI: the board loads for such a session and never renders `does not belong`; a refused load renders the
  actionable message and one **Diagnose** button, whose click shows the reported failing comparison.

## Live two-server GitHub proof

The G5 and G6 proof is a manual, separately authorized check against the real private data repository. No
automated test calls GitHub or uses a credential. Run it from `plugins/kanban` with two isolated headless servers
and one shared project:

```powershell
# One isolated instance per replica: separate home, config, data, DB, settings and password.
$env:HOME="<repo-root>/artifacts/temp/kanban-github-live/a/home"
$env:USERPROFILE="<repo-root>/artifacts/temp/kanban-github-live/a/home"
$env:OPENCODE_CONFIG_DIR="<repo-root>/artifacts/temp/kanban-github-live/a/config/opencode"
$env:OPENCODE_DISABLE_PROJECT_CONFIG="1"
$env:OPENCODE_KANBAN_HOME="<repo-root>/artifacts/temp/kanban-github-live/a/settings"
$env:OPENCODE_SERVER_PASSWORD="<random>"
opencode-cli.exe serve --hostname 127.0.0.1 --port <port-a>

# Preview, then bind one replica; repeat on <port-b> with mode join.
POST http://127.0.0.1:<port-a>/api/rpc/opencode-kanban.server/syncPreview?location[directory]=<project-directory>
POST http://127.0.0.1:<port-a>/api/rpc/opencode-kanban.server/syncBind?location[directory]=<project-directory>
# body: {"input":{"sessionID":"ses_..."}}

# Read the shared document at an exact commit.
gh api --hostname github.com -H "Accept: application/vnd.github.raw+json" "repos/<owner>/<data-repo>/contents/board.json?ref=<sha>"

# Confirm both isolated listeners are gone when finished (other systems: ss -ltn).
Get-NetTCPConnection -State Listen -LocalPort <port-a>,<port-b>
```

`location[directory]` must be the project directory (`plugins/kanban`), not the monorepo root; the server refuses
a session from another project. A freshly started server can answer `rpc.unavailable` for a few seconds, so retry
after the bind. Bind's immediate status can stay `needs-attention` until the worker's next tick. Apply a settings
edit with `POST /api/location/reload`, then check that `GET /api/plugin` reports `opencode-kanban: active`.
The probe calls the server by its id, `sidecar`; a displayed device name is only a label
and is not accepted as the RPC identity.

The published procedure uses placeholders. In a private test repository, it verified seed, two-way sync, conflict recovery, and restart recovery.

### Honest limits of the live proof

- **No GUI panel in G5.** The proof used RPC `read` and `mutate` only, so "an already-open panel updates" was
  not exercised there. The built smoke test covers project events, and a live Desktop observation is still open.
- **Same GitHub account.** Both replicas signed in as the owner's account. That proves separate storage and
  replica IDs, not two people's access. No invitation was sent and the other computer was not touched.
- **No packaged Desktop window observed.** G5 and G6 read status through the service RPC. Native Settings
  discovery, the Board shortcut, layout and persistence still need the owner's confirmation on the candidate.
- **Isolation needs more than XDG on this host.** Set `HOME`, `USERPROFILE`, `OPENCODE_CONFIG_DIR`,
  `OPENCODE_DISABLE_PROJECT_CONFIG`, the per-replica `OPENCODE_KANBAN_HOME` and a random password, then verify
  with `opencode-cli debug paths` that no monorepo plugin loaded. A duplicate `opencode-kanban` entry is a failed
  isolation, not a pass.
- **A non-owner or isolated profile is read-only with a named reason.** `tests/settings_access.test.ts` proves every
  ownership check returns a record: `no-endpoint`, `not-same-machine`, `endpoint-id`, `session-refused` (HTTP status),
  `session-unreachable`, `session-mismatch` and `project-mismatch`, each with `failed` and the compared values, plus the
  owner path. The suite asserts the serialized record matches no `authorization`, `Basic`, `Bearer`, `ghp_` or
  `github_pat_` text even though the fixture endpoint carries a credential-shaped header. The built-GUI smoke renders
  the not-desktop case and a refused host call: the page shows the specific sentence, the `data-kb-sync-access` code,
  the `Access details` record (`session-refused · response: HTTP 401 …`) and **Check again**, hides the owner
  controls, and still renders sync status and conflicts. Whether a packaged isolated profile can be made writable is
  still open; an isolated profile now reports which check failed instead of an opaque
  `[plugin] opencode-kanban [object DOMException]`.
