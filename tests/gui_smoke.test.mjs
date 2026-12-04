// Headless smoke test of the real dist/gui-experimental.cjs against a stub host (happy-dom).
// It proves the bundle's setup registers its entry points and that the panel renders and
// round-trips cards through a fake RPC transport backed by the real server board.
// Run: node --test tests/gui_smoke.test.mjs   (after `npx --yes bun run build`)
import { afterEach, test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { Schema } from "effect"
import { Rpc } from "@opencode/plugin/rpc"
import { createServer } from "vite"

const here = dirname(fileURLToPath(import.meta.url))
const loader = await createServer({
  root: resolve(here, ".."), configFile: false, server: { middlewareMode: true, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true },
})
const model = await loader.ssrLoadModule("/src/model.ts")
const { createCard } = await loader.ssrLoadModule("/src/board.ts")
const { testEnv } = await loader.ssrLoadModule("/src/testkit.ts")
const { serverBoard } = await loader.ssrLoadModule("/src/server-board.ts")
const registration = await loader.ssrLoadModule("/src/registration.ts").finally(() => loader.close())
const { emptyBoard, encodeBoard } = model
const require = createRequire(import.meta.url)
const solid = require("solid-js/dist/solid.cjs")
const main = require.resolve("solid-js")
if (!require.cache[main]) require.cache[main] = { id: main, filename: main, loaded: true, exports: solid, children: [], paths: [] }
const web = require("solid-js/web/dist/web.cjs")
const { Window } = require("happy-dom")

const window = new Window({ url: "http://localhost/" })
for (const name of ["window", "document", "navigator", "Node", "Element", "HTMLElement", "HTMLInputElement", "Event", "KeyboardEvent", "MouseEvent", "PointerEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "MutationObserver"]) {
  const value = name === "window" ? window : window[name]
  if (value !== undefined) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
}
const document = window.document

const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== false && v !== null) node.setAttribute(k, v === true ? "" : String(v))
  const add = (c) => {
    if (c === null || c === undefined || c === false || c === true) return
    if (Array.isArray(c)) return c.forEach(add)
    if (typeof c === "function") return add(c())
    node.append(c?.nodeType ? c : document.createTextNode(String(c)))
  }
  children.forEach(add)
  return node
}
const ui = {
  Icon: (p) => el("span", { "data-icon": p.name }),
  Button: (p) => {
    const b = el("button", { "data-variant": p.variant ?? "neutral", "data-icon": p.icon })
    web.insert(b, () => p.children)
    solid.createEffect(() => (b.disabled = !!(p.disabled || p.busy)))
    b.addEventListener("click", (e) => !b.disabled && p.onClick?.(e))
    return b
  },
  IconButton: (p) => {
    const b = el("button", { "aria-label": p.label, "data-icon": p.icon })
    b.addEventListener("click", (e) => !p.disabled && p.onClick?.(e))
    return b
  },
  Tooltip: (p) => {
    const node = el("span")
    web.insert(node, () => p.children)
    solid.createEffect(() => {
      if (typeof p.value === "string") node.dataset.tooltip = p.value
    })
    return node
  },
  Menu: (p) => {
    const root = el("span", { "data-menu": p.label })
    const rows = (items) => items.flatMap((i) => (i.type === "group" ? rows(i.items) : i.type === "separator" ? [] : [i]))
    // Items follow their signals, as the host's menu does.
    solid.createEffect(() => {
      root.replaceChildren(...rows(p.items ?? []).map((item) => {
        const b = el("button", { role: "menuitem", "data-menu-item": item.label })
        b.textContent = item.label
        b.addEventListener("click", () => !item.disabled && item.onSelect())
        return b
      }))
    })
    return root
  },
  MenuItem: (p) => {
    const b = el("button", { role: "menuitem" }, p.label)
    b.addEventListener("click", () => p.onSelect())
    return b
  },
  Loader: () => el("span", { role: "progressbar" }),
  Dialog: (p) => el("div", { role: "dialog", "aria-label": p.title }, p.title, p.children, p.footer),
  Switch: (p) => {
    const b = el("button", { role: "switch", "aria-label": p.label })
    solid.createEffect(() => { b.disabled = !!p.disabled; b.setAttribute("aria-checked", String(!!p.checked)) })
    b.addEventListener("click", () => !p.disabled && p.onChange(!p.checked))
    return b
  },
  TextInput: (p) => {
    const i = el("input", { "aria-label": p.label, placeholder: p.placeholder })
    solid.createEffect(() => (i.value = p.value ?? ""))
    i.addEventListener("input", () => p.onInput(i.value))
    i.addEventListener("keydown", (e) => e.key === "Enter" && p.onSubmit?.(i.value))
    return i
  },
  Select: (p) => {
    const s = el("select", { "aria-label": p.label })
    solid.createEffect(() => {
      s.replaceChildren(el("option", { value: "" }, p.placeholder), ...p.options.map((o) => el("option", { value: o.value }, o.label)))
      s.value = p.value ?? ""
      s.disabled = !!p.disabled
    })
    s.addEventListener("change", () => p.onChange(s.value))
    return s
  },
  SettingsLayout: (p) => {
    const layout = el("div", { "data-settings": p.title })
    web.insert(layout, () => p.children)
    return layout
  },
  SettingsSection: (p) => {
    const section = el("section", { "aria-label": p.title })
    web.insert(section, () => p.children)
    return section
  },
  SettingsRow: (p) => {
    const row = el("div", { "data-action": p.id }, p.title)
    const copy = el("span"), controls = el("span")
    row.append(copy, controls)
    web.insert(copy, () => p.description)
    web.insert(controls, () => p.children)
    return row
  },
  Markdown: (p) => el("div", { "data-markdown": "" }, () => p.text),
  Code: (p) => el("pre", {}, p.content),
}

const disposers = []
afterEach(() => {
  for (const dispose of disposers.splice(0).reverse()) dispose()
})

