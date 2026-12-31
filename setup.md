# Set up opencode-kanban

This is the executable checklist for an agent. The plugin needs no account, key
or credential; the only decision is the display name written on cards.

For an existing Windows or macOS checkout, skip to [What this changes](#what-this-changes).

## Linux setup (Arch and Ubuntu)

This installs the public plugin for your local OpenCode Desktop. The base board
does not need Swarm, GitHub sign-in, sync, or any secrets. Use Bash for the
commands below. Use `sudo` only for system packages, not to clone, build, or edit
your OpenCode settings.

### 1. Install and check the prerequisites

- **OpenCode Desktop:** This plugin's GUI runs as a Psychoscript plugin on
  OpenCode Desktop 2.6.4 or later (contract 1.21/1.22; verified on 2.6.4 and
  2.6.5; 2.6.3 is not checked because the 1.21 manifest uses 1.22-only
  `keys`/`onKey` props). Desktop 2.5 is no longer supported: the legacy SolidJS
  bundle was retired. Check the version in **Settings → About** and verify the
  panel in step 5 on the build you install.

  **Already using OpenCode Desktop?** Keep your current compatible build and
  skip the install commands below. Do not upgrade a running Desktop as part of
  Kanban setup. If you need a different release, verify before opening it with
  your existing profile that it preserves whether your native scheduled jobs
  are allowed to run. For example,
  [OpenCode 2.4.3](https://github.com/anomalyco/opencode/blob/v2.4.3/packages/core/src/config/normalize.ts#L505-L511)
  enables automations by default and ignores the old
  `experimental.automations: false` setting. If you cannot confirm the
  intended state, do not open the new release with that profile.

  **Fresh machine with no existing OpenCode profile?** Use the install commands
  below.
  Run `uname -m`: `x86_64` is x64 (`amd64` in the Debian filename); `aarch64`
  is ARM64. Choose the matching file. Run the following from its download
  directory; the examples are for x64:
  - **Ubuntu:** `sudo apt install ./opencode-desktop-linux-amd64.deb`, then
    open OpenCode from your app launcher.
  - **Arch:** `chmod u+x ./opencode-desktop-linux-x86_64.AppImage`, then
    `./opencode-desktop-linux-x86_64.AppImage` as your normal user. If it fails
    with a FUSE error, see the
    [official AppImage FUSE guide](https://docs.appimage.org/user-guide/troubleshooting/fuse.html)
    for Arch's `fuse2` package or the extract-and-run fallback. Keep the app's
    sandbox enabled.
- **OpenCode CLI:** Run `opencode --version` even if `opencode` is already
  installed. It must report **2.x** before you edit any OpenCode settings.
  V1 uses the same command name. If it reports 1.x, follow
  [Migrate from V1](https://opencode.ai/docs/migrate-v1) before installing V2.
  If the CLI is missing, use the [official CLI instructions](https://opencode.ai/docs/#cli):
  for example, `npm install -g @opencode/cli` after installing Node, or the
  standalone Linux binary if your npm install location is not user-writable.
  Recheck the version after installing. The CLI does not replace Desktop.
- **Git and Node.js with npm:** `git --version`, `node --version`, and
  `npm --version` should all print versions. Get Git with `sudo apt install git`
  on Ubuntu (run `sudo apt update` first if needed) or `sudo pacman -S --needed git`
  on an up-to-date Arch system. Use [Node.js 24 LTS](https://nodejs.org/en/download)
  or a newer supported LTS. Node 22 must be at least 22.12 for Vite; do not
  assume the distro's `nodejs` package is recent enough. `npx --yes bun --version`
  should also print a version. It can fetch the Bun runtime from npm without
  installing it globally.

Start Desktop with its own local server selected. Run `opencode service status`
as the same Linux user; make sure the CLI targets that server, not a remote or
standalone instance. Prefer matching CLI and Desktop versions.

### 2. Dry run: preview the paths and settings (no config writes)

```bash
config_dir="$HOME/.config/opencode"
plugin_dir="$config_dir/local-plugins/kanban"
printf 'Config directory: %s\nPlugin checkout: %s\n' "$config_dir" "$plugin_dir"
```

If your OpenCode already uses a different global configuration directory (for
example through an environment override), first confirm the actual directory used
by Desktop and the CLI. Set `config_dir` to that directory and set `plugin_dir`
again with the second line above. Do not set an override just for this install.

Use the existing `opencode.json` **or** `opencode.jsonc` in that directory; if
both exist, inspect both and confirm which file supplies your global plugin
settings before editing. If neither exists, plan to create `opencode.jsonc`.
Preview adding just `"./local-plugins/kanban"` to `plugins`. If you want a
display name other than the default `me`, preview the object shown below instead.
If an older entry, a discovered install under `plugins/`, or the target checkout
already exists, stop and resolve it before proceeding; don't add a second copy or
overwrite a checkout.

### 3. Clone, build and test before activating

```bash
(
  set -e
  mkdir -p -- "$config_dir/local-plugins"
  git clone https://github.com/jtmb/opencode-kanban.git "$plugin_dir"
  cd "$plugin_dir"
  git status --porcelain
  npx --yes bun install --frozen-lockfile
  npx --yes bun run verify
  git status --porcelain
)
```

Both Git status commands should print nothing. `verify` stamps the build id,
compiles the shared board rules into `gui/lib/core.js`, runs the Bun host-stub
and server tests, type checks, and runs the design check. Continue only if
everything exits 0 with a clean tree. `local-plugins/` is deliberately
outside the OpenCode `plugins/` auto-discovery directory: the build does not
activate it.

### 4. Back up, merge and reload

Set `config` in the shell to the file you chose (change `.jsonc` to `.json` if
appropriate). If it already exists, make a private backup before editing:

```bash
config="$config_dir/opencode.jsonc"
if [ -f "$config" ]; then
  (
    set -e
    backup=$(mktemp -- "$config.before-kanban.XXXXXX")
    cp -- "$config" "$backup"
    printf 'Backup: %s\n' "$backup"
  )
fi
```

Stop if the backup fails. In a text editor that supports JSON with comments
(JSONC), add one entry to the existing `plugins` array, or add the array if absent.
Do not replace the file or duplicate the key. Keep its other entries, settings
and comments. Use either `"./local-plugins/kanban"` for the default name or:

```json
{ "package": "./local-plugins/kanban", "options": { "user": "Your display name" } }
```

If this is a new file, use `{ "plugins": ["./local-plugins/kanban"] }`. Relative
plugin paths resolve from the config file that contains the entry, so the path
matches the checkout above.

Warn anyone using the same service before saving and reloading: the reload
rebuilds **every loaded location** and can cancel pending permission prompts
or forms in other chats.

```bash
opencode api post /api/location/reload
opencode plugin list
```

The reload succeeds with HTTP 204; the plugin list should show
`opencode-kanban` from the new local path. If the reload reports an error, still
check the list before doing anything more, and check that the CLI and Desktop
use the same server.

### 5. Check Desktop and roll back if needed

In **Settings → Extensions → Plugins**, check that `opencode-kanban` is active.
Open a chat in a disposable local project, open **Board**, add a test card, and
move it between columns (e.g. Todo to In Progress). Check for the Undo toast and
that the new column is still shown after reopening the board. Remove the test
card. The build and tests alone do not verify the packaged Desktop UI.

To roll back, remove only the entry you added (and the `plugins` key only if
you created it and it is empty). If the install created the config and nothing
else has changed, remove that new file; restore a backup wholesale only if it
will not erase later edits. Warn other users of the service, run
`opencode api post /api/location/reload` again, and confirm `opencode plugin list`
no longer lists the local install. You can then remove the new clone if it has
no work you need. Removing the plugin does not delete saved boards.

## What this changes

| Change | Where |
| --- | --- |
| Installs dependencies | `plugins/kanban/node_modules`, the lockfile unchanged |
| Checks generated files | `plugins/kanban/gui/lib/core.js` and `plugins/kanban/src/build-id.ts` match `src/` |
| Adds one plugin entry (optional `user` name) | `~/.config/opencode/opencode.jsonc` |
| Restarts the background service | the running OpenCode install |
| Adds the agents Reviewer, Docs and Memories, unless you have your own | the running server; no file is written |
| Stores boards | the OpenCode server's plugin storage for the current project |

### Repository-local Board snapshots (in development)

The server's Board storage remains authoritative. The repository-local
checkpoint saves a second copy under `.kanban/` after successful Board
writes, including updates received from an existing sync connection. It
does not import the file, connect a project to GitHub, or publish anything
by itself. Existing installations and shared bindings remain unchanged.

The checkpoint requires a separate owner-private `repo-local.json` beside
`sync.json`, with an exact project key and absolute checkout path. The
checkout must be the one OpenCode serves and its `.kanban/` directory must
be Git-ignored before approval. For a fresh connection, confirming **Review checkout**
saves the approval file for you on the server. Open a session at the Git root, open the Board's GitHub Sync
settings, choose **Board storage → Repository-local .kanban/**, enter
`owner/repository` and choose **Review checkout**. Review makes no changes.
If prompted, check the proposed changes before **Prepare storage**:

- For a fresh checkout without an ignore rule, add `/.kanban/` to
  `.git/info/exclude` on this computer, not to the team's `.gitignore`.
- For a private repository with verified write access and no `kanban/data`,
  create that branch with only an empty board index. It inherits no code
  or history from the default branch. This is not a migration or repair.

Preparation is separate from approval. Its changes remain if you cancel
later. If interrupted, review again to see what remains; do not delete
an existing branch or publish a replacement board. Verify the displayed folder,
repository and branch before **Approve checkout**. The server picks up the
approval without a restart. Approval enables the local copy and previews
the shared destination; it does not replace or publish your board. Confirm
**Join** for an existing registration or **Seed** for first publication
only. If you cancel that second step the checkout approval remains.
Removing approval takes effect on plugin reload.
Only one OpenCode server process should checkpoint a given checkout; the
writer lock is not shared across processes.

Within one server, changing the approved checkout replaces its sync worker
even when the repository and branch stay the same. A timeout reports a slow
check, but the next worker waits for any outstanding request to finish.

It creates no credential, no external service and no window-local board. A board
belongs to the project and lives on the server that owns the session.

### Moving an existing board

This procedure is only for a **private repository dedicated to board data**
with an existing registered board on `main`. It is not for a source
repository, a new connection or a change of project. It does not enable
the local snapshot described above. The server keeps the same board ID,
replica identity (the ID of this installation), queue and last confirmed
commit. The logical path shown in diagnostics can still be `boards/...`;
the physical path in Git becomes `.kanban/boards/...`.

1. Confirm the repository name, numeric GitHub ID, readers and branch.
   Check the saved project ID and board ID on **both** computers. Stop if
   they differ or either computer lacks its original identity, saved
   remote board or confirmed commit. Keep the original connection mode:
   **Seed** on the computer that created the board and **Join** on a
   computer that joined it. On each computer the owner settings and
   saved connection must agree, with no pending setup approval. The move
   only resumes sync. Never run setup again or generate a new identity.
2. Install compatible clients everywhere first. Include background
   workers, not just visible windows. Back up the private settings,
   installation identity and board storage outside Git. Check for
   pending edits, conflicts and quarantined changes. Stop writes and
   pause the active workers after they settle. Leave unrelated paused
   projects alone.
3. Verify the current Git commit and all files at that commit. Move
   `boards/`, `receipts/` and the legacy `board.json` marker together
   under `.kanban/`, preserving their contents and all unrelated files.
   Do not edit the paths inside the index. Use one commit whose parent
   is the verified tip. If the tip changed, stop and reconcile first.
   Do not force-push, reset the branch or copy a stale rehearsal tree.
4. Before resuming either client, verify the new tree and record the
   exact migration commit on both hosts. Keep `sync.json` pointed at
   the original board. Do not use the new-board `kanban/data` setup.
5. With workers stopped, install two separate owner-only files beside
   `sync.json`: `moved-layout.json` and `moved-layout.lock.json`. Both
   must contain the same JSON. Use the existing project key, board ID,
   numeric repository ID as a string, repository name and the full
   40-character migration commit hash, not a later tip:

   ```json
   {
     "version": 1,
     "projects": {
       "<project-key>": {
         "boardId": "<board-id>",
         "repo": { "id": "<numeric-id>", "nameWithOwner": "<owner>/<repo>" },
         "branch": "main",
         "migrationCommit": "<migration-commit>"
       }
     }
   }
   ```

   Restrict access to the owner (mode `0600` on Linux). A missing
   partner or conflicting approval stops sync. Both absent selects
   ordinary storage on startup, so never remove both while the board
   is nested. Restart compatible workers and resume only the previously
   active connection.
6. Verify both computers read the same board, including previous
   receipt files, comments and activity. Check an ordinary edit in
   each direction in the open Desktop Board. Matching saved counts
   alone do not establish that an open panel updated.

**Other clients must Join, not Seed.** A client that connects to this
repository after the move must Join the existing project in GitHub Sync
settings. The board now lives under `.kanban/`, so a root Seed is refused
with a message naming the nested path and telling you to Join. The offline
queue migration refuses the same way before it plans a backup or writes
anything.

If a check fails, leave the writers paused and keep the backups. A
rollback must preserve any changes made after the move: verify the
current tip and move the **current** subtrees back in a new commit.
Coordinate both clients before restoring the original path settings.
Do not use the earlier board copy to overwrite newer work.

### Joining a moved board from a new client

A brand-new computer joins the already moved board. It never Seeds, never
replaces an existing connection and never copies another computer's identity.
A client that already has a saved connection, receipt, remote snapshot,
pending edits, conflicts or local board data is not new: it must resume its
existing connection instead, and a fresh Join is refused for it.

1. Confirm the project key, board ID, numeric repository ID, repository name
   and the full 40-character migration commit with the owner. The migration
   commit is the commit that moved the files, not a later tip.
2. With the client stopped, install the same two owner-only files described
   in step 5 of [Moving an existing board](#moving-an-existing-board) beside
   `sync.json`: `moved-layout.json` and `moved-layout.lock.json`. Both must
   contain the same JSON for this project key. They are the approval pair: a
   missing partner or a different value in either file refuses the connection,
   and a misspelled project key cannot authorize this board. The commit is an
   ancestry floor: the client proves the current head descends from it rather
   than pinning the board to that tree.
3. In `sync.json` for this project, save Join settings with **no**
   `approval` key: `mode: "join"`, `paused: false`, the approved repository,
   `branch: "main"`, the approved board ID and a display name. A pending setup
   approval (`{ head, version }`) is refused by preview and by bind, because
   the moved worker rules would reject it immediately after binding.
4. Preview, then bind with the headless route in
   [Headless setup without the Settings page](docs/ARCHITECTURE.md#headless-setup-without-the-settings-page).
   A draft preview with the repository and branch can resolve the target
   before settings exist and returns the Join config; save that config (step
   3), preview again, then `syncBind`. Preview writes nothing. Bind installs
   the verified shared snapshot and the binding locally in one write.
5. Expect a read-only bootstrap. Preview and bind read through a moved
   transport that keeps the approved repository, branch, board and ancestry
   checks but refuses every commit, so the Join cannot Seed, create, publish
   or delete. The worker's writable transport is used only after the binding
   exists.
6. Expect one **new** installation identity. It is created once and must be
   unique against every replica ID the shared board has already accepted.
   Never copy `identity-*.json` from another server: a bound client only
   reuses its own saved ID and a missing one is refused, not regenerated. If
   the install fails, only an identity this attempt created is removed (or the
   exact prior file bytes restored), and the Join can be retried.
7. Check the board opens with the shared cards, comments and columns and the
   worker reaches **Connected**; the Join itself published nothing.

**No Seed.** A moved board is only joined. A root Seed is refused with a
message naming the nested path, a pending setup approval is refused, and a
project that has both a moved-layout approval and a repository-local checkout
approval is refused until one is removed.

**Desktop GUI limit.** The Desktop GitHub Sync page has no controls for the
moved-layout approval pair, and its first-connection flow saves a pending
setup approval before binding, which a moved Join refuses. Install the Join
settings without an approval first (step 3); the Desktop dialog alone does not
complete a fresh moved Join.

## Prerequisites

| Requirement | Check | Expected |
| --- | --- | --- |
| OpenCode Desktop 2.6.4 or later (Psychoscript GUI) | **Settings → About** | 2.6.4+ Desktop build |
| OpenCode V2 CLI | `opencode --version` (or use the Desktop CLI path shown below) | 2.x before editing settings; for 1.x, see [Migrate from V1](https://opencode.ai/docs/migrate-v1) |
| Bun, fetched by `npx` (Node 20 or newer provides `npx`) | `npx --yes bun --version` | a version prints |
| The server half loaded on the server that owns the session | the plugin list after setup | `opencode-kanban` listed |

`npx --yes bun` fetches Bun when it is not installed; no global Bun is required.

## 1. Inspect (read-only)

```sh
git -C plugins/kanban status --porcelain
```

Expected: empty, or only changes the owner intends to ship. A dirty `src/` means
the bundle would not match the reviewed source; stop and report.

Read the `plugins` array of the config for an existing kanban entry and ask for
the display name if the owner has not given one. Do not invent one.

## 2. Dry run (no writes)

1. Show the owner the entry:

   ```jsonc
   { "package": "./plugins/kanban", "options": { "user": "<owner's name>" } }
   ```

2. Back up the config:
   `cp ~/.config/opencode/opencode.jsonc ~/.config/opencode/opencode.jsonc.bak`
   (Windows: `Copy-Item`).

3. Install and type-check without loading the plugin:

   ```sh
   cd plugins/kanban
   npx --yes bun install --frozen-lockfile
   npx --yes bun run typecheck
   ```

Expected: the lockfile is unchanged and the type check exits 0.

## 3. Apply

```sh
npx --yes bun run build
```

Merge the entry into the existing `plugins` array and restart the service:

```powershell
& "$env:LOCALAPPDATA\Programs\ai.opencode.desktop\resources\opencode-cli.exe" service restart
```

On macOS run `opencode service restart`.

## 4. Verify

On a disposable new board, open **Hooks**. Expect **Default hooks in new
chats** on, Review gate and Docs and memory maintenance **Enabled**, and Delivery check
and Reviewer approval **Always on**. No extra installer
step is required. Disabling or deleting a rule survives reopening; **Add
default hooks** restores missing rules. Do not reset an existing board to
seed defaults. Test a saved rule with a sample card: the preview must not
start a chat or add a run. Leave webhook permissions off unless the owner
approves both the action and destination. See [Board hooks](docs/HOOKS.md).

```sh
npx --yes bun run verify
git diff --exit-code HEAD -- gui/lib/core.js src/build-id.ts
```

Expected: `build`, the test suite, `typecheck` and `scripts/design-check.mjs` all
pass. The second command must exit 0 with no changes. A rebuild can update a
stale local generated file while leaving the committed one stale; do not
distribute that revision if the files differ. The suite uses a stub host for
the GUI; it does not prove a packaged-Desktop interaction.

In the running app:

- **Settings → Extensions → Plugins** lists `opencode-kanban` as active.
- The side panel opens a board for the current project.
- Creating a card and moving it between columns survives a reload, and the move
  shows an Undo toast.

## 5. Roll back

1. Restore the config from the backup and reload or restart the service.
2. Optionally delete the checkout's `node_modules`.

Boards already saved in the project's plugin storage are not deleted by removing
the plugin; they become invisible until it is loaded again.

## Delivery Assurance

Kanban loads Delivery Assurance (until 2026-12-31 Plan Accountability) by default. No separate planning plugin is
needed. To keep the board but turn off the planning prompts, skill, reminder,
and tool, merge `"options": { "planning": false }` into the existing Kanban
entry without dropping its other options. Set `blockCommit: true` only if you
want to deny commits and pushes while a delivery check is pending; it is off
by default. `planning: false` also disables that rule.

On Arch and Ubuntu, follow the Linux setup above for the Kanban entry. Use
OpenCode V2 with the Plan and Build agents and support for `@opencode/plugin`
2.3.2. Confirm `opencode --version`, `node --version`, `npm --version`, and
`git --version`. Node.js 22.6+ and npm are needed for the local planning checks.
From the Kanban package, run `npx --yes bun run check:all` and
`npx --yes bun run typecheck`; both should exit 0. The planning layer has no
additional Desktop bundle or OS-specific helper.

Read back the current host without starting a chat:

```sh
opencode api get /api/plugin
opencode api get /api/agent/plan
opencode api get /api/agent/build
opencode api get /api/skill
```

Expect `opencode-kanban` without a separate `plan-accountability` plugin,
one Plan appendix and one Build appendix, and the `delivery-assurance` skill
from Kanban's `skills/delivery-assurance/SKILL.md`. If an explicit refresh is
needed, announce that it rebuilds every loaded location and can cancel pending
prompts, then run `opencode api post /api/location/reload` and read back again.
To roll back an option change, restore only that option and repeat the read-back.
See [Delivery Assurance](docs/DELIVERY-ASSURANCE.md) for the whole process and its files.

### Preserve pending planning checks

Use this only when replacing the old `plan-accountability` plugin. The
temporary exporter keeps that ID to read its storage; Kanban runs normally
without it. Never publish or paste the transfer file: it contains local paths
and session IDs. Choose a file that does not exist yet in a private, existing
local directory. Use the same absolute or `~/` path throughout; plain relative
paths are rejected.

1. Replace the old plugin's registration with a temporary entry pointing to
   Kanban's `migration/legacy-planning-state` directory, with option
   `exportTo` set to the transfer path. Resolve the package path from the
   containing config. If the old package was also auto-discovered, move it
   out of the discovery directory first so only the exporter uses its ID.
2. Announce and reload, then verify that the exporter created a version-1
   transfer file. The export does not change the old records and will not
   overwrite an existing file.
3. Remove the temporary exporter registration and add `planningLegacyState`
   to the existing Kanban options, pointing to the transfer file. Announce
   and reload. Check for `legacy planning state imported` and verify that a
   previously pending session still reports its pending paths in
   `delivery_check`. The log reports a count, not the paths. If Kanban logs
   that it could not update reminders, reload with the same transfer file:
   it retries the reminders using the paths still pending at that point.
4. Once verified, remove the temporary option and delete the transfer file.
   On failure, keep the source records and file, correct the configuration,
   then reload with the same file. Kanban resumes the transfer without restoring
   work checked after it was imported. Do not remove the option while relying
   on an unverified import.

## What this does not do

- It does not install OpenCode Desktop.
- It does not create the project; the board follows the session's project.
- It does not enable Swarm. Cross-node boards appear only when Swarm is
  installed, and the local board works without it.
- It does not migrate a board that an older build stored in the window; the
  README's upgrade note covers that path.
