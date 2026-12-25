// OpenCode 2.6 migration, plan item K6: the GitHub Sync settings page in the Psychoscript GUI (gui/lib/sync-page.js
// and sync-page-view.js). The page calls the chosen project's server: sync* methods and the owner-checked settings*
// methods that replace the legacy Desktop IPC. Loads gui/ through the vendored host stub at the ES2019 library level
// with a fake server that keeps a synthetic sync configuration. Synthetic data only.
// Run: node --test tests/gui_sync_page.test.mjs   (bun test runs it too)
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)
const { createHost, findAll, findByKey, fire, textOf } = require("./psychoscript-host.cjs")
const gui = join(dirname(fileURLToPath(import.meta.url)), "..", "gui")
const core = require(join(gui, "lib", "core.js"))

const settle = async (rounds = 24) => { for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve)) }
const SESSIONS = [
  { id: "ses_a", serverId: "local", directory: "/work/app", title: "A" },
  { id: "ses_b", serverId: "local", directory: "/work/other", title: "B" },
  { id: "ses_child", serverId: "local", directory: "/work/app", parentId: "ses_a", title: "child" },
]
const CONFIG = { repo: { id: "R_1", nameWithOwner: "acme/boards" }, branch: "main", path: "boards/app.json", repoLocal: false, boardId: "b1", intervalMs: 30000, paused: false, mode: "seed" }
const OFF = { state: "off", lastCheckAt: null, nextRetryAt: null, pending: 0, conflicts: 0 }

function preview(over = {}) {
  return Object.assign({
    config: { repo: { id: "R_1", nameWithOwner: "acme/boards" }, branch: "main", path: "boards/app.json", repoLocal: false, boardId: "b1" },
    account: "octo", writeAccess: "verified", remotePresent: false, localEmpty: false, reconnect: false,
    local: { cards: 2, comments: 1 }, remote: null, quarantine: 0,
    excluded: { sessionLinks: 0, commentSessions: 0, notifications: 1, rewrittenTexts: 0 },
    version: 3, head: "abc",
  }, over)
}

