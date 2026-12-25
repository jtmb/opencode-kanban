// OpenCode 2.6 migration, plan item K3: the Psychoscript GUI shell in plugins/kanban/gui.
// Loads gui/ through the vendored host stub (tests/psychoscript-host.cjs, a copy of
// scripts/psychoscript-host-stub/psychoscript-host.cjs; check-vendored.mjs reports drift). Proves the manifest is
// a valid contract 1.21 manifest with only `server-write`, that each K3 entry point is registered under its old
// id, and the panel's first states, and that every hand-written GUI file stays within ES2019. The views (K4) are
// tested in tests/gui_views.test.mjs. No Desktop, no server, no network.
// Run: node --test tests/gui_shell.test.mjs   (bun test runs it too)
import { test } from "node:test"
import assert from "node:assert/strict"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)
const { createHost, findByKey, findByType, fire, textOf } = require("./psychoscript-host.cjs")
const gui = join(dirname(fileURLToPath(import.meta.url)), "..", "gui")
const { VIEWS, viewOf } = require(join(gui, "lib", "views.js"))

async function started(services) {
  const host = createHost({ root: gui, library: "es2019", services })
  await host.startWindow()
  return host
}

test("the manifest is contract 1.21 with the server-write and workspace-write capabilities and the legacy stores", () => {
  const host = createHost({ root: gui })
  assert.deepEqual(host.warnings, [])
  assert.equal(host.manifest.id, "opencode-kanban")
  assert.equal(host.manifest.contract, "1.21")
  // workspace-write: Export board saves to the downloads folder (Workspace.SaveDownloadAsync).
  assert.deepEqual(host.manifest.capabilities, ["server-write", "workspace-write"])
  assert.equal(host.manifest.app, undefined, "Kanban has no app half: everything privileged is on the server")
  assert.deepEqual(host.manifest.stores.map((store) => [store.name, store.scope]), [["sidebar-order", "global"], ["prefs", "global"], ["index", "global"]])
  // The stub validates only part of plugin.schema.json, so the settings_search shape is pinned here.
  assert.deepEqual(host.manifest.settings_search.map((entry) => entry.id), ["github-sync", "kanban-sync-interval", "kanban-hook-permissions"])
  for (const entry of host.manifest.settings_search) {
    assert.equal(entry.page, "github-sync")
    assert.equal(typeof entry.title, "string")
    assert.deepEqual(Object.keys(entry).filter((key) => !["id", "page", "title", "description", "keywords"].includes(key)), [])
  }
  const pkg = JSON.parse(readFileSync(join(gui, "..", "package.json"), "utf8"))
  assert.equal(host.manifest.version, pkg.version)
})

test("each K3 entry point is registered under its old id", async () => {
  const host = await started()
  const ids = (kind) => host.contributionsOf(kind).map((c) => c.spec.id)
  assert.deepEqual(ids("AddPanel"), ["main"])
  assert.deepEqual(ids("AddMenuItem"), ["open"])
  assert.deepEqual(ids("AddCommand"), ["open", "find", "card", "open-card"])
  // K7: the location menu's Add card… and the sidebar's Board row join the header button.
  assert.deepEqual(ids("AddSlot"), ["header", "location-menu", "sidebar"])
  assert.equal(host.find("AddSlot", "location-menu").spec.at, "session.location.menu")
  // Owner 2026-12-19: the Board row belongs up top with New session, Home, Search and Automations, not below the list.
  assert.equal(host.find("AddSlot", "sidebar").spec.at, "sidebar.section")
  assert.equal(host.find("AddSlot", "sidebar").spec.order, 21)
  assert.deepEqual(ids("AddSettingsPage"), ["github-sync"])

  const panel = host.find("AddPanel", "main").spec
  assert.equal(panel.title, "Board")
  assert.deepEqual(panel.mobile, { title: "Board", order: 46, kind: "menu", icon: "task" })
  const menu = host.find("AddMenuItem", "open").spec
  assert.equal(menu.menu, "session.panel")
  assert.equal(menu.keybind, "opencode-kanban.open")
  const command = (id) => host.find("AddCommand", id).spec
  assert.equal(command("open").bind, "mod+shift+k")
  assert.equal(command("find").bind, "mod+shift+j")
  assert.deepEqual(command("card").slash, { name: "card", arguments: true })
  assert.deepEqual(command("open-card").slash, { name: "card-open", arguments: true })
  assert.equal(host.find("AddSlot", "header").spec.at, "session.header")
  const page = host.find("AddSettingsPage", "github-sync").spec
  assert.equal(page.title, "Kanban GitHub Sync")
  assert.deepEqual(page.entries.map((entry) => entry.id), ["github-sync", "kanban-sync-interval", "kanban-hook-permissions"])
})

