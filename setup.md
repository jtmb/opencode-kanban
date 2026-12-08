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

- **OpenCode Desktop:** This plugin is built against the OpenCode 2.3.2 SDK
  (the packages it uses to talk to Desktop and the server). Check **Settings →
  About** and use a Desktop release compatible with that API. The
  [official Desktop downloads](https://opencode.ai/docs/#desktop) offer the
  latest build, not necessarily 2.3.2. A 2.x version alone does not prove
  compatibility; verify the panel in step 5 on the build you install.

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
  test -s dist/gui-experimental.cjs
  git status --porcelain
)
```

Both Git status commands should print nothing. `verify` runs the GUI build, Bun
tests, type check, and design check. Continue only if everything exits 0 and
`dist/gui-experimental.cjs` exists and is nonempty. `local-plugins/` is deliberately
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
| Builds the Desktop bundle | `plugins/kanban/dist/gui-experimental.cjs` |
| Adds one plugin entry (optional `user` name) | `~/.config/opencode/opencode.jsonc` |
| Restarts the background service | the running OpenCode install |
| Stores boards | the OpenCode server's plugin storage for the current project |

It creates no credential, no external service and no window-local board. A board
belongs to the project and lives on the server that owns the session.

## Prerequisites

| Requirement | Check | Expected |
| --- | --- | --- |
| OpenCode Desktop with the 2.3.2 GUI plugin API | **Settings → About** | a compatible Desktop build |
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

```sh
npx --yes bun run verify
```

Expected: `build`, the test suite, `typecheck` and `scripts/design-check.mjs` all
pass and the command exits 0. The suite uses a stub host for the GUI; it does not
prove a packaged-Desktop interaction.

In the running app:

- **Settings → Extensions → Plugins** lists `opencode-kanban` as active.
- The side panel opens a board for the current project.
- Creating a card and moving it between columns survives a reload, and the move
  shows an Undo toast.

## 5. Roll back

1. Restore the config from the backup and restart the service.
2. Optionally delete `dist/gui-experimental.cjs` and `node_modules`.

Boards already saved in the project's plugin storage are not deleted by removing
the plugin; they become invisible until it is loaded again.

## Planning and delivery gate

Kanban loads Plan Accountability by default. No separate planning plugin is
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
one Plan appendix and one Build appendix, and the `plan-accountability` skill
from Kanban's `skills/plan-accountability/SKILL.md`. If an explicit refresh is
needed, announce that it rebuilds every loaded location and can cancel pending
prompts, then run `opencode api post /api/location/reload` and read back again.
To roll back an option change, restore only that option and repeat the read-back.
See [Planning and delivery gate](docs/PLANNING.md) for the tool contract and files.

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