function fakeServer(options) {
  const calls = []
  const state = { config: options.config, bound: !!options.bound, status: options.status || OFF, preview: options.preview || preview(), approved: false, prepared: false }
  const listeners = []
  const answer = (output) => ({ ok: true, status: 200, json: { output }, text: "" })
  const refuse = (type, message) => ({ ok: false, status: 400, json: { type, message }, text: "" })
  return {
    calls,
    state,
    async RpcAsync(rpcId, method, input, opts) {
      calls.push({ method, input, opts })
      const projectID = input && input.sessionID === "ses_b" ? "proj-b" : "proj-a"
      switch (method) {
        case "syncInfo": if (options.infoFails) return refuse("board_error", "sync info store locked"); return answer(Object.assign({ projectID, bound: state.bound, retained: false }, state.config ? { config: state.config } : {}, state.approved ? { approvedDataBranch: "kanban/data" } : {}))
        case "settingsCheckout": {
          const expected = { checkout: "/work/app", id: "R_2", nameWithOwner: "acme/app" }
          if (!state.prepared && !input.prepare) return answer(Object.assign({}, expected, { preparation: { projectID, defaultBranch: "main", exclude: true, createBranch: true } }))
          if (input.prepare) { state.prepared = true; return answer(expected) }
          state.approved = true
          state.preview = preview({ config: { repo: { id: "R_2", nameWithOwner: "acme/app" }, branch: "kanban/data", path: "", repoLocal: true, boardId: "b1" } })
          return answer(expected)
        }
        case "syncStatus": return options.statusFails ? refuse("board_error", "sync worker unavailable") : answer({ projectID, status: state.status })
        case "settingsAccess":
          if (options.accessFails) return refuse("board_error", "permission store locked")
          return answer(options.readOnly
            ? { owner: false, code: "not-owner", reason: "Another chat owns these settings.", failed: "session", detail: "ses_x" }
            : { owner: true, code: "owner", reason: "You can change these settings." })
        case "settingsRead": return answer({ projects: [] })
        case "hookPermissions": {
          const change = input.change && JSON.parse(input.change)
          if (change) state.permissions = { ...change, revision: change.revision + 1 }
          return answer({ result: JSON.stringify({ revision: 2, grants: [], destinations: [],
            candidates: ["https://events.example.org/kanban"], ...state.permissions }) })
        }
        case "syncPreview":
          if (input.draft && input.draft.repository === "acme/missing") return refuse("board_error", "GitHub could not find acme/missing.")
          return answer({ projectID, preview: state.preview })
        case "read": return answer({ projectID, doc: core.encodeBoard(core.emptyBoard()), version: 3 })
        case "settingsBackup": return answer({ backup: "backup-2026-12-18.json" })
        case "settingsWrite":
          if (options.writeFails) return refuse("board_error", "disk full")
          if (!options.pauseStuck) state.config = Object.assign({ intervalMs: 30000 }, input.config)
          return answer({ saved: true })
        case "syncBind": state.bound = true; state.status = Object.assign({}, OFF, { state: "connected" }); return answer({ projectID, status: state.status })
        case "syncReload": if (options.reloadFails) return refuse("board_error", "reload failed"); return answer({ projectID, status: state.status })
        case "settingsRemove": state.config = undefined; return answer({ removed: true })
        case "syncDisconnect": state.bound = false; return answer({ projectID, status: OFF })
        case "syncNow": return answer({ projectID, status: state.status })
        case "syncConflicts":
          return answer({ projectID, version: 7, conflicts: [{ id: "c1", entity: { kind: "card", id: "k1" }, field: "title", kept: "Kept title", attempted: "Theirs", reason: "Both changed the title.", actor: "bo", createdAt: "2026-12-18T00:00:00.000Z", canReapply: true }] })
        case "mutate": return answer({ doc: core.encodeBoard(core.emptyBoard()), version: 8 })
        default: return refuse("board_error", `no ${method}`)
      }
    },
    OnEvent(name) { return { Connect(fn) { listeners.push({ name, fn }); return { Connected: true, Disconnect() {} } } } },
    emit(name, data) { for (const l of listeners) if (l.name === name) l.fn({ data }) },
    IsLocal: () => true,
  }
}

async function withPage(options, run) {
  const server = fakeServer(options)
  const confirms = []
  const selects = []
  const host = createHost({
    root: gui,
    library: "es2019",
    options: { user: "tester" },
    services: {
      Server: server,
      Dialog: {
        Open() {}, Close() {},
        ConfirmAsync: async (spec) => { confirms.push(spec); return options.confirm === undefined ? true : options.confirm },
        SelectAsync: async (spec) => { selects.push(spec); return options.pick === undefined ? null : options.pick },
      },
      Sessions: { List: () => SESSIONS, Routed: () => (options.noRouted ? null : SESSIONS[0]) },
      Servers: { Endpoint: (key) => ({ url: `http://${key || "local"}`, sameMachine: !options.remote }) },
    },
  })
  await host.startWindow()
  const page = host.find("AddSettingsPage", "github-sync")
  const draw = () => host.render(page, {})
  draw()
  await settle()
  const p = {
    host, server, confirms, selects, draw,
    calls: (method) => server.calls.filter((c) => c.method === method),
    row: (id) => findByKey(draw(), id),
    toast: () => host.toasts.at(-1),
  }
  try { await run(p) } finally { host.dispose() }
}