const sampleConfig = {
  version: 1, boardId: "board-id1", repo: { id: "123", nameWithOwner: "test/board" }, branch: "main",
  path: "board.json", mode: "join", intervalMs: 30000, paused: false, replica: { name: "Desktop" },
}
function harness(swarm, { missingServer = false, legacyDoc, serverDoc, syncStatus, conflicts = [],
  configured = false, allowOwner = true, approve = true, previewError, session: sessionOption,
  acceptDestinations, refuseDestination = false, serverRefusal = false, diagnostic = undefined,
   desktop = true, accessDenial, accessError, infoError, readAccessError, settingsRead, projectRows = [],
   startPaused = false, ownerWrite, layout } = {}) {
  document.body.innerHTML = ""
  const observers = new Set()
  class FakeResizeObserver {
    constructor(callback) {
      this.callback = callback
      observers.add(this)
    }
    observe() {}
    unobserve() {}
    disconnect() {
      observers.delete(this)
    }
  }
  globalThis.ResizeObserver = FakeResizeObserver
  const toasts = []
  const tabsOpened = []
  const prompts = []
  const syncRequests = []
  const settingsCalls = []
  const settingsPages = []
  const accessChecks = []
  const confirms = []
  const alerts = []
  let saved = configured ? { ...structuredClone(sampleConfig), paused: startPaused } : undefined
  const stores = new Map()
  let legacyOpens = 0
  let legacyImports = 0
  const reg = { panels: [], commands: [], slots: [], menus: [], settings: [] }
  const mkStore = (initial) => {
    const [v, setV] = solid.createSignal(initial)
    return { get value() { return v() }, ready: () => true, update(fn) { const d = structuredClone(v()); fn(d); setV(d) }, set: setV }
  }
  const dialogs = []
  const destinationLog = []
  const reads = []
  function fakeServer(id, projectID) {
    const entries = new Map()
    if (id === "sidecar" && serverDoc !== undefined) entries.set(`board.${projectID}`, serverDoc)
    const listeners = new Set()
    const statusListeners = new Set()
    let status = syncStatus ?? { state: "off", lastCheckAt: null, nextRetryAt: null, pending: 0, conflicts: 0 }
    const board = serverBoard({
      get: async (key) => entries.get(key),
      set: async (key, value) => { entries.set(key, value) },
    }, async (data) => {
      for (const handler of listeners) handler({ data })
    })
    return {
      id, board, entries, listeners,
      setSyncStatus(next, key = projectID) {
        if (key === projectID) status = next
        for (const handler of statusListeners) handler({ data: { projectID: key, status: next } })
      },
      client: {
        project: { list: async () => projectRows },
        rpc(definition) {
          assert.equal(definition.id, "opencode-kanban.server")
          if (missingServer) throw new Error("RPC plugin not found")
          function checkDestination(sessionID, options) {
            assert.equal(sessionID, id === "sidecar" ? "ses_a" : "ses_pi")
            const directory = options?.location?.directory
            const allowed = acceptDestinations ?? [id === "sidecar" ? "C:/work/proj-a" : "/work/remote-project"]
            destinationLog.push({ server: id, directory })
            if (refuseDestination || !allowed.includes(directory)) {
              if (serverRefusal) {
                throw new Error(registration.refusalText({
                  chat: { projectID: "a", directory: "C:/work/scheduled" },
                  bound: { projectID: "b", directory: "C:/work/opencode" },
                  entries: [{ package: "C:/plugins/kanban" }, { package: "C:/plugins/orchestration-plugin" }],
                }))
              }
              throw new Error("The selected session does not belong to the RPC destination project.")
            }
          }
          return {
            read: ({ sessionID }, options) => {
              reads.push(options?.location?.directory)
              checkDestination(sessionID, options)
              return board.read(projectID)
            },
            diagnose: ({ sessionID }, options) => {
              // Deliberately unguarded, exactly like the server method: it answers for a cross-project chat.
              reads.push(options?.location?.directory)
              assert.equal(sessionID, "ses_a")
              return diagnostic ?? {
                chat: { projectID: "a", directory: "C:/work/proj-a" },
                plugin: { projectID: "a", directory: "C:/work/proj-a" },
                chatProjectKey: "a", pluginProjectKey: "a", match: true, failed: [],
                registration: { status: "present", found: ["opencode-kanban", "orchestration-plugin"] },
                entries: [], report: "Kanban diagnostic\nboard key: \"a\" — match",
              }
            },
            upload: ({ sessionID, doc }, options) => { checkDestination(sessionID, options); return board.upload(projectID, doc) },
            importLegacy: ({ sessionID, doc }, options) => {
              checkDestination(sessionID, options)
              legacyImports++
              return board.importLegacy(projectID, doc)
            },
            mutate: ({ sessionID, op }, options) => {
              checkDestination(sessionID, options)
              if (op.change.kind === "resolveSyncConflict") syncRequests.push({ resolve: op })
              return board.mutate({ projectID, actor: op.actor }, op.change, op.version)
            },
            syncStatus: async ({ sessionID }, options) => {
              checkDestination(sessionID, options)
              await settingsRead?.("status", id, options.signal)
              return { projectID, status }
            },
            syncInfo: async ({ sessionID }, options) => {
              checkDestination(sessionID, options)
              await settingsRead?.("info", id, options.signal)
              if (infoError && id === "sidecar") throw new Error(infoError)
              return { projectID, config: id === "sidecar" ? saved : undefined, bound: !!saved }
            },
            syncPreview: async ({ sessionID, draft }, options) => {
              checkDestination(sessionID, options)
              settingsCalls.push({ preview: draft ?? null })
              if (previewError) throw new Error(previewError)
              return { projectID, preview: { config: saved ?? sampleConfig, connected: true, private: true, writeAccess: "verified",
                account: "fixture", head: "a".repeat(40), remotePresent: !!saved, version: 0, localEmpty: true, quarantine: 0,
                local: { cards: 0, comments: 0 }, excluded: { sessionLinks: 0, commentSessions: 0, notifications: 0, rewrittenTexts: 0 } } }
            },
            syncReload: async ({ sessionID }, options) => { checkDestination(sessionID, options); return { projectID, status } },
            syncDisconnect: async ({ sessionID }, options) => {
              checkDestination(sessionID, options); assert.equal(saved, undefined)
              settingsCalls.push({ disconnect: projectID }); return { projectID, status }
            },
            syncBind: async ({ sessionID }, options) => {
              checkDestination(sessionID, options); assert.ok(saved)
              settingsCalls.push({ bind: projectID }); return { projectID, status }
            },
            syncConflicts: async ({ sessionID }, options) => {
              checkDestination(sessionID, options)
              return { projectID, conflicts, version: (await board.read(projectID)).version ?? 0 }
            },
            syncNow: async ({ sessionID }, options) => {
              checkDestination(sessionID, options)
              syncRequests.push({ sessionID })
              return { projectID, status }
            },
            events: { on(name, handler, { signal }) {
              assert.ok(["changed", "syncChanged"].includes(name))
              const handlers = name === "changed" ? listeners : statusListeners
              handlers.add(handler)
              const remove = () => handlers.delete(handler)
              signal.addEventListener("abort", remove, { once: true })
              return remove
            } },
          }
        },
        session: { async list({ project }) {
          if (project === "b" && id === "pi") return { data: [{ id: "ses_pi", projectID: "b" }] }
          return { data: [] }
        } },
      },
    }
  }
  const local = fakeServer("sidecar", "a")
  const remote = fakeServer("pi", "b")
  const server = {
    ...local,
    client: {
      ...local.client,
      session: {
        ...local.client.session,
        async create(input) { prompts.push({ create: input }); return { id: "ses_test1" } },
        async prompt(input) { prompts.push({ prompt: input }) },
        async command(input) { prompts.push({ command: input }) },
      },
      agent: { async list() { return { data: [
        { id: "build", name: "Build", mode: "primary" }, { id: "plan", name: "Plan", mode: "primary" },
        { id: "explore", name: "Explore", mode: "subagent" }, { id: "title", name: "Title", mode: "primary", hidden: true },
      ] } } },
      command: { async list() { return { data: [{ name: "init" }, { name: "goal" }] } } },
      provider: { async list() { return { data: [
        { id: "deepseek", name: "DeepSeek" }, { id: "anthropic", name: "Anthropic" }, { id: "openai", name: "OpenAI" },
        { id: "opencode-go", name: "OpenCode Go" },
      ] } } },
      model: { async list() { return { data: [
        { id: "deep", providerID: "deepseek", name: "Deep" }, { id: "zed", providerID: "openai", name: "Zed" },
        { id: "fable", providerID: "anthropic", name: "Fable (latest)" }, { id: "alpha", providerID: "openai", name: "Alpha" },
        { id: "off", providerID: "openai", name: "Off", enabled: false }, null,
        { id: 'C:\\odd"model', providerID: "q", name: "Odd" }, { id: "beam", providerID: "opencode-go", name: "Beam" },
      ] } } },
    },
    data: { session: { get: () => undefined } },
  }
  const ctx = {
    id: "opencode-kanban",
    options: { user: "me" },
    client: server.client,
    stores: { prefs: mkStore({ json: "{}" }), index: mkStore({ json: "{}" }) },
    use: (token) => {
      assert.equal(token.id, "opencode-swarm.nodes")
      return () => swarm ? { status: "active", value: swarm } : { status: "inactive" }
    },
    storage: {
      store(key, opts) {
        legacyOpens++
        const k = `${key}|${opts.scope.server}|${opts.scope.directory}`
        const initial = legacyDoc === undefined ? opts.initial : { doc: legacyDoc }
        if (!stores.has(k)) stores.set(k, mkStore(structuredClone(initial)))
        return stores.get(k)
      },
    },
    servers: { get: (id) => id === "sidecar" ? server : id === "pi" ? remote : undefined, list: () => [server, remote] },
    sessions: { current: () => session, list: () => [session, remoteSession] },
    screen: { current: () => undefined },
    layout: { open() {}, state: () => "open", draft() {}, settings: (id) => settingsPages.push(id), ...layout },
    desktop: desktop ? {} : undefined,
    main(token) {
      assert.equal(token.id, "opencode-kanban.settings")
      const shape = (value) => {
        assert.equal(value.server, "sidecar")
        assert.equal(value.sessionID, "ses_a")
        assert.equal(value.projectID, "a")
      }
      const check = (value) => {
        shape(value)
        if (!allowOwner) throw new Error("Not allowed")
      }
      return {
        async access(value) {
           shape(value)
           accessChecks.push({ sessionID: value.sessionID, projectID: value.projectID })
          if (accessError) throw new Error(accessError)
          return allowOwner ? {
            owner: true, code: "owner", failed: "none",
            reason: "This Desktop profile owns this project and can change its sync settings.",
          } : accessDenial ?? {
            owner: false, code: "no-endpoint", failed: "endpoint", detail: 'serverEndpoints.get("sidecar") returned nothing',
            reason: "This Desktop profile cannot change this project's sync settings: Desktop has not registered this computer's own server yet. Wait a moment, then use Check again. The board, sync status and conflict review still work here.",
          }
        },
        async read(value) { check(value); if (readAccessError) throw new Error(readAccessError); return [] },
        async writeProject(value) {
          check(value)
          settingsCalls.push({ write: value })
          if (ownerWrite) return ownerWrite(value)
          saved = value.config
          return true
        },
        async removeProject(value) { check(value); settingsCalls.push({ remove: value }); saved = undefined; return true },
        async backup(value) { check(value); settingsCalls.push({ backup: value }); return "fixture-backup.json" },
      }
    },
    tabs: { open: (s, o) => tabsOpened.push({ s, o }) },
    toast: { show: (t) => (toasts.push(t), { dismiss() {} }) },
    dialogs: {
      open(render) {
        const box = el("div", { "data-dialog-root": "" })
        document.body.append(box)
        const handle = { close: () => { dispose(); box.remove() } }
        const dispose = web.render(() => render(handle), box)
        dialogs.push(box)
        return handle
      },
      confirm: async (options) => { confirms.push(options); return approve },
      alert: async (options) => { alerts.push(options) },
      select: async (o) => o.options[0]?.value,
    },
    system: { copy: async () => {}, save: async () => true, openExternal() {} },
    attention: { notify: async () => ({}) },
    keybinds: { keybind: () => [] },
    ui,
    add(kind, value) {
      if (kind.kind === "panel") reg.panels.push(value)
      if (kind.kind === "command") reg.commands.push(value)
      if (kind.kind === "slot") reg.slots.push(value)
      if (kind.kind === "menu-item") reg.menus.push(value)
      if (kind.kind === "settings-page") reg.settings.push(value)
    },
  }
  const session = sessionOption
    ? { ...sessionOption, server }
    : { key: "sidecar\nses_a", id: "ses_a", server, directory: "C:/work/proj-a", project: { worktree: "C:/work/proj-a" } }
  const remoteSession = { key: "pi\nses_pi", id: "ses_pi", server: remote, directory: "/work/remote-project" }
  const hostGui = {
    Plugin: { define: (v) => v },
    Store: { global: (_s, initial) => ({ initial }) },
    Panel: { kind: "panel" },
    Command: { kind: "command" },
    Slot: { kind: "slot" },
    Contract: { define: (id) => ({ id }) },
    MenuItem: { kind: "menu-item" },
    SettingsPage: { kind: "settings-page" },
    Ipc: { define: (spec) => ({ id: spec.id, spec }) },
  }
  const source = readFileSync(resolve(here, "../dist/gui-experimental.cjs"), "utf8")
  const mod = { exports: {} }
  const deniedNode = new Proxy({}, { get: (_target, key) => { throw new Error(`Renderer touched Node API: ${String(key)}`) } })
  const req = (id) =>
    id === "@opencode/plugin/gui" ? hostGui : id === "solid-js" ? solid : id === "solid-js/web" ? web :
      id === "effect" ? { Schema } : id === "@opencode/plugin/rpc" ? { Rpc } : id.startsWith("node:") ? deniedNode : require(id)
  new Function("exports", "require", "module", source)(mod.exports, req, mod)
  let root
  solid.createRoot((dispose) => {
    root = dispose
    disposers.push(dispose)
    mod.exports.default.setup(ctx)
  })
  const mount = el("div")
  document.body.append(mount)
  const openPanel = (element = mount) => web.render(() => reg.panels[0].render({ session, tab: { id: "main" }, screen: {} }), element)
  let closePanel = openPanel()
  disposers.push(() => closePanel())
  const boardDoc = () => JSON.parse(server.entries.get("board.a")?.doc || "{}")
  return {
    ctx, reg, mount, toasts, tabsOpened, prompts, boardDoc, dialogs, root, server, stores, syncRequests, settingsCalls, settingsPages, confirms,
    reads, destinationLog, alerts, accessChecks,
    openSettings: () => {
      const page = el("div")
      document.body.append(page)
      disposers.push(web.render(() => reg.settings[0].render({}), page))
      return page
    },
    openSecondPanel: () => {
      const second = el("div")
      document.body.append(second)
      disposers.push(openPanel(second))
      return second
    },
    legacyOpens: () => legacyOpens, legacyImports: () => legacyImports,
    reopen: () => { closePanel(); mount.replaceChildren(); closePanel = openPanel() },
    resize: (width) => {
      for (const observer of observers) observer.callback([{ contentRect: { width } }], observer)
    },
  }
}

const flush = () => new Promise((r) => setTimeout(r, 30))
const byText = (root, tag, text) => [...root.querySelectorAll(tag)].find((n) => n.textContent.trim() === text)
const selectOption = (element, value) => { element.value = value; element.dispatchEvent(new Event("change")) }
const projectKey = (key) => encodeURIComponent(JSON.stringify(key))
const localProject = projectKey("sidecar\nc:/work/proj-a")
const remoteProject = projectKey("pi\n/work/remote-project")

test("native GitHub Sync page uses the Board target, owner IPC and read-only connection testing", async () => {
  const h = harness(undefined, { configured: true, syncStatus: { state: "connected", lastCheckAt: 1, nextRetryAt: null, pending: 2, conflicts: 0 } })
  assert.equal(h.reg.settings[0].id, "github-sync")
  assert.match(h.reg.settings[0].entries[0].keywords, /github/)
  // Opening Settings by search alone does not choose the active chat.
  const fromSearch = h.openSettings()
  assert.equal(fromSearch.querySelector('[aria-label="OpenCode project"]').value, "")
  assert.equal(byText(fromSearch, "button", "Test connection"), undefined)
  await flush()
  h.mount.querySelector("[data-kb-sync-placement]").click()
  const page = h.openSettings()
  await flush()
  assert.deepEqual([...page.querySelectorAll("section[aria-label]")].map((n) => n.getAttribute("aria-label")),
    ["Project", "Connection", "Connect", "Automatic sync", "Status and recovery"])
  assert.equal(page.querySelector('[aria-label="OpenCode project"]').value, localProject)
  assert.equal(page.querySelector('[aria-label="GitHub repository"]'), null)
  assert.equal(page.querySelector('[aria-label="Git branch"]'), null)
  byText(page, "button", "Test connection").click()
  await flush()
  assert.deepEqual(h.settingsCalls, [{ preview: null }])
  assert.match(page.textContent, /Write access verified/)
  const interval = page.querySelector('[aria-label="Check interval"]')
  assert.deepEqual([...interval.options].map((option) => option.value).filter(Boolean), ["15000", "30000", "60000", "120000", "300000"])
  selectOption(interval, "60000")
  await flush()
  assert.equal(h.settingsCalls.at(-1).write.config.intervalMs, 60000)
  byText(page, "button", "Pause").click()
  await flush()
  assert.equal(h.settingsCalls.at(-1).write.config.paused, true)
  byText(page, "button", "Resume").click()
  await flush()
  assert.equal(h.settingsCalls.at(-1).write.config.paused, false)
  assert.deepEqual(h.settingsCalls.at(-1).write.config.replica, { name: "Desktop" })
  assert.doesNotMatch(JSON.stringify(h.settingsCalls), /token|password|authorization/i)
  byText(page, "button", "Disconnect").click()
  await flush()
  assert.match(h.confirms.at(-1).description, /pending changes and backups.*history stays intact/)
  assert.deepEqual(h.settingsCalls.slice(-2), [{ remove: { server: "sidecar", sessionID: "ses_a", projectID: "a" } }, { disconnect: "a" }])
})

for (const [ownerWrite, detail] of [
  [() => { throw new Error("Desktop ownership check failed.") }, "Desktop ownership check failed."],
  [() => false, "Desktop did not confirm the settings write."],
  [() => true, "The server still reports the previous pause setting."],
]) {
  test(`Resume keeps its error next to the button: ${detail}`, async () => {
    const h = harness(undefined, { configured: true, startPaused: true, ownerWrite })
    const page = h.openSettings()
    selectOption(page.querySelector('[aria-label="OpenCode project"]'), localProject)
    await flush()
    byText(page, "button", "Resume").click()
    await flush()
    const row = page.querySelector('[data-action="kanban-sync-pause"]')
    assert.ok(row.parentNode.querySelector('[role="alert"]')?.textContent.includes(`Could not resume automatic sync: Error: ${detail}`))
    assert.ok(byText(row, "button", "Resume"))
    assert.equal(h.settingsCalls[0].write.config.paused, false)
  })
}

