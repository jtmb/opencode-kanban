# Testing

## Repository board timing

Run `node scripts/check-slow-git.mjs` with Bun and Git on PATH (or set
`AUDIT_BUN` to the Bun executable). It copies the package test entry and
its repository fixtures to temporary storage. Opening and writing must
survive a 5.2 second delay. Two negative controls must fail: reversed
write ordering and a timed-out Git process. The wrapper checks cleanup
and exits successfully only when all four outcomes match. The 30 second
test budget applies only to the repository suites, not production Git.

## Narrow panels

`node tests/board-appearance.mjs <output-directory> longnames768:dark longnames820:light longnames910:dark` draws a long
project and machine name in windows of those widths (panels of 309, 346 and 436). Every capture fails when the name,
the actions, the tabs or the tools overlap.

## A Done card never gains open work

`bun test src/board.test.ts src/tools.test.ts` covers the rule in `src/board.ts` (`reopenAbove`): creating, reparenting
and reopening a subtask move every Done card above it back to In Progress, and the tool reply lists them in
`reopened`. Four of these tests fail when `reopenAbove` returns the board unchanged.

The "reclassifying a column's Done role" tests (`src/board.test.ts`, `src/hooks-events.test.ts`, card
`my3vhgfz-d-ger1hn`) cover the settings switch: turning Done off clears the completion date of the cards in that
column and reopens their finished ancestors, including a shared one, with activity and one `card.reopened` event per
affected card; the result survives encode/decode; unrelated columns are untouched; turning Done on completes the cards
already in the column once.

## Hook dispatch (VF-13)

Run `bun test src/hook-discovery.test.ts src/tools.test.ts` for catalog,
schema, permissions, and action checks. From the Veyra Core root,
`node scripts/acceptance/hook-discovery.mjs` uses the OpenCode CLI
(`OPENCODE_CLI`) and two isolated loopback services. It compares actual
wire schemas and list/get outputs with discovery off and on.

The scheduled due event uses midnight UTC. The board's **Due** and
**Overdue** labels instead compare local calendar days, matching the
displayed date. The panel fixture fixes the clock at local noon on the
due date so a test run after that date still checks the same boundary.
For Node GUI tests use `node --import ./tests/ui-props-guard.mjs --test
tests/gui_views.test.mjs tests/gui_props_guard.test.mjs`; Node does
not apply the Bun preload automatically.

`bun test src/sync/storage.test.ts -t "sync Review"` checks a remote
move and a conflict reapply, both normally and with an interruption
immediately after the board write. Each uses a local delivery session
and a simulated Reviewer. The saved board and queued Review job must
survive together. Reopening and replaying must not dispatch a second time.
Background sync queues work for the project's own location to process;
it cannot supply a missing local session or grant agent permissions.

For an isolated server check, set `OPENCODE_CLI` to the installed CLI
executable (defaults to `opencode` on PATH) and run `node tests/live-hooks.mjs`
from the monorepo component. It uses the repository's Reviewer definition,
a temporary Git project and private server database. A loopback model emits
one tool call and a scripted verdict. Check that the actual Reviewer
session ID matches the threaded reply and that the restart preserves
grants, history and exactly one reply. This checks host wiring, not the
quality of a review or independent approval. It opens no Desktop window.
Its last part (about two minutes) uses up the hourly limit, checks the
waiting note, restarts the server with an hour taken off the saved times
and waits for the real timer to start that review, once.