test("with no routed chat the page asks for a project; the picker lists one row per project and choosing one checks it", () => withPage({ noRouted: true, pick: "local\n/work/other" }, async (p) => {
  let tree = p.draw()
  assert.equal(findByKey(tree, "kanban-sync-state").props.title, "Choose a project")
  assert.equal(findByKey(tree, "pick-project").props.text, "Choose a project")
  assert.ok(findByKey(tree, "automatic-after"))
  fire(findByKey(tree, "pick-project"))
  await settle()
  assert.deepEqual(p.selects[0].options.map((o) => [o.label, o.description]), [["app", "local · /work/app"], ["other", "local · /work/other"]], "a child session adds no row")
  p.draw()
  await settle()
  tree = p.draw()
  assert.equal(findByKey(tree, "pick-project").props.text, "other")
  assert.deepEqual(p.calls("settingsAccess").map((c) => c.input), [{ sessionID: "ses_b", projectID: "proj-b" }])
  assert.deepEqual(p.calls("settingsAccess")[0].opts, { directory: "/work/other", server: "local" })
}))

test("an owner without a configuration tests the connection, sees the preview and seeds after a confirmation with the backup", () => withPage({}, async (p) => {
  let tree = p.draw()
  assert.equal(findByKey(tree, "kanban-sync-state").props.title, "Not connected")
  assert.equal(findByKey(tree, "test").props.disabled, true, "Enter a repository first")
  findByKey(tree, "repo-field").props.editor.SetText("https://github.com/acme/boards/")
  fire(findByKey(p.draw(), "test"))
  await settle()
  assert.deepEqual(p.calls("syncPreview").at(-1).input, { sessionID: "ses_a", draft: { repository: "acme/boards", branch: "" } })
  tree = p.draw()
  assert.equal(findByKey(tree, "kanban-sync-state").props.title, "Ready to connect")
  assert.equal(findByKey(tree, "preview-target").props.description, "acme/boards · main · boards/app.json")
  assert.equal(findByKey(tree, "connect-button").props.text, "Seed")
  assert.equal(findByKey(tree, "connect-button").props.variant, "contrast")
  fire(findByKey(tree, "connect-button"))
  await settle()
  assert.equal(p.confirms[0].title, "Seed from this board?")
  assert.match(p.confirms[0].body, /Local backup: backup-2026-12-18\.json\.$/)
  assert.equal(p.confirms[0].destructive, true)
  assert.equal(p.calls("settingsWrite").at(-1).input.config.mode, "seed")
  assert.equal(p.calls("syncBind").length, 1)
  tree = p.draw()
  assert.equal(findByKey(tree, "kanban-sync-state").props.title, "Connected")
  assert.ok(findByKey(tree, "sync-now"))
}))

test("a bad repository, a bad branch and a server refusal are reported in the message row", () => withPage({}, async (p) => {
  const tree = p.draw()
  findByKey(tree, "repo-field").props.editor.SetText("not a repo")
  fire(findByKey(p.draw(), "test"))
  await settle()
  assert.equal(findByKey(p.draw(), "kanban-sync-message").props.description, "Error: Enter owner/name or a GitHub repository URL without credentials.", "legacy errorText wording")
  findByKey(p.draw(), "repo-field").props.editor.SetText("acme/boards")
  findByKey(p.draw(), "branch-field").props.editor.SetText("bad..branch")
  fire(findByKey(p.draw(), "test"))
  await settle()
  assert.equal(findByKey(p.draw(), "kanban-sync-message").props.description, "Error: Enter a valid Git branch.")
  findByKey(p.draw(), "branch-field").props.editor.SetText("")
  findByKey(p.draw(), "repo-field").props.editor.SetText("acme/missing")
  fire(findByKey(p.draw(), "test"))
  await settle()
  assert.equal(findByKey(p.draw(), "kanban-sync-message").props.description, "board_error: GitHub could not find acme/missing.")
  assert.equal(p.calls("syncBind").length, 0)
}))

test("a chat that does not own the settings sees Read-only with the reason, Access details and Check again", () => withPage({ readOnly: true }, async (p) => {
  const tree = p.draw()
  const state = findByKey(tree, "kanban-sync-state")
  assert.equal(state.props.title, "Read-only")
  assert.match(state.props.description, /^Another chat owns these settings\. Check again/)
  assert.equal(findByKey(tree, "kanban-sync-access").props.description, "not-owner · session: ses_x")
  assert.ok(findByKey(tree, "check-again"))
  assert.equal(findByKey(tree, "repo-field"), undefined, "no editable fields")
  assert.equal(findByKey(tree, "connect-button"), undefined, "no Connect section")
  assert.equal(p.calls("settingsRead").length, 0, "a non-owner is not read")
}))