test("Resume waits for a delayed settings read-back without falsely reporting an error", async () => {
  let hold = false
  let release
  let begin
  const started = new Promise((resolve) => { begin = resolve })
  const delayed = new Promise((resolve) => { release = resolve })
  const h = harness(undefined, { configured: true, startPaused: true, settingsRead(kind) {
    if (hold && kind === "info") {
      begin()
      return delayed
    }
  } })
  const page = h.openSettings()
  selectOption(page.querySelector('[aria-label="OpenCode project"]'), localProject)
  await flush()
  const row = page.querySelector('[data-action="kanban-sync-pause"]')
  hold = true
  try {
    byText(row, "button", "Resume").click()
    await started
    await flush()
    assert.equal(h.settingsCalls[0].write.config.paused, false)
    assert.equal(byText(row, "button", "Resume").disabled, true)
    assert.equal(row.parentNode.querySelector('[role="alert"]'), null)
  } finally { release() }
  await flush()
  assert.equal(byText(row, "button", "Pause").disabled, false)
  assert.equal(row.parentNode.querySelector('[role="alert"]'), null)
})

test("native settings hide owner controls for remote and denied projects; disconnect cancellation does not write", async () => {
  const denied = harness(undefined, { configured: true, allowOwner: false })
  const page = denied.openSettings()
  const pick = page.querySelector('[aria-label="OpenCode project"]')
  selectOption(pick, remoteProject)
  await flush()
  assert.match(page.textContent, /cannot change this project's sync settings/)
  assert.match(page.textContent, /served by a remote OpenCode server/)
  assert.equal(page.querySelector('[role="status"]').dataset.kbSyncAccess, "not-sidecar")
  assert.equal(byText(page, "button", "Test connection"), undefined)
  selectOption(pick, localProject)
  await flush()
  assert.match(page.textContent, /cannot change this project's sync settings/)
  assert.match(page.textContent, /has not registered this computer's own server/)
  assert.equal(page.querySelector('[role="status"]').dataset.kbSyncAccess, "no-endpoint")
  assert.equal(byText(page, "button", "Disconnect"), undefined)
  assert.deepEqual(denied.settingsCalls, [])
  assert.deepEqual(denied.accessChecks, [{ sessionID: "ses_a", projectID: "a" }])
  const cancelled = harness(undefined, { configured: true, approve: false })
  await flush()
  cancelled.mount.querySelector("[data-kb-sync-placement]").click()
  const selected = cancelled.openSettings()
  await flush()
  byText(selected, "button", "Disconnect").click()
  await flush()
  assert.equal(cancelled.confirms.length, 1)
  assert.deepEqual(cancelled.settingsCalls, [])
})

test("an isolated profile names the failed ownership check, hides owner controls and keeps the read path", async () => {
  const h = harness(undefined, { configured: true, desktop: false })
  await flush()
  h.mount.querySelector("[data-kb-sync-placement]").click()
  const page = h.openSettings()
  await flush()
  const status = page.querySelector('[role="status"]')
  assert.match(status.textContent, /not running inside OpenCode Desktop/)
  assert.equal(status.dataset.kbSyncAccess, "not-desktop")
  assert.equal(byText(page, "button", "Test connection"), undefined)
  assert.equal(byText(page, "button", "Disconnect"), undefined)
  assert.equal(h.accessChecks.length, 0, "no Desktop main process is asked")
  const sections = [...page.querySelectorAll("section[aria-label]")].map((n) => n.getAttribute("aria-label"))
  assert.deepEqual(sections, ["Project", "Connection", "Connect", "Automatic sync", "Status and recovery"])
  assert.ok(page.querySelector('[data-action="kanban-sync-status"]'), "sync status still renders")
  assert.ok(page.querySelector('[data-action="kanban-sync-conflicts"]'), "conflict review still renders")
  const details = page.querySelector("details[data-kb-sync-diagnostic]")
  assert.match(details.textContent, /not-desktop · ctx\.desktop: this window has no Desktop main process/)
})

test("a refused host call says so, records the check and HTTP status, and offers a retry without credentials", async () => {
  const accessDenial = {
    owner: false, code: "session-refused", failed: "response", detail: "HTTP 401 from 127.0.0.1:4096",
    reason: "The desktop host refused the ownership check: Desktop's own server did not confirm this chat, so writes are disabled rather than failing later. The board, sync status and conflict review still work here.",
  }
  const h = harness(undefined, { configured: true, allowOwner: false, accessDenial })
  await flush()
  h.mount.querySelector("[data-kb-sync-placement]").click()
  const page = h.openSettings()
  await flush()
  assert.match(page.textContent, /The desktop host refused the ownership check/)
  assert.equal(page.querySelector('[role="status"]').dataset.kbSyncAccess, "session-refused")
  const details = page.querySelector("details[data-kb-sync-diagnostic]")
  assert.match(details.textContent, /session-refused · response: HTTP 401 from 127\.0\.0\.1:4096/)
  assert.doesNotMatch(details.textContent, /authorization|bearer|token|password|ghp_|github_pat_[A-Za-z0-9_]+/i)
  const before = h.accessChecks.length
  byText(page, "button", "Check again").click()
  await flush()
  assert.equal(h.accessChecks.length, before + 1, "Check again re-runs only the ownership check")
  assert.deepEqual(h.settingsCalls, [])
})

for (const [key, message] of [
  ["infoError", "The selected session could not be found."],
  ["accessError", "The Desktop access call failed."],
  ["readAccessError", "The Desktop settings read failed."],
]) {
  test(`selecting a project keeps the Server row and shows the ${key} error`, async () => {
    const h = harness(undefined, { configured: true, [key]: message })
    const page = h.openSettings()
    const picker = page.querySelector('[aria-label="OpenCode project"]')
    selectOption(picker, localProject)
    await flush()
    assert.ok(page.querySelector('[data-action="kanban-sync-server"]'))
    assert.ok(page.querySelector('[role="alert"]').textContent.includes(`Error: ${message}`))
    assert.ok(byText(page, "button", "Check again"))
    assert.equal(byText(page, "button", "Pause"), undefined, "owner controls must wait for the read")
    assert.deepEqual(h.settingsCalls, [])
  })
}

test("selected-project DOMException is visible and does not take down the picker", async () => {
  const h = harness(undefined, { configured: true })
  const row = h.ctx.ui.SettingsRow
  h.ctx.ui = { ...h.ctx.ui, SettingsRow: (props) => {
    if (props.id === "kanban-sync-pause") throw new window.DOMException("The settings node was detached.", "NotFoundError")
    return row(props)
  } }
  const page = h.openSettings()
  const picker = page.querySelector('[aria-label="OpenCode project"]')
  selectOption(picker, localProject)
  await flush()
  assert.match(page.querySelector('[role="alert"]').textContent, /NotFoundError: The settings node was detached/)
  assert.ok(page.querySelector('[data-action="kanban-sync-server"]'))
  h.ctx.ui = { ...h.ctx.ui, SettingsRow: row }
  byText(page, "button", "Retry settings").click()
  await flush()
  assert.equal(page.querySelector('[role="alert"]'), null)
  assert.ok(byText(page, "button", "Pause"))
})

test("changing the keyed project aborts pending reads without putting errors into the next render", async () => {
  let hold = false
  const started = [], aborted = []
  const h = harness(undefined, { configured: true, settingsRead(kind, id, signal) {
    if (!hold || id !== "sidecar") return
    started.push(kind)
    return new Promise((_resolve, reject) => {
      const cancel = () => { aborted.push(kind); reject(new window.DOMException("This operation was aborted", "AbortError")) }
      if (signal.aborted) cancel()
      else signal.addEventListener("abort", cancel, { once: true })
    })
  } })
  await flush()
  hold = true
  const page = h.openSettings()
  const picker = page.querySelector('[aria-label="OpenCode project"]')
  selectOption(picker, localProject)
  await flush()
  assert.deepEqual(started.sort(), ["info", "status"])
  selectOption(picker, remoteProject)
  await flush()
  assert.deepEqual(aborted.sort(), ["info", "status"])
  assert.ok(page.querySelector('[data-action="kanban-sync-server"]'))
  assert.equal(page.querySelector('[role="alert"]'), null)
  assert.equal(page.querySelector('[role="status"]').dataset.kbSyncAccess, "not-sidecar")
  hold = false
  selectOption(picker, localProject)
  await flush()
  assert.ok(byText(page, "button", "Pause"))
  assert.equal(page.querySelector('[role="alert"]'), null)
})

test("Desktop project selection uses CSS-safe tokens for the live Windows session shape", async () => {
  const directory = String.raw`C:\work\fixture\.config\opencode`
  const h = harness(undefined, { configured: true, acceptDestinations: [directory], session: {
    key: "sidecar\nses_a", id: "ses_a", projectID: "a", location: { directory },
  } })
  h.server.name = "Desktop fixture"
  const select = h.ctx.ui.Select
  h.ctx.ui = { ...h.ctx.ui, Select: (props) => {
    const element = select(props)
    if (props.label === "OpenCode project") solid.createRenderEffect(() => {
      const key = props.value
      if (!key) return
      // The native host's listbox uses querySelector(`[data-key="${key}"]`).
      // happy-dom accepts invalid selector strings, so enforce CSS quoted-string syntax here.
      if (/["\\\r\n\f]/.test(key)) throw new window.DOMException("Invalid listbox key in CSS selector.", "SyntaxError")
      document.querySelector(`[data-key="${key}"]`)
    })
    return element
  } }
  const page = h.openSettings()
  const picker = page.querySelector('[aria-label="OpenCode project"]')
  const option = [...picker.options].find((entry) => entry.textContent.includes("opencode — Desktop fixture"))
  assert.ok(option, "the real location-only shape produces the local option")
  assert.doesNotMatch(option.value, /["\\\r\n\f]/, "the option is safe in the host selector")
  selectOption(picker, option.value)
  await flush()
  assert.equal(page.querySelector('[role="alert"]'), null)
  assert.match(page.querySelector('[data-action="kanban-sync-server"]').textContent, /Desktop fixture/)
  assert.ok(byText(page, "button", "Pause"))
})

test("a selected value that throws in the outer host Select shows the page-level fallback", async () => {
  const h = harness(undefined, { configured: true })
  const select = h.ctx.ui.Select
  h.ctx.ui = { ...h.ctx.ui, Select: (props) => {
    const element = select(props)
    if (props.label === "OpenCode project") solid.createRenderEffect(() => {
      if (props.value) throw new window.DOMException("The host could not render the selected option.", "SyntaxError")
    })
    return element
  } }
  const page = h.openSettings()
  selectOption(page.querySelector('[aria-label="OpenCode project"]'), localProject)
  await flush()
  assert.match(page.querySelector('[role="alert"]').textContent, /SyntaxError: The host could not render the selected option/)
  byText(page, "button", "Retry settings").click()
  await flush()
  assert.ok(page.querySelector('[data-action="kanban-sync-server"]'))
})

test("Test connection displays the unsupported shared-board message unchanged", async () => {
  const previewError = "Unsupported shared-board format. Update the Kanban plugin on every computer. Nothing was published."
  const h = harness(undefined, { configured: true, previewError })
  await flush()
  h.mount.querySelector("[data-kb-sync-placement]").click()
  const page = h.openSettings()
  await flush()
  byText(page, "button", "Test connection").click()
  await flush()
  assert.ok(page.textContent.includes(previewError))
  assert.deepEqual(h.settingsCalls, [{ preview: null }])
})

test("native seed previews and backs up before confirmation, then writes only its approved settings", async () => {
  const h = harness()
  await flush()
  h.mount.querySelector("[data-kb-sync-placement]").click()
  const page = h.openSettings()
  await flush()
  const repo = page.querySelector('[aria-label="GitHub repository"]')
  repo.value = "https://github.com/test/board"
  repo.dispatchEvent(new Event("input"))
  byText(page, "button", "Test connection").click()
  await flush()
  assert.deepEqual(h.settingsCalls, [{ preview: { repository: "test/board", branch: "" } }])
  byText(page, "button", "Seed").click()
  await flush()
  assert.match(h.confirms.at(-1).description, /test\/board.*No remote document.*backup: fixture-backup.json/)
  assert.deepEqual(h.settingsCalls.map((call) => Object.keys(call)[0]), ["preview", "preview", "backup", "write", "bind"])
  assert.equal(h.settingsCalls[2].backup.version, 0)
  assert.deepEqual(h.settingsCalls[3].write.config, { ...sampleConfig, mode: "seed", approval: { head: "a".repeat(40), version: 0 } })
})

test("the Board GitHub status is one icon-only control that opens native settings at 320/500/790px", async () => {
  const status = { state: "connected", lastCheckAt: 1, nextRetryAt: null, pending: 2, conflicts: 1 }
  const h = harness(undefined, { configured: true, syncStatus: status, conflicts: [{
    id: "conflict-1", canReapply: true, entity: { kind: "card", id: "card-1" },
    field: "title", actor: "Peer", reason: "Changed", kept: "<b>First</b>", attempted: "Second",
  }] })
  await flush()
  for (const [width, placement] of [[320, "toolbar"], [500, "toolbar"], [790, "header"]]) {
    h.resize(width)
    const control = h.mount.querySelector(`[data-kb-sync-placement="${placement}"]`)
    assert.ok(control, `${width}px: ${placement}`)
    assert.equal(h.mount.querySelectorAll("[data-kb-sync-placement]").length, 1)
    assert.equal(control.textContent.trim(), "1", "only the positive conflict count is text")
    assert.doesNotMatch(control.textContent, /pending|Connected|Sync now/)
    assert.ok(h.mount.querySelector('button[aria-label="Board settings"]'), "the gear stays")
    control.click()
    await flush()
  }
  assert.deepEqual(h.settingsPages, ["github-sync", "github-sync", "github-sync"])
  assert.equal(byText(h.mount, "button", "Sync now"), undefined, "Sync now is not in the Board header")
  const page = h.openSettings()
  await flush()
  assert.ok(byText(page, "button", "Sync now"), "Sync now stays in Settings")
  byText(page, "button", "Sync now").click()
  await flush()
  assert.deepEqual(h.syncRequests, [{ sessionID: "ses_a" }])
  byText(page, "button", "Review conflicts").click()
  await flush()
  const review = page.querySelector('section[aria-label="Sync conflicts"]')
  assert.match(review.textContent, /<b>First<\/b>/)
  assert.equal(review.querySelector("b"), null, "a remote conflict label is never rendered as markup")
  byText(review, "button", "Reapply").click()
  await flush()
  assert.deepEqual(h.syncRequests.at(-1).resolve.change, { kind: "resolveSyncConflict", id: "conflict-1", action: "reapply" })
  const retry = { ...status, state: "error", nextRetryAt: 9_000 }
  h.server.setSyncStatus(retry, "another-project")
  assert.equal(h.mount.querySelector("[data-kb-sync-placement]").dataset.kbSyncState, "connected",
    "a foreign project event never changes this Board")
  h.server.setSyncStatus(retry)
  const warning = h.mount.querySelector("[data-kb-sync-placement]")
  assert.equal(warning.dataset.kbSyncState, "error")
  assert.equal(warning.dataset.kbSyncIcon, "warning")
  assert.equal(warning.querySelector("[data-icon]").dataset.icon, "warning")
  assert.match(warning.getAttribute("aria-label"), /Error.*1 conflict/)
})

test("the Board status does not churn on idle timestamps or pending counts and warns only with a positive conflict count", async () => {
  const status = { state: "connected", lastCheckAt: 1, nextRetryAt: null, pending: 2, conflicts: 0 }
  const h = harness(undefined, { syncStatus: status })
  await flush()
  const control = h.mount.querySelector("[data-kb-sync-placement]")
  assert.equal(control.textContent, "")
  assert.equal(control.dataset.kbSyncState, "connected")
  assert.equal(control.dataset.kbSyncIcon, "github")
  assert.equal(control.querySelector("[data-icon]").dataset.icon, "github")
  assert.match(control.getAttribute("aria-label"), /GitHub Sync settings.*Connected/)
  assert.equal(control.querySelector('[role="progressbar"]'), null)
  const before = control.outerHTML
  // Five idle checks would arrive with a new lastCheckAt (and here a pending count too).
  for (let i = 0; i < 5; i++) {
    h.server.setSyncStatus({ ...status, lastCheckAt: 10 + i, pending: i })
    await flush()
  }
  assert.equal(control.outerHTML, before, "no text node or attribute changes on idle checks")
  assert.equal(control.textContent, "")

  h.server.setSyncStatus({ ...status, state: "paused" })
  await flush()
  assert.equal(control.dataset.kbSyncState, "paused")
  assert.equal(control.dataset.kbSyncIcon, "github", "paused stays a muted GitHub mark")
  assert.equal(control.textContent, "")

  h.server.setSyncStatus({ ...status, state: "needs-attention", conflicts: 2 })
  await flush()
  assert.equal(control.dataset.kbSyncState, "needs-attention")
  assert.equal(control.dataset.kbSyncIcon, "warning")
  assert.equal(control.querySelector("[data-icon]").dataset.icon, "warning")
  assert.equal(control.textContent.trim(), "2")
  assert.doesNotMatch(control.textContent, /pending|conflicts/i)
  assert.match(control.getAttribute("aria-label"), /2 conflicts/)
})

test("a transient read race during a publish never turns the Board icon into a warning", async () => {
  const status = { state: "connected", lastCheckAt: 1, nextRetryAt: null, pending: 1, conflicts: 0 }
  const h = harness(undefined, { syncStatus: status })
  await flush()
  const control = h.mount.querySelector("[data-kb-sync-placement]")
  const seen = []
  // The sequence the fixed worker produces for a recovered race: an in-flight
  // check, then the same connected state with only a newer check time. No
  // needs-attention or error state is injected because none is emitted.
  for (const next of [{ ...status, state: "syncing" }, { ...status, lastCheckAt: 2 }]) {
    h.server.setSyncStatus(next)
    await flush()
    seen.push({ state: control.dataset.kbSyncState, icon: control.dataset.kbSyncIcon })
    assert.equal(control.querySelector('[data-icon="warning"]'), null, "no warning mark at any point")
    assert.equal(control.dataset.kbSyncIcon, "github")
    assert.doesNotMatch(control.getAttribute("aria-label"), /Needs attention|Error/)
  }
  assert.deepEqual(seen, [{ state: "syncing", icon: "github" }, { state: "connected", icon: "github" }])
  assert.equal(control.dataset.kbSyncState, "connected")
  assert.equal(control.querySelector("[data-icon]").dataset.icon, "github")
  assert.equal(control.textContent.trim(), "", "the pending count never becomes text")
  assert.match(control.getAttribute("aria-label"), /GitHub Sync settings.*Connected/)
})

test("the Board status shows a spinner only while a sync is injected as in flight", async () => {
  const status = { state: "connected", lastCheckAt: 1, nextRetryAt: null, pending: 0, conflicts: 0 }
  const h = harness(undefined, { syncStatus: status })
  await flush()
  const control = h.mount.querySelector("[data-kb-sync-placement]")
  h.server.setSyncStatus({ ...status, state: "syncing", pending: 1 })
  await flush()
  assert.equal(control.dataset.kbSyncState, "syncing")
  assert.ok(control.querySelector('[role="progressbar"]'), "a real in-flight call shows the spinner")
  assert.equal(control.textContent, "", "no pending count or text beside the spinner")
  h.server.setSyncStatus({ ...status, lastCheckAt: 2 })
  await flush()
  assert.equal(control.querySelector('[role="progressbar"]'), null)
  assert.equal(control.dataset.kbSyncState, "connected")
})

test("two mounted panels refresh their boards and sync status through the project events", async () => {
  const status = { state: "connected", lastCheckAt: 1, nextRetryAt: null, pending: 0, conflicts: 0 }
  const h = harness(undefined, { syncStatus: status })
  const second = h.openSecondPanel()
  await flush()
  await h.server.board.mutate({ projectID: "a", actor: "Peer" }, { kind: "create", input: { title: "Both panels see this" } }, 0)
  h.server.setSyncStatus({ ...status, state: "syncing", pending: 1 })
  await flush()
  for (const panel of [h.mount, second]) {
    assert.match(panel.textContent, /Both panels see this/)
    assert.equal(panel.querySelector("[data-kb-sync-placement]").dataset.kbSyncState, "syncing")
    assert.ok(panel.querySelector("[data-kb-sync-placement] [role='progressbar']"))
  }
})

test("setup registers the panel, menu item, four commands and two slots", () => {
  const h = harness()
  assert.equal(h.reg.panels.length, 1)
  assert.equal(h.reg.panels[0].region, "side")
  assert.equal(h.reg.menus.length, 1)
  const commands = h.reg.commands.map((g) => g())
  assert.deepEqual(commands.map((c) => c.id).sort(), ["card", "find", "open", "open-card"])
  assert.equal(commands.find((c) => c.id === "open").bind, "mod+shift+k")
  assert.equal(commands.find((c) => c.id === "find").bind, "mod+shift+j")
  assert.deepEqual(commands.filter((c) => c.slash).map((c) => c.slash.name).sort(), ["card", "card-open"])
  assert.deepEqual(h.reg.slots.map((s) => s.at).sort(), ["session.header", "session.location.menu"])
})

test("the header button is only an icon and keeps its name for screen readers", () => {
  const h = harness()
  const slot = h.reg.slots.find((s) => s.at === "session.header")
  const box = el("div")
  disposers.push(web.render(() => slot.render({ session: h.ctx.sessions.current() }), box))
  const button = box.querySelector("button")
  assert.equal(button.querySelector("[data-header-count]"), null)
  assert.equal(button.getAttribute("data-icon"), "task")
  assert.equal(button.textContent, "Board")
  assert.equal(button.querySelector("span").style.getPropertyValue("clip-path"), "inset(50%)")
  assert.equal(box.querySelector("[data-tooltip]").dataset.tooltip, "Board")
})

test("the header count appears, goes up, and drops when a card is done", async () => {
  const h = harness()
  const slot = h.reg.slots.find((s) => s.at === "session.header")
  const box = el("div")
  document.body.append(box)
  disposers.push(web.render(() => slot.render({ session: h.ctx.sessions.current() }), box))
  await flush()
  const shown = () => box.querySelector("[data-header-count]")?.textContent
  const tooltip = () => box.querySelector("[data-tooltip]").dataset.tooltip
  const add = async (title) => {
    h.mount.querySelector('[aria-label="Add card to Todo"]').click()
    await flush()
    const input = h.mount.querySelector('input[aria-label="New card in Todo"]')
    input.value = title
    input.dispatchEvent(new window.Event("input"))
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter" }))
    await flush()
    await flush()
  }
  assert.equal(shown(), undefined)
  await add("One")
  assert.equal(shown(), "1")
  await add("Two")
  assert.equal(shown(), "2")
  assert.equal(box.querySelector("[data-header-count]").getAttribute("aria-hidden"), "true")
  assert.ok(box.querySelector("button").textContent.includes("Board (2 open)"))
  assert.equal(tooltip(), "Board (2 open)")
  const { version } = h.server.entries.get("board.a")
  await h.server.board.mutate({ projectID: "a", actor: "me" }, { kind: "move", id: h.boardDoc().cards[0].id, columnId: "done", index: 0 }, version)
  await flush()
  await flush()
  assert.equal(shown(), "1")
  assert.equal(tooltip(), "Board (1 open)")
})

test("the header button keeps its identity and keyboard focus as the count goes from zero to one and back", async () => {
  const h = harness()
  const slot = h.reg.slots.find((s) => s.at === "session.header")
  const box = el("div")
  document.body.append(box)
  disposers.push(web.render(() => slot.render({ session: h.ctx.sessions.current() }), box))
  await flush()
  const button = box.querySelector("button")
  const count = () => box.querySelector("[data-header-count]")?.textContent
  const tooltip = () => box.querySelector("[data-tooltip]").dataset.tooltip
  const scope = { projectID: "a", actor: "agent" }

  button.focus()
  assert.equal(document.activeElement, button)
  assert.equal(count(), undefined)
  await h.server.board.mutate(scope, { kind: "create", input: { title: "New open card" } }, 0)
  await flush()
  await flush()
  assert.equal(count(), "1")
  assert.ok(box.querySelector("button") === button, "adding a count must not replace the button")
  assert.equal(document.activeElement, button)
  assert.ok(button.textContent.includes("Board (1 open)"))
  assert.equal(tooltip(), "Board (1 open)")

  const { version } = h.server.entries.get("board.a")
  await h.server.board.mutate(scope, { kind: "move", id: h.boardDoc().cards[0].id, columnId: "done", index: 0 }, version)
  await flush()
  await flush()
  assert.equal(count(), undefined)
  assert.ok(box.querySelector("button") === button, "clearing the count must not replace the button")
  assert.equal(document.activeElement, button)
  assert.equal(button.textContent, "Board")
  assert.equal(tooltip(), "Board")
})

test("the sidebar entry sits below Automations, shows or hides the board, and goes away with the plugin", async () => {
  const [state, setState] = solid.createSignal("open")
  const calls = []
  const h = harness(undefined, {
    layout: {
      state,
      open(key, session, options) {
        calls.push(["open", key, session.id, options])
        setState("visible")
      },
      hide(key, session) {
        calls.push(["hide", key, session.id])
        setState("open")
      },
    },
  })
  const settle = () => new Promise((resolve) => setTimeout(resolve, 60))
  const nav = el("div", {},
    el("button", { "data-action": "vertical-tabs-automations", class: "row" }),
    el("button", { "data-action": "vertical-tabs-settings" }))
  document.body.append(nav)
  await settle()
  const rows = () => [...nav.children].map((node) => node.getAttribute("data-action"))
  assert.deepEqual(rows(), ["vertical-tabs-automations", "sidebar-entry-opencode-kanban", "vertical-tabs-settings"])
  const entry = nav.children[1]
  assert.equal(entry.textContent, "Board")
  assert.equal(entry.className, "row")
  assert.equal(entry.getAttribute("aria-pressed"), "false")
  entry.click()
  assert.deepEqual(calls, [["open", "opencode-kanban:main", "ses_a", undefined]])
  assert.equal(entry.getAttribute("aria-pressed"), "true")
  assert.equal(entry.getAttribute("data-state"), "pressed")
  entry.click()
  assert.deepEqual(calls.at(-1), ["hide", "opencode-kanban:main", "ses_a"])
  assert.equal(entry.getAttribute("aria-pressed"), "false")
  assert.equal(entry.hasAttribute("data-state"), false)
  h.ctx.sessions.current = () => undefined
  entry.click()
  assert.equal(h.alerts.at(-1).title, "Open a project first")
  h.root()
  await settle()
  assert.deepEqual(rows(), ["vertical-tabs-automations", "vertical-tabs-settings"])
})

test("the panel renders the four default columns and adds a card inline", async () => {
  const h = harness()
  await flush()
  const region = h.mount.querySelector('[aria-label="Kanban board"]')
  assert.ok(region, "board region")
  assert.equal(h.mount.querySelector('[data-menu="Project"]'), null)
  assert.equal(byText(h.mount, "[role=tab]", "All boards"), undefined)
  const columns = [...h.mount.querySelectorAll("[data-kb-column]")].map((n) => n.dataset.kbColumn)
  assert.deepEqual(columns, ["todo", "in_progress", "review", "done"])
  h.mount.querySelector('[aria-label="Add card to Todo"]').click()
  await flush()
  const input = h.mount.querySelector('input[aria-label="New card in Todo"]')
  input.value = "Smoke card"
  input.dispatchEvent(new window.Event("input"))
  input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter" }))
  await flush()
  assert.equal(h.boardDoc().cards.length, 1)
  assert.equal(h.boardDoc().cards[0].title, "Smoke card")
  assert.ok(h.mount.querySelector('[data-kb-card]'), "card rendered")
})

test("a server-side card appears in the mounted panel on its project event", async () => {
  const h = harness()
  await flush()
  await h.server.board.mutate({ projectID: "a", actor: "agent" }, { kind: "create", input: { title: "Agent card" } }, 0)
  await flush()
  assert.match(h.mount.textContent, /Agent card/)
  for (const fire of h.server.listeners) fire({ data: { projectID: "b", version: 2 } })
  await flush()
  assert.match(h.mount.textContent, /Agent card/)
})

test("missing server shows an unavailable board and never opens the old local store", async () => {
  const h = harness(undefined, { missingServer: true })
  await flush()
  assert.match(h.mount.textContent, /Board unavailable/)
  assert.equal(h.stores.size, 0)
})

test("a session whose project worktree differs from its own directory loads the board from its own directory", async () => {
  const h = harness(undefined, {
    session: {
      key: "sidecar\nses_a", id: "ses_a", directory: "C:/work/scheduled",
      location: { directory: "C:/work/scheduled" }, project: { id: "a", worktree: "C:/work/opencode" },
    },
    acceptDestinations: ["C:/work/scheduled"],
  })
  await flush()
  assert.ok(h.mount.querySelector('[aria-label="Kanban board"]'), "the board renders")
  assert.deepEqual(h.reads, ["C:/work/scheduled"], "the destination is the session's own location directory")
  assert.doesNotMatch(h.mount.textContent, /does not belong/)
  assert.deepEqual([...h.mount.querySelectorAll("[data-kb-column]")].map((node) => node.dataset.kbColumn),
    ["todo", "in_progress", "review", "done"])
})

test("a global-sentinel session loads its board from its own path, not the sentinel worktree", async () => {
  const h = harness(undefined, {
    session: {
      key: "sidecar\nses_a", id: "ses_a", directory: "C:/work/scratch",
      location: { directory: "C:/work/scratch" }, project: { id: "global", worktree: "/" },
    },
    acceptDestinations: ["C:/work/scratch"],
  })
  await flush()
  assert.ok(h.mount.querySelector('[aria-label="Kanban board"]'))
  assert.deepEqual(h.reads, ["C:/work/scratch"])
  assert.doesNotMatch(h.mount.textContent, /does not belong/)
})

test("a refused destination retries once, then names the entries, the config file and the reload", async () => {
  const diagnostic = {
    chat: { projectID: "a", directory: "C:/work/scheduled" },
    plugin: { projectID: "b", directory: "C:/work/opencode" },
    chatProjectKey: "a", pluginProjectKey: "b", match: false, failed: ["projectKey"],
    registration: { status: "missing", found: [] }, entries: [],
    report: 'Kanban diagnostic\nchat:    project "a" (C:/work/scheduled)\nplugin:  project "b" (C:/work/opencode)\n' +
      'failed:  project key — chat "a" / plugin "b"\nregistration in C:/work/scheduled/opencode.jsonc: missing opencode-kanban, orchestration-plugin',
  }
  const h = harness(undefined, {
    session: {
      key: "sidecar\nses_a", id: "ses_a", directory: "C:/work/scheduled",
      location: { directory: "C:/work/scheduled" }, project: { id: "a", worktree: "C:/work/opencode" },
    },
    refuseDestination: true,
    serverRefusal: true,
    diagnostic,
    projectRows: [
      { id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", canonical: "C:/work/scheduled", time: { created: 1000 } },
      { id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", canonical: "C:/work/scheduled", time: { created: 2000 } },
    ],
  })
  await flush()
  assert.deepEqual(h.reads, ["C:/work/scheduled", "C:/work/opencode"], "one fallback to the project scope after the session's own directory is refused")
  assert.match(h.mount.textContent, /Board unavailable/)
  assert.match(h.mount.textContent, /project "scheduled"/, "the message names this chat's project")
  assert.match(h.mount.textContent, /does not belong to the RPC destination project/)
  assert.match(h.mount.textContent, /C:\/work\/scheduled\/opencode\.jsonc/, "the target config file is named")
  assert.match(h.mount.textContent, /"package": "C:\/plugins\/kanban"/, "the exact package entry is named")
  assert.match(h.mount.textContent, /"package": "C:\/plugins\/orchestration-plugin"/)
  assert.match(h.mount.textContent, /reload OpenCode/)
  assert.doesNotMatch(h.mount.textContent, /Reopen this chat/)
  await flush()
  assert.equal(h.reads.length, 2, "no retry loop")

  // One click on Diagnose reports what each side says; the call itself is not the guarded read.
  const diagnosers = [...h.mount.querySelectorAll("button")].filter((node) => node.textContent.trim() === "Diagnose")
  assert.equal(diagnosers.length, 1)
  diagnosers[0].click()
  await flush()
  assert.equal(h.alerts.length, 1)
  assert.equal(h.alerts[0].title, "Kanban diagnostic")
  assert.match(h.alerts[0].description, /chat:    project "a" \(C:\/work\/scheduled\)/)
  assert.match(h.alerts[0].description, /plugin:  project "b" \(C:\/work\/opencode\)/)
  assert.match(h.alerts[0].description, /failed:  project key — chat "a" \/ plugin "b"/)
  assert.match(h.alerts[0].description, /project rows for C:\/work\/scheduled: 2 \(2 distinct ids\)/)
  assert.match(h.alerts[0].description, /no unique worktree key/)
  assert.match(h.alerts[0].description, /aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/)
})

test("migrates a populated Desktop board on first open and never reads or writes it again", async () => {
  const seed = harness()
  await flush()
  const fixture = await seed.server.board.mutate({ projectID: "a", actor: "me" }, { kind: "create", input: { title: "Legacy card" } }, 0)
  const h = harness(undefined, { legacyDoc: fixture.doc })
  await flush()
  assert.match(h.mount.textContent, /Legacy card/)
  assert.equal(h.legacyOpens(), 1)
  h.reopen()
  await flush()
  assert.match(h.mount.textContent, /Legacy card/)
  assert.equal(h.legacyOpens(), 1)
  const card = h.boardDoc().cards[0]
  await h.server.board.mutate({ projectID: "a", actor: "agent" }, { kind: "update", id: card.id, patch: { title: "Server card" } }, 1)
  await flush()
  assert.match(h.mount.textContent, /Server card/)
  assert.equal([...h.stores.values()][0].value.doc, fixture.doc)
  assert.equal(h.boardDoc().cards.length, 1)
})

test("first Desktop open merges the old cards after an agent write, then never opens the old store again", async () => {
  const seed = harness()
  const agent = await seed.server.board.mutate({ projectID: "a", actor: "agent" }, { kind: "create", input: { title: "Agent first" } }, 0)
  const legacy = JSON.parse(agent.doc)
  legacy.cards[0].title = "Stale duplicate"
  legacy.cards.push({ ...legacy.cards[0], id: "legacy-only", title: "Legacy only" })
  const legacyDoc = JSON.stringify(legacy)
  const h = harness(undefined, { legacyDoc, serverDoc: agent })
  await flush()
  assert.match(h.mount.textContent, /Agent first/)
  assert.match(h.mount.textContent, /Legacy only/)
  assert.doesNotMatch(h.mount.textContent, /Stale duplicate/)
  assert.deepEqual(h.boardDoc().cards.map(({ title }) => title), ["Agent first", "Legacy only"])
  assert.equal(h.server.entries.get("board.a").legacyImported, true)
  h.reopen()
  await flush()
  assert.equal(h.legacyOpens(), 1)
  assert.equal(h.legacyImports(), 1)
  assert.equal(h.server.entries.get("board.a").version, 2)
  assert.equal([...h.stores.values()][0].value.doc, legacyDoc)
})

test("Swarm project switching uses a separate board and indexes changes in All boards", async () => {
  const projects = [
    { node: "sidecar", nodeName: "This machine", id: "a", name: "proj-a", worktree: "C:/work/proj-a" },
    { node: "pi", nodeName: "Pi", id: "b", name: "remote-project", worktree: "/work/remote-project" },
  ]
  const h = harness({ version: 1, projects: () => projects, refreshProjects: async () => {}, node: (id) => ({ name: id === "pi" ? "Pi" : "This machine" }) })
  await flush()
  h.mount.querySelector('[data-menu-item="remote-project — /work/remote-project"]').click()
  await flush()
  h.mount.querySelector('[aria-label="Add card to Todo"]').click()
  await flush()
  const input = h.mount.querySelector('[aria-label="New card in Todo"]')
  input.value = "Remote fixture card"
  input.dispatchEvent(new window.Event("input"))
  input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter" }))
  await flush()
  assert.match(h.mount.textContent, /Remote fixture card/)
  byText(h.mount, '[role=tab]', "All boards").click()
  await flush()
  const overview = h.mount.querySelector('[data-kb-all-boards]')
  assert.match(overview.textContent, /This machine.*No board yet.*Pi.*1 open · 0 in progress · 0 done/)
  h.mount.querySelector(`[data-menu-item="Back to this chat's project"]`).click()
  await flush()
  assert.doesNotMatch(h.mount.textContent, /Remote fixture card/)
})

test("Alt+ArrowRight moves the focused card and offers Undo", async () => {
  const h = harness()
  await flush()
  h.mount.querySelector('[aria-label="Add card to Todo"]').click()
  await flush()
  const input = h.mount.querySelector('input[aria-label="New card in Todo"]')
  input.value = "Mover"
  input.dispatchEvent(new window.Event("input"))
  input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter" }))
  await flush()
  const card = h.mount.querySelector("[data-kb-card]")
  card.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowRight", altKey: true, bubbles: true }))
  await flush()
  assert.equal(h.boardDoc().cards[0].columnId, "in_progress")
  const undo = h.toasts.find((t) => t.title === "Moved to In Progress")
  assert.ok(undo?.actions?.[0]?.label === "Undo")
  undo.actions[0].run()
  await flush()
  assert.equal(h.boardDoc().cards[0].columnId, "todo")
})

test("Undo of an older change is refused once the board changed since", async () => {
  const h = harness()
  await flush()
  h.mount.querySelector('[aria-label="Add card to Todo"]').click()
  await flush()
  const input = h.mount.querySelector('input[aria-label="New card in Todo"]')
  input.value = "Twice"
  input.dispatchEvent(new window.Event("input"))
  input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter" }))
  await flush()
  const press = () => h.mount.querySelector("[data-kb-card]").dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowRight", altKey: true, bubbles: true }))
  press()
  await flush()
  press()
  await flush()
  assert.equal(h.boardDoc().cards[0].columnId, "review")
  const first = h.toasts.find((t) => t.title === "Moved to In Progress")
  first.actions[0].run()
  await flush()
  assert.equal(h.boardDoc().cards[0].columnId, "review", "stale undo must not clobber the later move")
  assert.ok(h.toasts.some((t) => t.title === "Cannot undo"))
  h.toasts.find((t) => t.title === "Moved to Review").actions[0].run()
  await flush()
  assert.equal(h.boardDoc().cards[0].columnId, "in_progress")
})

test("detail view saves edits, and Start session creates, prompts, links and opens a chat", async () => {
  const h = harness()
  await flush()
  h.mount.querySelector('[aria-label="Add card to Todo"]').click()
  await flush()
  const input = h.mount.querySelector('input[aria-label="New card in Todo"]')
  input.value = "Detail me"
  input.dispatchEvent(new window.Event("input"))
  input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter" }))
  await flush()
  h.mount.querySelector("[data-kb-card]").click()
  await flush()
  const assignee = h.mount.querySelector('input[aria-label="Assignee"]')
  assignee.value = "ana"
  assignee.dispatchEvent(new window.Event("input"))
  await flush()
  byText(h.mount, "button", "Save").click()
  await flush()
  assert.equal(h.boardDoc().cards[0].assignee, "ana")
  assert.equal(h.boardDoc().notifications.length, 1)
  byText(h.mount, "button", "Start session").click()
  await flush()
  byText(document.body, "button", "Start session") // the dialog's own button
  const dialogButtons = [...document.querySelectorAll("[data-dialog-root] button")].filter((b) => b.textContent.trim() === "Start session")
  dialogButtons.at(-1).click()
  await flush()
  await flush()
  assert.deepEqual(h.prompts[0].create, { title: "Detail me", location: { directory: "C:/work/proj-a" } })
  assert.equal(h.prompts[1].prompt.text, "Detail me")
  assert.equal(h.boardDoc().cards[0].sessions[0].sessionID, "ses_test1")
  assert.equal(h.tabsOpened[0].s.id, "ses_test1")
})

async function openStart(h) {
  await flush()
  await h.server.board.mutate({ projectID: "a", actor: "me" }, { kind: "create", input: { title: "Pick me" } }, 0)
  await flush()
  byText(h.mount, "button", "Start session").click()
  await flush()
  await flush()
  const root = [...document.querySelectorAll("[data-dialog-root]")].at(-1)
  return {
    root,
    goal: () => root.querySelector('[role="switch"][aria-label="Start with goal"]'),
    model: () => root.querySelector('[role="group"][aria-label="Model"] button'),
    select: (label) => root.querySelector('select[aria-label="' + label + '"]'),
    start: async () => {
      [...root.querySelectorAll("button")].filter((b) => b.textContent.trim() === "Start session").at(-1).click()
      await flush()
      await flush()
    },
  }
}

test("Start session sends the chosen agent and a model from the searchable list", async () => {
  const h = harness()
  const asked = []
  let answer = encodeURIComponent('model:q/C:\\odd"model')
  h.ctx.dialogs.select = async (options) => { asked.push(options); return answer }
  const d = await openStart(h)
  assert.deepEqual([...d.select("Agent").options].map((o) => o.value).filter(Boolean), ["default", "agent%3Abuild", "agent%3Aplan"])
  d.select("Agent").value = "agent%3Aplan"
  d.select("Agent").dispatchEvent(new window.Event("change"))
  d.model().click()
  await flush()
  assert.equal(asked[0].placeholder, "Search models")
  assert.equal(asked[0].current, "default")
  assert.deepEqual(asked[0].options.map((o) => [o.group, o.title]), [
    [undefined, "Default model"],
    ["OpenCode Go", "Beam"], ["OpenAI", "Alpha"], ["OpenAI", "Zed"], ["Anthropic", "Fable"], ["DeepSeek", "Deep"], ["q", "Odd"],
  ])
  assert.equal(asked[0].options[1].description, "OpenCode Go · beam")
  for (const { value } of asked[0].options) assert.doesNotMatch(value, /["\\\n]/)
  assert.match(d.model().textContent, /Odd/)
  // Dismissing the list, or an answer that is no longer offered, keeps the pick.
  for (answer of [undefined, "gone"]) {
    d.model().click()
    await flush()
    assert.match(d.model().textContent, /Odd/)
  }
  assert.equal(d.root.querySelector("[data-kb-session-form]").style.getPropertyValue("height"), "100%")
  assert.match(d.root.querySelector("#kb-session-prompt").style.getPropertyValue("flex"), /^1\b/)
  await d.start()
  assert.deepEqual(h.prompts[0].create, {
    title: "Pick me", location: { directory: "C:/work/proj-a" }, agent: "plan", model: { providerID: "q", id: 'C:\\odd"model' },
  })
})

test("Start session can return to the default model, and lists models without provider names", async () => {
  const h = harness()
  h.ctx.servers.get("sidecar").client.provider.list = async () => { throw new Error("offline") }
  let asked
  const answers = ["model%3Aopenai%2Fzed", "default"]
  h.ctx.dialogs.select = async (options) => { asked = options; return answers.shift() }
  const d = await openStart(h)
  d.model().click()
  await flush()
  assert.match(d.model().textContent, /Zed/)
  assert.equal(asked.options[2].group, "openai")
  assert.doesNotMatch(d.root.textContent, /could not be loaded/)
  d.model().click()
  await flush()
  assert.match(d.model().textContent, /Default model/)
  await d.start()
  assert.deepEqual(h.prompts[0].create, { title: "Pick me", location: { directory: "C:/work/proj-a" } })
})

test("Start session still works with the defaults when the model list fails", async () => {
  const h = harness()
  h.ctx.servers.get("sidecar").client.model.list = async () => { throw new Error("offline") }
  const d = await openStart(h)
  assert.match(d.root.textContent, /Some choices could not be loaded/)
  assert.equal(d.model().disabled, true)
  assert.equal(d.select("Agent").disabled, false)
  await d.start()
  assert.deepEqual(h.prompts[0].create, { title: "Pick me", location: { directory: "C:/work/proj-a" } })
})

test("Start session works while a list is still loading and when list methods are missing", async () => {
  for (const break_ of [(client) => { client.model.list = () => new Promise(() => {}) }, (client) => { delete client.agent; delete client.model }]) {
    const h = harness()
    break_(h.ctx.servers.get("sidecar").client)
    const d = await openStart(h)
    assert.equal(d.model().disabled, true)
    assert.match(d.root.textContent, /Loading agents and models|Some choices could not be loaded/)
    await d.start()
    assert.deepEqual(h.prompts[0].create, { title: "Pick me", location: { directory: "C:/work/proj-a" } })
  }
})

test("Start session reloads the choices for another node and ignores late answers", async () => {
  const projects = [
    { node: "sidecar", nodeName: "This machine", id: "a", name: "proj-a", worktree: "C:/work/proj-a" },
    { node: "pi", nodeName: "Pi", id: "b", name: "remote-project", worktree: "/work/remote-project" },
  ]
  const h = harness({
    version: 1, projects: () => projects, refreshProjects: async () => {}, node: (id) => ({ name: id }),
    match: async () => ({ best: projects[1] }), track() {}, sessionState: () => "idle",
    NodePicker: (p) => { const b = el("button", { "data-node": "" }, "node"); b.addEventListener("click", () => p.onChange(p.value === "pi" ? "sidecar" : "pi")); return b },
    ProjectPicker: () => el("span", {}),
  })
  const local = h.ctx.servers.get("sidecar").client
  const remote = h.ctx.servers.get("pi").client
  const asked = []
  let late
  remote.session.create = async (input) => { asked.push({ create: input }); return { id: "ses_pi1" } }
  remote.session.prompt = async () => {}
  remote.agent = { list: async ({ location }) => { asked.push(location.directory); return { data: [{ id: "remote", name: "Remote", mode: "primary" }] } } }
  remote.model = { list: async () => ({ data: [] }) }
  remote.command = { list: async () => ({ data: [{ name: "goal" }] }) }
  remote.session.command = async () => { throw new Error("must not be called") }
  const localModels = local.model.list
  local.model.list = () => new Promise((resolve) => { late = async () => resolve(await localModels()) })
  const d = await openStart(h)
  d.select("Agent").value = "agent%3Aplan"
  d.select("Agent").dispatchEvent(new window.Event("change"))
  d.goal().click()
  assert.equal(d.goal().getAttribute("aria-checked"), "true")
  d.root.querySelector("[data-node]").click()
  await flush()
  await flush()
  await late()
  await flush()
  assert.deepEqual(asked, ["/work/remote-project"])
  assert.equal(d.select("Agent").value, "default")
  assert.deepEqual([...d.select("Agent").options].map((o) => o.value).filter(Boolean), ["default", "agent%3Aremote"])
  assert.equal(d.goal().disabled, true)
  assert.equal(d.goal().getAttribute("aria-checked"), "false")
  assert.match(d.root.textContent, /needs this board's own machine/)
  assert.equal(d.model().disabled, true)
  d.root.querySelector("[data-node]").click()
  await flush()
  await flush()
  assert.equal(d.goal().disabled, false)
  assert.equal(d.goal().getAttribute("aria-checked"), "false")
  d.root.querySelector("[data-node]").click()
  await flush()
  await flush()
  d.select("Agent").value = "agent%3Aremote"
  d.select("Agent").dispatchEvent(new window.Event("change"))
  await d.start()
  assert.deepEqual(asked.at(-1).create, { title: "Pick me", location: { directory: "/work/remote-project" }, agent: "remote" })
})

test("Start with goal is off by default and sends this card's scoped goal with the picks", async () => {
  const h = harness()
  const d = await openStart(h)
  const id = h.boardDoc().cards[0].id
  assert.equal(d.goal().getAttribute("aria-checked"), "false")
  assert.equal(d.goal().closest("[data-kb-session-form]"), d.model().closest("[data-kb-session-form]"))
  d.goal().click()
  assert.ok(d.root.querySelector("[data-kb-goal]").textContent.includes(id))
  d.select("Agent").value = "agent%3Aplan"
  d.select("Agent").dispatchEvent(new window.Event("change"))
  await d.start()
  assert.equal(h.prompts.length, 2)
  assert.equal(h.prompts[0].create.agent, "plan")
  const { sessionID, name, text } = h.prompts[1].command
  assert.deepEqual([sessionID, name], ["ses_test1", "goal"])
  assert.ok(text.startsWith("Complete Kanban card " + id + ": Pick me"))
  assert.match(text, /missing release is not a blocker/)
  assert.match(text, /Never let the board go stale, subtasks included/)
  assert.match(text, /only once, on the independent verdict for the current delivery/)
  assert.match(text, /Orchestrator \(you coordinate; you may not edit or run commands\)/)
  assert.match(text, /Single agent \(you do the work yourself; delegation is optional\)/)
  assert.match(text, /fix the source, build locally and retest/)
  assert.match(text, /Honor an owner pause or stop immediately/)
  assert.match(text, /no safe, authorized step remains anywhere in scope/)
  assert.match(text, /@Reviewer agent must check it/)
  assert.doesNotMatch(text, /Prompt from the owner/)
  assert.equal(h.boardDoc().cards[0].sessions[0].sessionID, "ses_test1")
})

test("Start with goal adds an edited prompt, refuses a too-long goal before creating a chat, and reports a failed goal", async () => {
  const h = harness()
  const d = await openStart(h)
  d.goal().click()
  const box = d.root.querySelector("#kb-session-prompt")
  const type = (value) => { box.value = value; box.dispatchEvent(new window.Event("input", { bubbles: true })) }
  type("x".repeat(4000))
  await d.start()
  assert.equal(h.prompts.length, 0)
  const alert = () => d.root.querySelector('[role="alert"]').textContent
  const oversized = /The goal is (\d+) characters .*the limit is 4000/.exec(alert())
  assert.ok(oversized)
  const room = 4000 - (Number(oversized[1]) - 4000)
  const ownerText = "Only the export".padEnd(room, "x")
  type(ownerText + "x")
  await d.start()
  assert.match(alert(), /The goal is 4001 characters/)
  assert.equal(h.prompts.length, 0)
  type(ownerText)
  h.ctx.servers.get("sidecar").client.session.command = async (input) => { h.prompts.push({ command: input }); throw new Error("refused") }
  await d.start()
  assert.equal(h.prompts[1].command.text.length, 4000)
  assert.ok(h.prompts[1].command.text.includes(`Prompt from the owner:\n${ownerText}\n`))
  assert.equal(h.prompts.some((p) => p.prompt), false)
  // The dialog closes, so pressing Start again cannot make a second chat.
  assert.deepEqual(h.toasts.filter((t) => /goal/.test(t.title)).map((t) => [t.title, t.description]), [["The chat opened without its goal", "refused"]])
  assert.equal(h.boardDoc().cards[0].sessions[0].sessionID, "ses_test1")
  assert.equal(h.tabsOpened[0].s.id, "ses_test1")
})

test("Start with goal can be turned off again, and a failing model list is reported", async () => {
  const h = harness()
  h.ctx.dialogs.select = async () => { throw new Error("no list") }
  const d = await openStart(h)
  d.model().click()
  await flush()
  assert.match(d.root.querySelector('[role="alert"]').textContent, /no list/)
  d.goal().click()
  d.goal().click()
  await d.start()
  assert.equal(h.prompts[1].prompt.text, "Pick me")
})

test("Start with goal never falls back to a draft without its goal", async () => {
  const h = harness()
  const d = await openStart(h)
  d.goal().click()
  delete h.ctx.servers.get("sidecar").client.session.create
  await d.start()
  assert.match(d.root.querySelector('[role="alert"]').textContent, /cannot start a chat with a goal/)
  assert.equal(h.prompts.length, 0)
})

test("a failed goal is still shown when linking the card fails too", async () => {
  const h = harness()
  const d = await openStart(h)
  d.goal().click()
  h.ctx.servers.get("sidecar").client.session.command = async () => {
    h.server.board.mutate = async () => { throw new Error("link refused") }
    throw new Error("goal refused")
  }
  await d.start()
  assert.match(d.root.querySelector('[role="alert"]').textContent, /could no longer be linked\. Its goal was not set either: goal refused/)
})

test("a late goal answer is ignored, and a chosen goal that becomes unavailable blocks Start with its switch visible", async () => {
  const projects = [{ node: "pi", nodeName: "Pi", id: "b", name: "remote-project", worktree: "/work/remote-project" }]
  const h = harness({
    version: 1, projects: () => projects, refreshProjects: async () => {}, node: (id) => ({ name: id }),
    match: async () => ({ best: projects[0] }), track() {}, sessionState: () => "idle",
    NodePicker: (p) => { const b = el("button", { "data-node": "" }, "node"); b.addEventListener("click", () => p.onChange("pi")); return b },
    ProjectPicker: () => el("span", {}),
  })
  let late
  h.ctx.servers.get("sidecar").client.command.list = () => new Promise((resolve) => { late = () => resolve({ data: [{ name: "goal" }] }) })
  h.ctx.servers.get("pi").client.session.create = async () => { throw new Error("must not be called") }
  const d = await openStart(h)
  assert.equal(d.goal(), null)
  d.root.querySelector("[data-node]").click()
  await flush()
  late()
  await flush()
  assert.equal(d.goal(), null)

  const [available, setAvailable] = solid.createSignal(true)
  const k = harness()
  const real = k.ctx.servers.get("sidecar")
  const original = k.ctx.servers.get
  k.ctx.servers.get = (id) => id === "sidecar"
    ? { ...real, client: available() ? real.client : { ...real.client, session: { ...real.client.session, create: undefined } } }
    : original(id)
  const e = await openStart(k)
  e.goal().click()
  setAvailable(false)
  await flush()
  assert.equal(e.goal().getAttribute("aria-checked"), "true")
  await e.start()
  assert.match(e.root.querySelector('[role="alert"]').textContent, /goal option is not available right now/)
  assert.equal(k.prompts.length, 0)
  e.goal().click()
  await flush()
  assert.equal(e.goal(), null)
})

test("Start with goal is not offered when the server has no goal command", async () => {
  for (const break_ of [(client) => { client.command.list = async () => ({ data: [{ name: "init" }] }) }, (client) => { delete client.command }, (client) => { delete client.session.command }]) {
    const h = harness()
    break_(h.ctx.servers.get("sidecar").client)
    const d = await openStart(h)
    assert.equal(d.goal(), null)
    await d.start()
    assert.equal(h.prompts[1].prompt.text, "Pick me")
  }
})

test("settings adds a column and the list and timeline tabs render", async () => {
  const h = harness()
  await flush()
  h.mount.querySelector('[aria-label="Board settings"]').click()
  await flush()
  const name = h.mount.querySelector('input[aria-label="New column name"]')
  name.value = "Blocked"
  name.dispatchEvent(new window.Event("input"))
  await flush()
  byText(h.mount, "button", "Add column").click()
  await flush()
  assert.deepEqual(h.boardDoc().columns.map((c) => c.id), ["todo", "in_progress", "review", "done", "blocked"])
  h.mount.querySelector('[aria-label="Back"]').click()
  await flush()
  byText(h.mount, "button", "List").click()
  await flush()
  assert.ok(h.mount.querySelector('[aria-label="Card list"]'))
  byText(h.mount, "button", "Timeline").click()
  await flush()
  assert.ok(byText(h.mount, "div", "No tasks to display."))
})

test("a 400px panel keeps header actions, tab labels and the toolbar reachable, then restores wide at 790px", async () => {
  const projects = [
    { node: "sidecar", nodeName: "This machine", id: "a", name: "proj-a", worktree: "C:/work/proj-a" },
    { node: "pi", nodeName: "Pi", id: "b", name: "remote-project", worktree: "/work/remote-project" },
  ]
  const board = emptyBoard()
  board.notifications = Array.from({ length: 12 }, (_, index) => ({
    id: `note-${index}`,
    recipient: "me",
    cardId: "missing-card",
    kind: "assigned",
    at: `2026-11-26T10:${String(index).padStart(2, "0")}:00.000Z`,
    readAt: null,
  }))
  const h = harness(
    { version: 1, projects: () => projects, refreshProjects: async () => {}, node: (id) => ({ name: id === "pi" ? "Pi" : "This machine" }) },
    { serverDoc: { doc: encodeBoard(board), version: 1 } },
  )
  await flush()
  h.resize(400)
  await flush()

  const header = h.mount.querySelector("[data-kb-header]")
  const title = h.mount.querySelector("[data-kb-header-title]")
  const actions = h.mount.querySelector("[data-kb-header-actions]")
  const strip = h.mount.querySelector("[data-kb-tabstrip]")
  const toolbar = h.mount.querySelector("[data-kb-tab-toolbar]")
  const search = h.mount.querySelector(".kb-search")
  assert.ok(header && title && actions && strip && toolbar && search, "responsive regions render")
  assert.equal(header.dataset.kbHeaderLayout, "narrow")
  assert.equal(strip.dataset.kbTabstripLayout, "stacked")
  assert.equal(toolbar.dataset.tight, "true")

  // Everything stays in the document and none of our wrappers hide it.
  for (const node of [header, title, actions, strip, toolbar, search]) {
    assert.notEqual(node.style.getPropertyValue("display"), "none")
    assert.notEqual(node.style.getPropertyValue("visibility"), "hidden")
    assert.notEqual(node.style.getPropertyValue("overflow"), "hidden")
  }
  assert.match(header.style.getPropertyValue("flex-wrap"), /wrap/)
  assert.match(actions.style.getPropertyValue("flex-wrap"), /wrap/)
  assert.match(actions.style.getPropertyValue("flex"), /1 1 100%/)
  assert.match(search.style.getPropertyValue("flex"), /1 1 100%/)
  assert.equal(search.style.getPropertyValue("width"), "100%")

  assert.ok(h.mount.querySelector('[data-menu="Project"]'), "Swarm Project menu")
  assert.ok(byText(h.mount, "button", "Inbox (12)"), "multi-digit Inbox count")
  assert.ok(h.mount.querySelector('[aria-label="Find card"]'))
  assert.ok(h.mount.querySelector('[aria-label="Board settings"]'))
  assert.ok(byText(h.mount, "button", "New card"))
  assert.ok(h.mount.querySelector('input[aria-label="Search tasks"]'))
  assert.ok(h.mount.querySelector('[data-menu="Filter"]'))
  assert.ok(h.mount.querySelector('select[aria-label="Group tasks by"]'))
  assert.ok(h.mount.querySelector('[aria-label="Compact cards"]'))
  assert.ok(h.mount.querySelector('[aria-label="Bulk edit"]'))
  for (const label of ["Board", "List", "Timeline", "All boards"]) {
    const tab = byText(h.mount, "[role=tab]", label)
    assert.ok(tab, `${label} tab stays present`)
    assert.equal(tab.style.getPropertyValue("white-space"), "nowrap", `${label} does not wrap`)
  }

  h.resize(640)
  await flush()
  assert.equal(header.dataset.kbHeaderLayout, "wide")
  assert.equal(strip.dataset.kbTabstripLayout, "stacked")
  assert.equal(toolbar.dataset.tight, "false")
  assert.equal(search.style.getPropertyValue("width"), "150px")
  assert.ok(byText(h.mount, "button", "Inbox (12)"))

  h.resize(790)
  await flush()
  assert.equal(header.dataset.kbHeaderLayout, "wide")
  assert.equal(strip.dataset.kbTabstripLayout, "wide")
  assert.equal(toolbar.dataset.tight, "false")
  assert.equal(search.style.getPropertyValue("width"), "150px")
  assert.match(actions.style.getPropertyValue("flex"), /0 1 auto/)
  assert.ok(byText(h.mount, "button", "Inbox (12)"))
  assert.ok(byText(h.mount, "[role=tab]", "All boards"))
})

test("a long card title wraps in the shared header at both panel widths", async () => {
  const h = harness()
  await flush()
  const long = "ExceptionallyLongUnbrokenCardTitleWithoutSpacesThatWouldOtherwiseOverlapTheHeaderActions"
  await h.server.board.mutate({ projectID: "a", actor: "me" }, { kind: "create", input: { title: long } }, 0)
  await flush()
  h.mount.querySelector("[data-kb-card]").click()
  await flush()

  const header = h.mount.querySelector("[data-kb-header]")
  const title = h.mount.querySelector("[data-kb-header-title]")
  assert.ok(header && title)
  assert.match(title.textContent, new RegExp(long))
  assert.equal(title.style.getPropertyValue("text-overflow"), "")
  assert.equal(title.querySelector("div").style.getPropertyValue("white-space"), "")
  assert.equal(title.querySelector("div").style.getPropertyValue("overflow-wrap"), "anywhere")

  h.resize(400)
  await flush()
  assert.equal(header.dataset.kbHeaderLayout, "narrow")
  assert.match(h.mount.querySelector("[data-kb-header-title]").textContent, new RegExp(long))

  h.resize(790)
  await flush()
  assert.equal(header.dataset.kbHeaderLayout, "wide")
  assert.match(h.mount.querySelector("[data-kb-header-title]").textContent, new RegExp(long))
})

test("the board draws one card per ticket and moves past its hidden subtasks", async () => {
  const fixture = emptyBoard()
  const same = testEnv()
  const env = () => same
  const base = createCard(fixture, { title: "Ticket" }, env("t")).board
  const ticket = base.cards[0].id
  let doc = createCard(base, { title: "Hidden subtask", parentId: ticket }, env("u")).board
  doc = createCard(doc, { title: "Finished subtask", parentId: ticket, columnId: "done" }, env("v")).board
  doc = createCard(doc, { title: "Other" }, env("w")).board
  const h = harness(undefined, { serverDoc: { doc: encodeBoard(doc), version: 1 } })
  await flush()
  const shown = () => [...h.mount.querySelectorAll("[data-kb-card]")].map((node) => node.dataset.kbCard)
  const other = doc.cards.find((card) => card.title === "Other").id
  assert.deepEqual(shown(), [ticket, other])
  assert.match(h.mount.querySelector(".kb-sub-fold").textContent, /1\/2$/)
  assert.ok(h.mount.querySelector('[role="progressbar"][aria-label="1 of 2 subtasks done"]'))
  assert.equal(h.mount.querySelector('[data-kb-column="done"]').getAttribute("aria-label"), "Done, 0 cards")
  const pick = async (label, value) => {
    const node = h.mount.querySelector('select[aria-label="' + label + '"]')
    node.value = value
    node.dispatchEvent(new window.Event("change"))
    await flush()
  }
  await pick("Group tasks by", "epic")
  assert.equal(shown().length, 4)
  const bulk = h.mount.querySelector('[aria-label="Bulk edit"]')
  bulk.click()
  await flush()
  h.mount.querySelector('[aria-label="Select task Hidden subtask"]').click()
  await flush()
  assert.match(h.mount.textContent, /1 selected/)
  await pick("Group tasks by", "none")
  assert.match(h.mount.textContent, /0 selected/)
  bulk.click()
  await flush()
  h.mount.querySelector('[data-kb-card="' + other + '"]')
    .dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowUp", altKey: true, bubbles: true }))
  await flush()
  assert.deepEqual(shown(), [other, ticket])
})

test("subtasks list under their parent by default, open on click, and the Filter menu turns them off and on", async () => {
  const same = testEnv()
  let doc = createCard(emptyBoard(), { title: "Ticket" }, same).board
  const ticket = doc.cards[0].id
  doc = createCard(doc, { title: "First part", parentId: ticket }, same).board
  const first = doc.cards.at(-1).id
  doc = createCard(doc, { title: "Nested part", parentId: first }, same).board
  doc = createCard(doc, { title: "Done part", parentId: ticket, columnId: "done" }, same).board
  const h = harness(undefined, { serverDoc: { doc: encodeBoard(doc), version: 1 } })
  await flush()
  const rows = () => [...h.mount.querySelectorAll("[data-kb-subtask]")].map((node) => node.textContent)
  const all = ["First partTodo", "Nested partTodo"]
  const cards = () => h.mount.querySelectorAll("[data-kb-card]").length
  assert.deepEqual(rows(), [])
  assert.equal(cards(), 1)
  const bar = h.mount.querySelector('[role="progressbar"]')
  assert.deepEqual([bar.getAttribute("aria-valuenow"), bar.getAttribute("aria-valuemax")], ["1", "3"])
  const fold = async (label) => { [...h.mount.querySelectorAll(".kb-sub-fold")].find((node) => node.textContent.includes(label)).click(); await flush() }
  assert.equal(h.mount.querySelector(".kb-sub-fold").getAttribute("aria-expanded"), "false")
  await fold("Subtasks")
  assert.deepEqual(rows(), all)
  await fold("1 done")
  assert.deepEqual(rows(), [...all, "Done partDone"])
  await fold("1 done")
  await fold("Subtasks")
  assert.deepEqual(rows(), [])
  await fold("Subtasks")
  assert.deepEqual(rows(), all)
  const toggle = async () => {
    [...h.mount.querySelectorAll("[data-menu-item]")].find((node) => /Show subtasks$/.test(node.dataset.menuItem)).click()
    await flush()
  }
  await toggle()
  assert.deepEqual(rows(), [])
  assert.ok(h.mount.querySelector('[aria-label="1 of 3 subtasks done"]'))
  assert.equal(JSON.parse(h.ctx.stores.prefs.value.json).subtasks, false)
  await toggle()
  assert.deepEqual(rows(), all)
  h.mount.querySelector('[aria-label="Compact cards"]').click()
  await flush()
  assert.deepEqual(rows(), all)
  const group = h.mount.querySelector('select[aria-label="Group tasks by"]')
  group.value = "epic"
  group.dispatchEvent(new window.Event("change"))
  await flush()
  assert.deepEqual(rows(), [])
  assert.equal([...h.mount.querySelectorAll("[data-menu-item]")].some((node) => /Show subtasks$/.test(node.dataset.menuItem)), false)
  assert.equal(cards(), 4)
  group.value = "none"
  group.dispatchEvent(new window.Event("change"))
  await flush()
  const row = h.mount.querySelector('[data-kb-subtask="' + first + '"]')
  assert.equal(row.getAttribute("aria-label"), "First part, Task, Todo")
  assert.equal(row.title, "First part, Task, Todo")
  // Pressing and dragging a row does not drag the parent card.
  // The board takes a dragged card out of its column, so the card count tells; the parent itself is the control.
  const drag = async (node) => {
    node.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 5, clientY: 5, pointerId: 1 }))
    window.dispatchEvent(new window.PointerEvent("pointermove", { clientX: 90, clientY: 90, pointerId: 1 }))
    await flush()
    const left = cards()
    window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape" }))
    window.dispatchEvent(new window.PointerEvent("pointercancel", { pointerId: 1 }))
    await flush()
    return left
  }
  assert.equal(await drag(row), 1)
  assert.equal(await drag(h.mount.querySelector("[data-kb-card]")), 0)
  assert.equal(cards(), 1)
  // In bulk edit a row opens the subtask without selecting its parent.
  h.mount.querySelector('[aria-label="Bulk edit"]').click()
  await flush()
  assert.match(h.mount.textContent, /0 selected/)
  h.mount.querySelector('[data-kb-subtask="' + first + '"]').click()
  await flush()
  assert.equal(h.mount.querySelector('input[aria-label="Title"]').value, "First part")
  h.mount.querySelector('[aria-label="Back"]').click()
  await flush()
  h.mount.querySelector("[data-kb-card]").dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
  await flush()
  // The opened card folds finished subtasks too, and can move one.
  assert.deepEqual(rows(), ["First part", "Nested part"])
  await fold("1 done")
  assert.deepEqual(rows(), ["First part", "Nested part", "Done part"])
  await fold("1 done")
  // Unsaved edits ask before another card opens.
  const title = h.mount.querySelector('input[aria-label="Title"]')
  title.value = "Ticket edited"
  title.dispatchEvent(new window.Event("input"))
  await flush()
  let asked = 0
  h.ctx.dialogs.confirm = async () => { asked++; return false }
  h.mount.querySelector('[data-kb-subtask="' + first + '"]').click()
  await flush()
  assert.equal(asked, 1)
  assert.equal(h.mount.querySelector('input[aria-label="Title"]').value, "Ticket edited")
  const move = h.mount.querySelector('select[aria-label="Status of First part"]')
  move.value = "review"
  move.dispatchEvent(new window.Event("change"))
  await flush()
  assert.equal(h.boardDoc().cards.find((card) => card.id === first).columnId, "review")
  assert.equal(h.mount.querySelector("[data-kb-card]"), null)
})

test("the board stacks full-width columns at 320-500px, keeps swimlanes reachable, and returns to a horizontal grid at 790px", async () => {
  const fixture = emptyBoard()
  const longColumn = "Todo with an exceptionally long status label that must wrap"
  fixture.columns[0] = { ...fixture.columns[0], name: longColumn }
  const h = harness(undefined, { serverDoc: { doc: encodeBoard(fixture), version: 1 } })
  await flush()
  const longCard = "A long card title that must wrap instead of pushing the column past the right edge"
  await h.server.board.mutate({ projectID: "a", actor: "me" }, { kind: "create", input: { title: longCard, columnId: "todo", assignee: "ana" } }, 1)
  await h.server.board.mutate({ projectID: "a", actor: "me" }, { kind: "create", input: { title: "Review card", columnId: "review", assignee: "ben" } }, 2)
  await h.server.board.mutate({ projectID: "a", actor: "me" }, { kind: "create", input: { title: "Done card", columnId: "done" } }, 3)
  await flush()

  const assertStacked = () => {
    const board = h.mount.querySelector("[data-kb-board-layout]")
    const list = h.mount.querySelector("[data-kb-board-list]")
    assert.ok(board && list)
    assert.equal(board.dataset.kbBoardLayout, "stacked")
    assert.equal(list.style.getPropertyValue("width"), "100%")
    assert.equal(list.style.getPropertyValue("min-width"), "0")
    const grids = [...h.mount.querySelectorAll("[data-kb-board-grid]")]
    assert.ok(grids.length >= 1)
    for (const grid of grids) {
      assert.equal(grid.style.getPropertyValue("grid-template-columns"), "minmax(0, 1fr)")
    }
    assert.deepEqual(
      [...new Set([...h.mount.querySelectorAll("[data-kb-column]")].map((node) => node.dataset.kbColumn))],
      ["todo", "in_progress", "review", "done"],
    )
  }

  h.resize(320)
  await flush()
  assertStacked()
  const todo = h.mount.querySelector('[data-kb-column="todo"]')
  const todoName = byText(todo, "span", longColumn)
  assert.ok(todoName, "long column label stays visible")
  assert.equal(todoName.style.getPropertyValue("white-space"), "")
  assert.equal(todoName.style.getPropertyValue("overflow"), "")
  assert.equal(todoName.style.getPropertyValue("overflow-wrap"), "anywhere")
  const card = [...h.mount.querySelectorAll("[data-kb-card]")].find((node) => node.textContent.includes(longCard))
  assert.ok(card, "long card is rendered")
  const cardTitle = [...card.querySelectorAll("div")].find((node) => node.textContent.trim() === longCard)
  assert.ok(cardTitle)
  assert.equal(cardTitle.style.getPropertyValue("overflow-wrap"), "anywhere")
  assert.ok(h.mount.querySelector(`[aria-label="Add card to ${longColumn}"]`), "column action stays reachable")
  assert.ok(h.mount.querySelector(`[data-menu="Actions for ${longCard}"]`), "card action stays reachable")
  assert.ok(h.mount.querySelector('[data-kb-column="review"]'))
  assert.ok(h.mount.querySelector('[data-kb-column="done"]'))

  // Keyboard status moves keep working when the columns are visually stacked.
  const focusCard = [...h.mount.querySelectorAll("[data-kb-card]")].find((node) => node.textContent.includes(longCard))
  focusCard.focus()
  focusCard.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowRight", altKey: true, bubbles: true }))
  await flush()
  assert.equal(h.boardDoc().cards.find((item) => item.title === longCard).columnId, "in_progress")

  const swimlane = h.mount.querySelector('select[aria-label="Group tasks by"]')
  swimlane.value = "assignee"
  swimlane.dispatchEvent(new window.Event("change"))
  await flush()
  assert.ok([...h.mount.querySelectorAll("[data-kb-board-lane]")].length >= 3, "assignee swimlanes render")
  for (const lane of h.mount.querySelectorAll("[data-kb-board-lane]")) {
    assert.match(lane.textContent, /In Progress/)
    assert.match(lane.textContent, /Review/)
    assert.match(lane.textContent, /Done/)
  }
  for (const grid of h.mount.querySelectorAll("[data-kb-board-grid]")) {
    assert.equal(grid.style.getPropertyValue("grid-template-columns"), "minmax(0, 1fr)")
  }

  h.resize(500)
  await flush()
  assertStacked()

  h.resize(790)
  await flush()
  const board = h.mount.querySelector("[data-kb-board-layout]")
  const list = h.mount.querySelector("[data-kb-board-list]")
  assert.equal(board.dataset.kbBoardLayout, "wide")
  assert.equal(list.style.getPropertyValue("width"), "100%")
  assert.equal(list.style.getPropertyValue("min-width"), "1008px")
  for (const grid of h.mount.querySelectorAll("[data-kb-board-grid]")) {
    assert.equal(grid.style.getPropertyValue("grid-template-columns"), "repeat(4, minmax(240px, 1fr))")
  }
  for (const column of h.mount.querySelectorAll("[data-kb-column]")) {
    assert.equal(column.style.getPropertyValue("min-width"), "0")
  }

  // A very wide pane uses all four tracks without letting the long card inflate the list.
  h.resize(1200)
  await flush()
  assert.equal(board.dataset.kbBoardLayout, "wide")
  assert.equal(list.style.getPropertyValue("width"), "100%")
  assert.equal(list.style.getPropertyValue("min-width"), "1008px")
  for (const grid of h.mount.querySelectorAll("[data-kb-board-grid]")) {
    assert.equal(grid.style.getPropertyValue("grid-template-columns"), "repeat(4, minmax(240px, 1fr))")
  }
})