test("the panel draws No project yet without a chat, then Loading board while the chat's board is read", async () => {
  const host = await started()
  try {
    const panel = host.find("AddPanel", "main")
    const base = { active: true, placement: "side", width: 640, height: 800 }
    assert.match(textOf(host.render(panel, { ...base, sessionId: "", directory: "" })), /No project yet/)
    const tree = host.render(panel, { ...base, sessionId: "ses_fixture", directory: "/fixture" })
    assert.match(textOf(tree), /Loading board/)
    // One memo for the whole panel; tests/gui_views.test.mjs drives the views (K4).
    assert.deepEqual(host.view.memos.map((memo) => memo.key), ["kanban"])
  } finally {
    host.dispose()
  }
})
test("commands open the panel; find, add and open-card leave a request for the panel of the routed chat", async () => {
  const host = await started({ Sessions: { Routed: () => ({ id: "ses_fixture" }) } })
  const opened = () => host.calls.filter((call) => call.path === "Layout.OpenPanel").map((call) => call.args[0])
  const request = () => host.service("Store").Memory("request", null).Get()
  host.find("AddCommand", "open").spec.run()
  host.find("AddMenuItem", "open").spec.run()
  assert.deepEqual(opened(), ["main", "main"])
  assert.equal(request(), null)

  // Each request names the routed chat and carries a nonce of its own (Store.Memory is shared by every window).
  const plain = () => { const r = request(); return { kind: r.kind, value: r.value, sessionId: r.sessionId } }
  const nonces = new Set()
  host.find("AddCommand", "card").spec.run("  Write the K4 views  ")
  assert.deepEqual(plain(), { kind: "create", value: "Write the K4 views", sessionId: "ses_fixture" })
  nonces.add(request().nonce)
  host.find("AddCommand", "open-card").spec.run("mxs4fjqb")
  assert.deepEqual(plain(), { kind: "open", value: "mxs4fjqb", sessionId: "ses_fixture" })
  nonces.add(request().nonce)
  host.find("AddCommand", "find").spec.run()
  assert.deepEqual(plain(), { kind: "find", value: "", sessionId: "ses_fixture" })
  nonces.add(request().nonce)
  host.find("AddCommand", "find").spec.run()
  nonces.add(request().nonce)
  assert.equal(nonces.size, 4, "a repeated request gets a new nonce")
  assert.equal(opened().length, 6)

  const header = host.render(host.find("AddSlot", "header"), { sessionId: "ses_fixture" })
  assert.equal(header.type, "button")
  assert.equal(header.props.text, "")
  assert.equal(header.props.icon, "task")
  assert.equal(header.props.label, "Board")
  assert.equal(header.props.help, "Board")
  fire(header)
  assert.equal(opened().length, 7)
  // Commands open the routed chat's panel (the default); the header opens its own chat's (OpenPanel's sessionId).
  const options = host.calls.filter((call) => call.path === "Layout.OpenPanel").map((call) => call.args[1])
  assert.deepEqual(options, [undefined, undefined, undefined, undefined, undefined, undefined, { sessionId: "ses_fixture" }])
  assert.ok(findByType(host.render(host.find("AddSettingsPage", "github-sync"), {}), "settingsList"))
})

test("viewOf keeps the three views and maps anything else to the board", () => {
  assert.deepEqual(VIEWS.map((view) => view.id), ["board", "list", "timeline"])
  for (const id of ["board", "list", "timeline"]) assert.equal(viewOf(id), id)
  for (const value of [undefined, null, "", "Board", "calendar", 3]) assert.equal(viewOf(value), "board")
})

test("the GUI folder uses no Electron, Node, SolidJS or legacy GUI module (plan DoD 2)", () => {
  const files = []
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else if (path.endsWith(".js")) files.push(path)
    }
  }
  walk(gui)
  assert.ok(files.length >= 2)
  for (const file of files) {
    const text = readFileSync(file, "utf8")
    assert.doesNotMatch(text, /require\("(electron|node:|solid-js)|@opencode\/plugin\/gui\b/, file)
  }
})

test("every hand-written GUI file stays within ES2019, the compiled core's level until the live probe (M0.1)", async () => {
  // A file within ES2019 compiles to the same code for an ES2019 target as for the newest one; `?.`, `??` or any
  // later syntax is rewritten for ES2019 and so differs.
  const { transformWithEsbuild } = await import("vite")
  const compile = async (code, file, target) => (await transformWithEsbuild(code, file, { target, loader: "js" })).code
  assert.notEqual(await compile("a?.b ?? c", "probe.js", "es2019"), await compile("a?.b ?? c", "probe.js", "esnext"), "the check sees ES2020")
  const files = []
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else if (path.endsWith(".js") && name !== "core.js") files.push(path)
    }
  }
  walk(gui)
  assert.ok(files.length >= 12, `found ${files.length} GUI files`)
  for (const file of files) {
    const code = readFileSync(file, "utf8")
    assert.equal(await compile(code, file, "es2019"), await compile(code, file, "esnext"), `${file} uses syntax newer than ES2019`)
  }
})

test("with no routed chat, find, add and open-card say so, store no request and do not open the panel", async () => {
  const host = await started({ Sessions: { Routed: () => null } })
  for (const [id, input] of [["find"], ["card", "x"], ["open-card", "y"]]) host.find("AddCommand", id).spec.run(input)
  assert.equal(host.service("Store").Memory("request", null).Get(), null)
  assert.equal(host.calls.filter((call) => call.path === "Layout.OpenPanel").length, 0)
  assert.equal(host.toasts.length, 3)
  assert.deepEqual(host.toasts[0], { variant: "error", title: "Open a chat first", description: "The board belongs to the project of the chat you run this from." })
  host.dispose()
})