test("connected: change the interval, pause and resume, Sync now, and disconnect", () => withPage({ config: CONFIG, bound: true, status: Object.assign({}, OFF, { state: "connected", lastCheckAt: Date.UTC(2026, 11, 18, 9, 30) }) }, async (p) => {
  let tree = p.draw()
  assert.equal(findByKey(tree, "kanban-sync-state").props.title, "Connected")
  assert.equal(textOf(findByKey(tree, "last-check")), "2026-12-18 09:30 UTC")
  fire(findByKey(tree, "interval"), "onChange", { value: "60000" })
  await settle()
  assert.equal(p.calls("settingsWrite").at(-1).input.config.intervalMs, 60000)
  assert.equal(p.calls("syncReload").length, 1)
  fire(findByKey(p.draw(), "pause"))
  await settle()
  assert.equal(p.calls("settingsWrite").at(-1).input.config.paused, true)
  tree = p.draw()
  assert.equal(findByKey(tree, "kanban-sync-state").props.title, "Automatic sync paused")
  assert.equal(findByKey(tree, "pause").props.text, "Resume")
  assert.equal(findByKey(tree, "sync-now").props.disabled, true, "Resume automatic sync first")
  fire(findByKey(tree, "pause"))
  await settle()
  fire(findByKey(p.draw(), "sync-now"))
  await settle()
  assert.equal(p.toast().title, "Sync requested")
  fire(findByKey(p.draw(), "disconnect"))
  await settle()
  assert.equal(p.confirms.at(-1).title, "Disconnect GitHub Sync?")
  assert.equal(p.confirms.at(-1).destructive, true)
  assert.equal(p.calls("settingsRemove").length, 1)
  assert.equal(p.calls("syncDisconnect").length, 1)
  assert.equal(findByKey(p.draw(), "kanban-sync-state").props.title, "Not connected")
}))

test("conflicts: Review conflicts lists them; Keep resolves with the review's version", () => withPage({ config: CONFIG, bound: true, status: Object.assign({}, OFF, { state: "needs-attention", conflicts: 1 }) }, async (p) => {
  let tree = p.draw()
  assert.equal(findByKey(tree, "kanban-sync-conflicts").props.description, "1 conflict to review")
  fire(findByKey(tree, "review-conflicts"))
  await settle()
  tree = p.draw()
  const conflict = findByKey(tree, "conflict:c1")
  assert.equal(conflict.props.title, "card · title · bo")
  assert.equal(conflict.props.description, "Both changed the title. Kept: Kept title Attempted: Theirs")
  fire(findByKey(conflict, "keep"))
  await settle()
  assert.deepEqual(p.calls("mutate").at(-1).input.op, { version: 7, actor: "tester", change: { kind: "resolveSyncConflict", id: "c1", action: "keep" } })
  assert.equal(findByKey(p.draw(), "review-conflicts").props.text, "Close conflicts")
}))

test("page states: quarantined data and unverified write access block Connect and say why", async () => {
  await withPage({ preview: preview({ quarantine: 2 }) }, async (p) => {
    findByKey(p.draw(), "repo-field").props.editor.SetText("acme/boards")
    fire(findByKey(p.draw(), "test"))
    await settle()
    const tree = p.draw()
    assert.equal(findByKey(tree, "kanban-sync-state").props.title, "Local data needs review")
    assert.equal(findByKey(tree, "connect-button").props.disabled, true)
    assert.match(textOf(findByKey(tree, "kanban-sync-connect")), /quarantined/)
  })
  await withPage({ preview: preview({ writeAccess: "unverified" }) }, async (p) => {
    findByKey(p.draw(), "repo-field").props.editor.SetText("acme/boards")
    fire(findByKey(p.draw(), "test"))
    await settle()
    const tree = p.draw()
    assert.equal(findByKey(tree, "kanban-sync-state").props.title, "Write access not verified")
    assert.equal(findByKey(tree, "connect-button").props.text, "Seed")
    assert.equal(findByKey(tree, "connect-button").props.disabled, true)
    assert.match(textOf(findByKey(tree, "kanban-sync-connect")), /write permission was not verified/)
  })
})

