// OpenCode 2.6 migration, plan item K7: the Board entry points in the Psychoscript GUI: the `index` store each loaded
// board writes (open, in progress, done), the header button's open-card count read from it, the location menu's
// Add card… and the sidebar's Board row. Loads gui/ through the vendored host stub at the ES2019 library level with a
// fake server that applies real board moves. Synthetic data only.
// Run: node --test tests/gui_placement.test.mjs   (bun test runs it too)
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)
const { createHost, findByKey, findByType, textOf, fire } = require("./psychoscript-host.cjs")
const gui = join(dirname(fileURLToPath(import.meta.url)), "..", "gui")
const core = require(join(gui, "lib", "core.js"))

const settle = async (rounds = 16) => { for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve)) }

function fixture() {
  const e = { now: () => "2026-12-18T10:00:00.000Z", id: (() => { let i = 0; return () => `pl-${++i}` })(), actor: "tester" }
  let board = core.emptyBoard()
  const add = (input) => { const r = core.createCard(board, input, e); board = r.board; return r.card }
  const a = add({ title: "Plan", columnId: "todo" })
  add({ title: "Build", columnId: "in_progress" })
  add({ title: "Shipped", columnId: "done" })
  return { board, a }
}

function fakeServer(board) {
  let doc = core.encodeBoard(board)
  let version = 1
  const e = core.defaultEnv("tester")
  const answer = (output) => ({ ok: true, status: 200, json: { output }, text: "" })
  return {
    async RpcAsync(rpcId, method, input) {
      if (method === "read") return answer({ projectID: "proj-1", doc, version })
      if (method === "syncStatus") return answer({ projectID: "proj-1", status: { state: "off", lastCheckAt: null, nextRetryAt: null, pending: 0, conflicts: 0 } })
      if (method === "mutate") {
        const change = input.op.change
        doc = core.encodeBoard(core.moveCard(core.decodeBoard(doc).board, change.id, change.columnId, change.index, e))
        version++
        return answer({ doc, version })
      }
      return { ok: false, status: 400, json: { message: "no" }, text: "" }
    },
    OnEvent() { return { Connect() { return { Connected: true, Disconnect() {} } } } },
    IsLocal: () => true,
  }
}

async function withHost(options, run) {
  const fx = fixture()
  const host = createHost({
    root: gui,
    library: "es2019",
    options: { user: "tester" },
    services: {
      Server: fakeServer(fx.board),
      Dialog: { Open() {}, Close() {}, ConfirmAsync: async () => true, SelectAsync: async () => null },
      Menu: { OpenAsync: async () => null },
      Sessions: { Routed: () => ({ id: "ses_pl" }) },
      Composer: { Text: () => options.composer || "" },
    },
  })
  await host.startWindow()
  try { await run({ host, fx }) } finally { host.dispose() }
}

const PROPS = { sessionId: "ses_pl", directory: "/work/app", active: true, placement: "side", width: 900, height: 800 }

test("a loaded board writes its summary to the index, and the header button shows the open-card count", () => withHost({}, async ({ host, fx }) => {
  const header = host.find("AddSlot", "header")
  let button = host.render(header, { sessionId: "ses_pl", directory: "/work/app" })
  assert.equal(button.props.icon, "task")
  assert.equal(button.props.text, "", "no summary yet: icon only")
  assert.equal(button.props.help, "Board")
  assert.equal(button.props.label, "Board")
  const panel = host.find("AddPanel", "main")
  host.render(panel, PROPS)
  await settle()
  host.render(panel, PROPS)
  const index = core.decodeIndex(host.service("Store").Value("index", { json: "{}" }).Get().json)
  const summary = index[core.locationKey({ server: "", directory: "/work/app" })]
  assert.deepEqual({ open: summary.open, inProgress: summary.inProgress, done: summary.done }, { open: 2, inProgress: 1, done: 1 })
  button = host.render(header, { sessionId: "ses_pl", directory: "/work/app" })
  assert.equal(button.props.icon, "task")
  assert.equal(button.props.text, "2")
  assert.equal(button.props.help, "Board (2 open)")
  assert.equal(button.props.label, "Board (2 open)")
  // Moving a card to Done (three steps right: In Progress, Review, Done) updates the count.
  for (let step = 0; step < 3; step++) {
    await fire(findByKey(host.render(panel, PROPS), `card:${fx.a.id}`), "onKey", { keyName: "alt+ArrowRight" })
    await settle()
  }
  host.render(panel, PROPS)
  assert.equal(host.render(header, { sessionId: "ses_pl", directory: "/work/app" }).props.label, "Board (1 open)")
  assert.equal(host.render(header, PROPS).props.text, "1")
  assert.equal(host.render(header, { sessionId: "ses_other", directory: "/work/elsewhere" }).props.text, "", "another project has no summary")
  const store = host.service("Store").Value("index", { json: "{}" })
  summary.open = 16
  store.Set({ json: JSON.stringify(index) })
  button = host.render(header, PROPS)
  assert.equal(button.props.text, "16")
  assert.equal(button.props.help, "Board (16 open)")
  assert.equal(button.props.label, "Board (16 open)")
  summary.open = 0
  store.Set({ json: JSON.stringify(index) })
  button = host.render(header, PROPS)
  assert.equal(button.props.text, "")
  assert.equal(button.props.help, "Board")
  assert.equal(button.props.label, "Board")
}))

test("the location menu's Add card… asks the create dialog for that chat with the composer's text", () => withHost({ composer: "  From the composer  " }, async ({ host }) => {
  const slot = host.find("AddSlot", "location-menu")
  const button = host.render(slot, { sessionId: "ses_menu", directory: "/work/app" })
  assert.equal(button.props.text, "Add card…")
  fire(button)
  const request = host.service("Store").Memory("request", null).Get()
  assert.deepEqual({ kind: request.kind, value: request.value, sessionId: request.sessionId }, { kind: "create", value: "From the composer", sessionId: "ses_menu" })
  // The panel opens for the menu's chat, not only the routed one.
  assert.deepEqual(host.calls.filter((c) => c.path === "Layout.OpenPanel").map((c) => c.args), [["main", { sessionId: "ses_menu" }]])
}))

test("the sidebar's Board row toggles the board panel", () => withHost({}, async ({ host }) => {
  const row = findByKey(host.render(host.find("AddSlot", "sidebar"), {}), "sidebar-board")
  assert.match(row.props.help, /Board/)
  assert.equal(row.props.label, "Board")
  assert.equal(textOf(findByType(row, "text")[0]), "Board")
  assert.equal(findByType(row, "icon")[0].props.name, "task")
  fire(row)
  assert.deepEqual(host.calls.filter((c) => c.path === "Layout.TogglePanel").map((c) => c.args[0]), ["main"])
}))