`node tests/live-panel-save.mjs` (same `OPENCODE_CLI` setting; needs `git`
on PATH for the synthetic project) starts a
private server with a throwaway profile and a never-imported synthetic
board. It creates a card and saves an edit with the card editor's panel
`mutate`, so the real host validates the reply against the RPC output
schema. No model and no Desktop window. Without the `legacyImported` fix it
fails with `rpc.invalid_output: Expected boolean at ["legacyImported"]`.
The unit counterpart in `src/tools.test.ts` ("panel mutate replies on a
never-imported board ...") validates the raw reply. Do not wrap it in
`JSON.parse(JSON.stringify(...))`: that round trip drops `undefined` keys
and hides this class of bug, as it did in `tests/gui_roundtrip.test.ts`.

`bun test src/hooks-webhook.test.ts src/tools.test.ts` exercises the
owner-only permissions route, exact URL matching, missing grants, network
failure, a lost result and a failed cursor write. The HTTP responder is
injected and no real endpoints are contacted. `node --test
tests/gui_sync_page.test.mjs tests/gui_hooks.test.mjs tests/gui_shell.test.mjs`
checks Settings registration, confirmation, cancellation and revocation.

To set up a webhook, save the rule with an HTTPS URL containing no secrets,
credentials, query or fragment. In Desktop Settings search **Board hook
permissions**, choose the local project and select **Manage**. Under
**HTTPS webhooks** allow both **Send HTTPS webhooks** and the exact URL. Each
address says which of the two is still missing. Each permission applies to the
whole board. Revoke either to prevent future sends. A request contains
only event type, card ID and delivery ID (4 KiB maximum, five-second
timeout, no redirects). An uncertain attempt is not automatically retried.

`bun test src/hooks-clock.test.ts src/hooks-server.test.ts` checks minute
timer shutdown and overlap with an injected clock callback, a UTC date
boundary, concurrent reopen after a lost queue receipt, rescheduling, and
an inbox action followed by a comment. No wall-clock sleep is required.

Run `node --test tests/gui_hooks.test.mjs` for the panel workflow and
`bun test src/tools.test.ts -t "Hooks panel"` for server-side revision and
permission checks. The off-screen runner accepts `hooks`, `hooksnarrow`,
`hooksdefaults`, `hooksdefaultsnarrow`, `hooksmain`, `hooksmainnarrow`, `hookseditor`, `hookseditormain`, `hooksempty`, `hookserror` and `hooksloading` in both themes.
Its transport uses synthetic responses, not a live project.

`bun test src/tools.test.ts -t hook` checks all eight management tools
against denied and cross-project sessions. The lifecycle test creates,
reads, edits, disables and removes a custom rule, rejects invalid actions
and stale revisions, and compares storage before and after previews and
history reads. Those reads must not drain queued work or start agents.

`bun test src/hooks-starters.test.ts src/hooks-policy.test.ts src/tools.test.ts`
exercises first-board installation, persistent disable/removal, delivery
deduplication, the shared hourly limit and permission checks. The server
fixture supplies session creation and prompt receipts; no model runs.
Permission denial must create no chat. A lost receipt must keep its budget
reservation and report uncertainty, not send another prompt. A successful
prompt receipt is not a Reviewer verdict.

`node tests/agents-live.mjs` starts private OpenCode servers in a temporary
folder and checks the shipped agents there: a fresh install, a user's and a
project's own Reviewer, a disabled agent, a chosen model, a global rule, a
project entry that only sets permissions under another spelling, and
files or a later plugin added while running. No model is called. Run it after
changing `src/agents.ts` or when OpenCode changes how it loads agents.

`bun test src/tools.test.ts -t Reviewer` exercises the server idle callback
with synthetic session messages. Only the recorded Reviewer chat and prompt
can supply a finished verdict. Check that the reply is threaded under the
unchanged latest delivery and the card stays in Review. Concurrent idle
events and a lost posting receipt must leave one reply. A newer delivery,
an edited body, another prompt, an ambiguous or truncated answer, another
agent or a card that left Review must not produce a verdict.

Run `bun test src/hooks-server.test.ts src/hooks-engine.test.ts src/hooks-events.test.ts src/tools.test.ts src/server-store.test.ts`.
These tests use synthetic projects, the server's panel and tool edit paths,
and injected storage. Check that rejected projects do not touch storage,
stale edits do not dispatch, and hook-created children do not retrigger the
same rule. A panel response must include the last committed version, not
an undo token for an earlier revision.

Panel and tool changes store matching hook jobs in the same record as the
board. Each board action saves the next action index and follow-on events
with its edit. A subsequent authorized board read or history request drains
pending work. Test failed history writes, lost action responses, concurrent
reopens and failed acknowledgments. A finished run must not execute twice.
Orphaned running records are marked interrupted. This does not guarantee
exactly-once delivery to external services. No live agent, webhook or
Desktop notification is dispatched by these tests.

Kanban runs as an OpenCode Desktop 2.6 Psychoscript GUI (`gui/`) over its server half
(`src/index.ts`). The legacy SolidJS/happy-dom bundle build is retired; the tests below use the
vendored Psychoscript host stub and server suites, plus off-screen Desktop captures for layout and
visual checks.

## Commands

Run from `plugins/kanban` (Bun is not assumed on PATH; `npx --yes bun` works):

```sh
npx --yes bun install --frozen-lockfile
npx --yes bun run verify            # check:build-id + build + core check + bun test + typecheck + design check + planning tests
npx --yes bun test                  # all Bun/node host-stub and server tests (bunfig preloads the ui props guard)
npx --yes bun test tests/gui_views.test.mjs tests/gui_detail.test.mjs tests/gui_roundtrip.test.ts
npx --yes bun run build             # stamps src/build-id.ts and compiles gui/lib/core.js
npx --yes bun run build:gui-core    # recompiles gui/lib/core.js only (committed)
node scripts/build-gui-core.mjs --check
npx --yes bun run typecheck
node scripts/design-check.mjs       # icon names + design rules in gui/, portability scans
node scripts/stamp-build-id.mjs --check
```

`bun run build` no longer runs Vite's legacy GUI bundle build. It stamps `src/build-id.ts` and
regenerates `gui/lib/core.js` from `src/gui-core.ts` (the host-free board logic the sandbox loads).
`bun run verify` fails if `src/build-id.ts` or `gui/lib/core.js` is stale. After changing board
logic, run `bun run build` and commit both generated files as part of the change.

## Host-stub GUI suites

`tests/psychoscript-host.cjs` implements the Psychoscript contract used by the GUI
(`@opencode/plugin`, `@opencode/ui`, `@rune/signal`) and loads `gui/` as plain `.js` inside a VM
with ES2020+ built-ins removed (the engine's ES2019 library level). No Desktop, DOM or network is
used; server responses and services are synthetic. `bunfig.toml` preloads
`tests/ui-props-guard.mjs`, which validates every tree read by test helpers against
`tests/ui-props.json` (contract 1.22): unknown props and wrongly typed boolean/number props fail
the test the way 2.6.4 would refuse to draw them. `tests/gui_prop_types.test.mjs` separately scans
the GUI source for numbers written to boolean-only layout props.

| Suite | What it protects |
| --- | --- |
| `tests/gui_shell.test.mjs` | Entry points and contributions: panel, `session.panel` item, commands (`open`, `find`, `card`, `/card-open`), header/location-menu/sidebar slots, settings page registration, bindings, ES2019 syntax and no legacy runtime imports. |
| `tests/gui_placement.test.mjs` | Placement and header behaviour: icon-only topbar button plus count from the index store, hover/accessible labels, sidebar slot, location-menu Add card, narrow toolbar. |
| `tests/gui_live_parity.test.mjs` | Static parity checks from the K1 checklist (topbar icon-only, hover labels, no legacy DOM/Node imports in `gui/`). |
| `tests/gui_views.test.mjs` | Board/list/timeline rendering, drag/drop, Alt+Arrow, card/filter menus, bulk edit, preferences, subtasks/folds, counts vs empty columns, parent-under-search, views switching; session/RPC unit tests: catch-up reads, events, optimistic move/update/bulk display and saving marks, refusal rollback/sentence, Undo, slow-catch-up/foreign-reply handling; Swarm project menu, pins, All boards, linked chat states, pinned-command routing. |
| `tests/gui_detail.test.mjs` | Card detail: fields, validation, save with typing during save, remote changes/conflicts, comments/replies, reactions, links, mentions, subtasks, card actions. |
| `tests/gui_dialogs.test.mjs` | Inbox, quick find, New card dialog (validation, long-title goal note, save race), request ownership between chats, Copy card ID/Copy goal and copy failures. |
| `tests/gui_core.test.ts` Quick find | Source and rebuilt Desktop previews count whole Unicode code points on both sides of a trimmed literal match. Check default and custom radii, ellipses, ranking and highlighted segments. |
| `tests/gui_core.test.ts` Timeline | Run with `TZ` set to UTC, America/New_York and Asia/Tokyo. Local Sunday labels line up with inclusive bars across both clock changes. The shared due hook still fires at UTC midnight. Set `KANBAN_TIMELINE_SAMPLE=1` for timeline captures in `tests/board-appearance.mjs`. |
| `tests/gui_start.test.mjs` | Start session dialog: agents/models/efforts from server choices, defaults not sent, model/effort picks, goal option and delta derivation (long description/title, inserted/inside edits, one-letter title), failure paths, Swarm other-node starts. |
| `tests/gui_settings.test.mjs` | Board settings: columns, WIP/done/reorder, custom fields, export/import preview/confirm/refusals, remote file reads. |
| `tests/gui_error_screen.test.mjs` | Unreadable/failed board error screen: Diagnose, Export raw JSON, Start an empty board confirmation bound to project/version/raw, board-changed and panel-closed refusals. |
| `tests/gui_sync_page.test.mjs` | GitHub Sync settings page through `sync*`/`settings*` RPCs: project picker, states (no-project, read-only, not-configured, shared selection, quarantined, unverified, saved-unbound, ready, connected, paused, check-failed), owner/remote gates, access failure record, seed/join/checkout confirmations and backups, pause/resume failure, conflict review (owner and read-only), header sync control/spinner/fixed slot/events. |
| `tests/gui_swarm.test.mjs` | Swarm contract reader forms, projects/pin resolution and failure modes, refresh sharing, local-server mapping, linked-chat following. |
| `tests/gui_core.test.ts` | `gui/lib/core.js` matches `src/gui-core.ts` exports and the compiled core stays loadable. |
| `tests/gui_draw_cost.test.mjs` | One draw's cost stays linear in cards/comments (run-budget guard). |
| `tests/gui_roundtrip.test.ts` | Real `gui/` window through real `KanbanRpc` input/output schemas and `serverBoard`, in-memory storage and synthetic Desktop services: move, Undo, loading discussion/history, second-viewer edit, detail width fields. |
| `tests/session_start.test.ts` | Server `sessionChoices`: visible primary agents, enabled models, `default` effort filtering, default model shapes, goal command detection. |
| `tests/gui_props_guard.test.mjs`, `tests/gui_prop_types.test.mjs` | The preloaded props guard is active; boolean layout props are never numbers in `gui/` source. |

`tests/settings_rpc.test.ts` covers the server ownership boundary (`settingsAccess` codes, stated
reasons, cancellation, directory taken from the session record, refusals, backups, write/remove,
and the other K2/K5 RPCs). Legacy `tests/gui_smoke.test.mjs` protections are mapped row by row in
`docs/planning/evidence/vf-12-2-window/k8-legacy-test-mapping.md`.

## Server and synchronization tests

The existing Bun/server suites remain the authority for board storage, sync worker, Git transport
and layout. Examples:

- `src/*.test.ts` for pure board, goal-text/command, model, transfer, file and sync pieces.
  `src/goal-command.test.ts` checks that board and card goals tell agents to continue
  independent work on separate files while a subagent runs. Dependencies and review
  still apply: for example, test another in-scope change while awaiting a verdict,
  but do not mark the reviewed card Done until approval arrives.
- `tests/sync_worker.test.ts`, `repo_local_two_replicas.test.ts`, `moved-fresh-join.test.ts`,
  `sync_settings.test.ts`, `settings_rpc.test.ts`, `board_size_recovery.test.ts`,
  `migration-interrupt.test.ts`, `project_selection.test.ts`, `repo_local_wiring.test.ts`,
  `layout_*.test.ts`, `board_cache_*.test.ts`.

`src/board-carry.test.ts` covers a project whose OpenCode ID changed: capitals to lowercase, an added or renamed remote,
both boards with cards, a copy of the repository, another repository in the same folder, GitHub Sync and no Git. One
test in `src/tools.test.ts` opens the real plugin under the new ID with a chat that still has the old one.

The legacy happy-dom two-mounted-Boards harness was retired with the old bundle; its worker/Git and
settings-onboarding protections are exercised directly at the server boundary (see the K8 mapping
document for exact rows). A stated limit: there is no longer a DOM-mounted two-panel Git test; the
2.6 panel-to-server wiring is covered by `gui_roundtrip.test.ts` and the server suites.

## Board memory budget

`node tests/board-memory.mjs 8 16000` runs a synthetic memory budget check in off-screen Desktop
with the `KANBAN_OFFSCREEN_EXE` executable (see below). The panel reads and edits through summary
projections, shares one board session per project, keeps at most eight entries, and loads history on
detail open. See `docs/ARCHITECTURE.md` (memory budget). Response sizes are not heap readings.

## Off-screen Desktop 2.6 captures

Set `KANBAN_OFFSCREEN_EXE` to a Desktop 2.6 executable, for example on Windows:

```powershell
$env:KANBAN_OFFSCREEN_EXE = "$env:LOCALAPPDATA\Programs\ai.opencode.desktop\opencode-desktop.exe"
```

Run the appearance driver from `plugins/kanban`:

```sh
node tests/board-appearance.mjs <output-directory> populated:dark populated:light empty:dark \
  narrow:dark wide:light detail:dark ... settings:dark settingsnarrow:light
```

The driver launches an isolated temporary profile off-screen (minimized/no activation), checks the
executable digest, renders synthetic board data through the shipping GUI, saves a 900x800-style
window capture per state and removes the temporary profile. States available:
`populated`, `empty`, `loading`, `error`, `narrow`, `wide`, `real`, `swarm`, `allboards`,
`projectmenu`, `narrowswarm`, `realnarrow`, `searchnarrow`, `moremenu`, `viewmenu`, `filtermenu` (each menu also with
`narrow` after it), `syncing`, `start`, `startnode`, `startlink`, `startfail`, `list`, `timeline`,
`settings`, `settingsnarrow`, `inbox`, `create`, `find`, `detail`, `detailnarrow`, `detailerror`,
`detailloading`. Add `:light` or `:dark` per state (the script accepts both forms).

Visual checks: review each capture with vision against
`skills/opencode-visual-design-concepts` (the 2.6 `ui.*`/token pre-ship checklist): right edges
(no clipped fields/actions), header/toolbar reachability at narrow widths, stacked board columns,
theme contrast in light and dark, native controls, no stray colours/uppercase/pills, and explicit
empty/loading/error states. Record the item-by-item review in the evidence folder beside the
captures. Existing evidence: `docs/planning/evidence/vf-12-2-window/` (Desktop 2.6.5 full
52-state run in `k9-2.6.5/`; README media recapture in `readme-2.6.5/`, recorded in
`readme-2.6.5-capture.md`) and `docs/planning/evidence/vf-12-2-kanban-2-6-20261217/`.

`tests/board-memory.mjs` and `tests/board-profiles.mjs` are additional off-screen helpers (memory
and profile isolation); they use the same `KANBAN_OFFSCREEN_EXE` variable and temporary profiles.

## What tests do not prove

- Host-stub tests do not lay out or paint pixels; geometry, wrapping, contrast and hover are
  checked in the off-screen captures and, where stated, remain unverified in the owner's live
  window.
- Off-screen captures use synthetic data and a simulated server; they do not exercise real GitHub
  credentials, real concurrent Desktop windows, or a remote Swarm machine.
- `tests/gui_roundtrip.test.ts` uses real RPC schemas and board service with in-memory storage and
  synthetic transport/Desktop services; it is not a packaged-Desktop session.
- Server responses and timing in host-stub tests are fakes; timing-sensitive protections are
  asserted through explicit gates (deferred mutate/read promises), not wall-clock measurements.

## Build ID and generated core

`scripts/stamp-build-id.mjs` hashes the non-test files under `src/` into `src/build-id.ts`
(`veyra-build:<sha256>`). The RPC `ping` reports it. `bun run build` runs the stamp and then
`scripts/build-gui-core.mjs`; `bun run check:build-id` verifies the stamp and
`node scripts/build-gui-core.mjs --check` verifies `gui/lib/core.js` is current. `src/gui-core.ts`
must import only host-free modules (no npm packages, Node built-ins or DOM); the build fails if the
compiled core contains `require(`. `gui/lib/core.js` is generated: never edit it by hand.