test("page states: a saved setup that is not bound asks to finish, and a worker retry deadline is shown", async () => {
  await withPage({ config: CONFIG, bound: false }, async (p) => {
    const tree = p.draw()
    assert.equal(findByKey(tree, "kanban-sync-state").props.title, "Setup saved")
    assert.ok(findByKey(tree, "connect-button"))
    assert.equal(findByKey(tree, "sync-now"), undefined, "not active before binding")
  })
  const retryAt = Date.UTC(2026, 11, 18, 10, 15)
  await withPage({ config: CONFIG, bound: true, status: Object.assign({}, OFF, { state: "error", nextRetryAt: retryAt, pending: 3 }) }, async (p) => {
    const tree = p.draw()
    assert.equal(textOf(findByKey(tree, "worker")), "Error")
    assert.equal(textOf(findByKey(tree, "next-retry")), "Waiting to retry at 2026-12-18 10:15 UTC")
    assert.equal(textOf(findByKey(tree, "pending")), "3")
    assert.equal(findByKey(tree, "sync-now").props.disabled, true)
    assert.match(textOf(findByKey(tree, "kanban-sync-now")), /Waiting to retry at/)
  })
})

test("ownership check failures keep the read path, name the failed check, and offer Check again", async () => {
  await withPage({ accessFails: true }, async (p) => {
    const tree = p.draw()
    assert.equal(findByKey(tree, "kanban-sync-state").props.title, "Read-only")
    assert.match(findByKey(tree, "kanban-sync-message").props.description, /^Could not check Kanban sync access: board_error: permission store locked/)
    const accessText = findByKey(tree, "kanban-sync-access").props.description
    assert.ok(accessText.includes("host-unavailable") && accessText.includes("rpc: board_error: permission store locked"))
    assert.ok(findByKey(tree, "check-again"))
    assert.equal(findByKey(tree, "repo-field"), undefined, "owner controls are hidden")
    assert.deepEqual(p.calls("settingsRead").length + p.calls("settingsWrite").length, 0, "the read-only path writes nothing")
  })
  await withPage({ infoFails: true }, async (p) => {
    const tree = p.draw()
    assert.equal(findByKey(tree, "kanban-sync-state").props.title, "Could not check access")
    assert.match(findByKey(tree, "kanban-sync-message").props.description, /sync info store locked/)
    assert.ok(findByKey(tree, "check-again"))
  })
})

test("a pause or resume the server does not confirm reports next to the controls and writes nothing more", async () => {
  await withPage({ config: CONFIG, bound: true, status: Object.assign({}, OFF, { state: "connected" }), pauseStuck: true }, async (p) => {
    const before = p.calls("settingsWrite").length
    fire(findByKey(p.draw(), "pause"))
    await settle()
    const tree = p.draw()
    assert.equal(p.calls("settingsWrite").length, before + 1, "only the one attempt")
    assert.match(findByKey(tree, "kanban-sync-pause-message").props.description, /Could not pause automatic sync: Error: The server still reports the previous pause setting/)
    assert.equal(findByKey(tree, "pause").props.text, "Pause", "the server's state is kept")
  })
  await withPage({ config: CONFIG, bound: true, status: Object.assign({}, OFF, { state: "connected" }), reloadFails: true }, async (p) => {
    fire(findByKey(p.draw(), "pause"))
    await settle()
    assert.match(findByKey(p.draw(), "kanban-sync-pause-message").props.description, /reload failed/)
  })
})

test("cancelling a disconnect or setup removal writes nothing", async () => {
  await withPage({ config: CONFIG, bound: true, status: Object.assign({}, OFF, { state: "connected" }), confirm: false }, async (p) => {
    fire(findByKey(p.draw(), "disconnect"))
    await settle()
    assert.equal(p.confirms.length, 1)
    assert.deepEqual(p.calls("settingsRemove").length + p.calls("syncDisconnect").length, 0)
    assert.equal(findByKey(p.draw(), "kanban-sync-state").props.title, "Connected")
  })
})

test("read-only conflicts can be reviewed but not resolved", () => withPage({
  config: CONFIG, bound: true, readOnly: true,
  status: Object.assign({}, OFF, { state: "needs-attention", conflicts: 1 }),
}, async (p) => {
  let tree = p.draw()
  assert.equal(findByKey(tree, "kanban-sync-state").props.title, "Read-only")
  fire(findByKey(tree, "review-conflicts"))
  await settle()
  tree = p.draw()
  const conflict = findByKey(tree, "conflict:c1")
  assert.ok(conflict)
  assert.equal(findByKey(conflict, "keep"), undefined, "no Keep control on a read-only page")
  assert.equal(findByKey(conflict, "reapply"), undefined)
  assert.equal(p.calls("mutate").length, 0)
}))

test("a preview that needs a shared project asks for one; choosing it retests with that board", () => withPage({
  preview: preview({ remotePresent: false, selection: { required: true, reason: "", projects: [{ id: "b9", name: "Shared", file: "boards/shared.json", updatedAt: "2026-12-17T00:00:00.000Z" }] } }),
}, async (p) => {
  findByKey(p.draw(), "repo-field").props.editor.SetText("acme/boards")
  fire(findByKey(p.draw(), "test"))
  await settle()
  let tree = p.draw()
  assert.equal(findByKey(tree, "kanban-sync-state").props.title, "Shared project needed")
  assert.equal(findByKey(tree, "connect-button").props.disabled, true)
  assert.deepEqual(findByKey(tree, "shared-project").props.options.map((o) => o.label), ["Shared — boards/shared.json — updated 2026-12-17"])
  fire(findByKey(tree, "shared-project"), "onChange", { value: "b9" })
  await settle()
  assert.deepEqual(p.calls("syncPreview").at(-1).input.draft, { repository: "acme/boards", branch: "", boardId: "b9" })
}))

test("Review checkout prepares storage, approves the checkout and tests the repository-local destination", () => withPage({}, async (p) => {
  fire(findByKey(p.draw(), "storage"), "onChange", { value: "checkout" })
  let tree = p.draw()
  assert.equal(findByKey(tree, "test").props.text, "Review checkout")
  assert.equal(findByKey(tree, "branch-field"), undefined, "the branch is kanban/data")
  findByKey(tree, "repo-field").props.editor.SetText("acme/app")
  fire(findByKey(p.draw(), "test"))
  await settle()
  assert.deepEqual(p.confirms.map((c) => c.title), ["Prepare storage for Kanban?", "Approve this checkout for Kanban?"])
  assert.match(p.confirms[0].body, /Add \/\.kanban\/ to this checkout’s local Git exclusions/)
  assert.deepEqual(p.calls("settingsCheckout").map((c) => [!!c.input.prepare, !!c.input.expected]), [[false, false], [true, true], [false, true]])
  assert.deepEqual(p.calls("syncPreview").at(-1).input.draft, { repository: "", branch: "kanban/data" })
  tree = p.draw()
  assert.equal(findByKey(tree, "kanban-sync-state").props.title, "Ready to connect")
  assert.equal(textOf(findByKey(tree, "repo")), "acme/app", "the approved checkout's repository")
}))

test("a syncChanged event for this project updates the status; another project's is ignored", () => withPage({ config: CONFIG, bound: true, status: Object.assign({}, OFF, { state: "connected" }) }, async (p) => {
  p.server.emit("rpc.opencode-kanban.server.syncChanged", { projectID: "proj-other", status: Object.assign({}, OFF, { state: "error" }) })
  assert.equal(textOf(findByKey(p.draw(), "worker")), "Connected")
  p.server.emit("rpc.opencode-kanban.server.syncChanged", { projectID: "proj-a", status: Object.assign({}, OFF, { state: "syncing", pending: 2 }) })
  const tree = p.draw()
  assert.equal(textOf(findByKey(tree, "worker")), "Syncing")
  assert.equal(textOf(findByKey(tree, "pending")), "2")
  assert.equal(findByKey(tree, "sync-now").props.disabled, true, "Syncing…")
}))

// ── K6 part 2: the header's GitHub Sync control (github-sync.tsx GitHubSyncControl) ──

async function panelOf(p) {
  const panel = p.host.find("AddPanel", "main")
  const render = () => p.host.render(panel, { sessionId: "ses_a", directory: "/work/app", active: true, placement: "side", width: 900, height: 800 })
  render()
  await settle()
  return render
}

test("the header's sync control shows the state, opens GitHub Sync settings, and follows syncChanged", () => withPage({ config: CONFIG, bound: true, status: Object.assign({}, OFF, { state: "connected" }) }, async (p) => {
  const render = await panelOf(p)
  let sync = findByKey(render(), "sync")
  assert.equal(sync.props.icon, "github")
  assert.equal(sync.props.label, "GitHub Sync settings — Connected")
  fire(sync)
  assert.deepEqual(p.host.calls.filter((c) => c.path === "Layout.OpenSettings").map((c) => c.args[0]), ["github-sync"])
  p.server.emit("rpc.opencode-kanban.server.syncChanged", { projectID: "proj-a", status: Object.assign({}, OFF, { state: "needs-attention", conflicts: 2 }) })
  let tree = render()
  sync = findByKey(tree, "sync")
  assert.equal(sync.props.icon, "warning")
  assert.equal(sync.props.label, "GitHub Sync settings — Needs attention — 2 conflicts")
  assert.equal(textOf(findByKey(tree, "sync-conflicts")), "2")
  // The control keeps one 24 pt slot whatever its state: the spinner replaces the icon in it, so a sync never widens
  // the header and shifts the panel (owner, 2026-12-19: "a spinner that appears on kanban and shifts the whole layout").
  p.server.emit("rpc.opencode-kanban.server.syncChanged", { projectID: "proj-a", status: Object.assign({}, OFF, { state: "connected" }) })
  const idle = findByKey(render(), "sync-control")
  p.server.emit("rpc.opencode-kanban.server.syncChanged", { projectID: "proj-a", status: Object.assign({}, OFF, { state: "syncing" }) })
  tree = render()
  const busy = findByKey(tree, "sync-control")
  assert.ok(findByKey(busy, "sync-busy"), "a spinner while syncing")
  const slot = (control) => control.children.map((child) => [child.props.w, child.props.h, child.props.shrink])
  assert.deepEqual(slot(busy), [[24, 24, false]], "only the spinner's slot: nothing is added beside it")
  assert.deepEqual(slot(busy), slot(idle), "the same room syncing as idle")
  const button = findByKey(tree, "sync")
  assert.equal(button.props.label, "GitHub Sync settings — Syncing")
  fire(button)
  assert.equal(p.host.calls.filter((c) => c.path === "Layout.OpenSettings").length, 2, "still opens the settings while syncing")
}))

test("a sync status that cannot be read shows the warning mark as Unavailable", () => withPage({ statusFails: true }, async (p) => {
  const render = await panelOf(p)
  const sync = findByKey(render(), "sync")
  assert.equal(sync.props.icon, "warning")
  assert.equal(sync.props.label, "GitHub Sync settings — Unavailable")
}))

test("a project whose server is on another computer is read-only: no settings call, no owner control, no write", () => withPage({ remote: true, config: CONFIG, bound: true, status: Object.assign({}, OFF, { state: "connected" }) }, async (p) => {
  const tree = p.draw()
  const state = findByKey(tree, "kanban-sync-state")
  assert.equal(state.props.title, "Read-only")
  assert.match(state.props.description, /runs on another computer/)
  assert.match(findByKey(tree, "kanban-sync-access").props.description, /^not-same-machine · server: /)
  assert.equal(p.calls("settingsAccess").length, 0, "the remote server is not asked")
  assert.equal(p.calls("settingsRead").length, 0)
  for (const key of ["repo-field", "connect-button", "disconnect", "pause", "test", "sync-now"]) assert.equal(findByKey(tree, key), undefined, `${key} is hidden`)
  assert.equal(findByKey(tree, "interval").type, "text", "the interval is shown read-only, not as a select")
  assert.equal(p.calls("settingsWrite").length + p.calls("settingsRemove").length + p.calls("settingsBackup").length + p.calls("settingsCheckout").length, 0)
}))
test("owner approves the webhook action and exact destination separately, then revokes", () => withPage({}, async p => {
  const click = async key => { fire(findByKey(p.draw(), key)); await settle() }
  await click("load-grants")
  await click("toggle-grant-webhook")
  assert.deepEqual(JSON.parse(p.calls("hookPermissions").at(-1).input.change), { revision: 2, grants: ["webhook"], destinations: [] })
  await click("toggle-destination-0")
  assert.match(p.confirms.at(-1).body, /https:\/\/events.example.org\/kanban/)
  assert.equal(findByKey(p.draw(), "destination-0").props.description, "Both allowed. Hooks can send here.")
  await click("toggle-grant-webhook")
  assert.deepEqual(JSON.parse(p.calls("hookPermissions").at(-1).input.change), {
    revision: 4, grants: [], destinations: ["https://events.example.org/kanban"],
  })
}))
test("a webhook address says what its two permissions come to, in all four combinations", () => withPage({}, async p => {
  const click = async key => { fire(findByKey(p.draw(), key)); await settle() }
  const says = () => findByKey(p.draw(), "destination-0").props.description
  assert.equal(findByKey(p.draw(), "webhook-permissions"), undefined, "nothing until the owner asks")
  await click("load-grants")
  const list = findByKey(p.draw(), "webhook-permissions")
  assert.equal(list.props.title, "HTTPS webhooks")
  assert.ok(findByKey(list, "grant-webhook") && findByKey(list, "destination-0"))
  assert.equal(findByKey(findByKey(p.draw(), "hook-permissions"), "grant-webhook"), undefined, "apart from the other hook actions")
  assert.equal(says(), "Action off, and destination not allowed.")
  assert.equal(findByKey(p.draw(), "toggle-grant-webhook").props.text, "Allow action")
  assert.equal(findByKey(p.draw(), "toggle-destination-0").props.text, "Allow destination")
  assert.equal(p.confirms.length, 0, "said before any confirmation")
  await click("toggle-grant-webhook")
  assert.equal(says(), "Destination not allowed. Nothing is sent here.")
  await click("toggle-destination-0")
  assert.equal(says(), "Both allowed. Hooks can send here.")
  await click("toggle-grant-webhook")
  assert.equal(says(), "Action off. This destination is allowed, but nothing is sent.")
}))
test("read-only users have no permission controls", () => withPage({ readOnly: true }, async p => {
  assert.ok(!findByKey(p.draw(), "load-grants"))
  assert.equal(findByKey(p.draw(), "webhook-permissions"), undefined)
  assert.equal(p.calls("hookPermissions").length, 0)
}))
test("cancelled webhook approval never writes", () => withPage({ confirm: false }, async p => {
  fire(findByKey(p.draw(), "load-grants"))
  await settle()
  fire(findByKey(p.draw(), "toggle-grant-webhook"))
  await settle()
  assert.equal(p.calls("hookPermissions").length, 1)
}))
