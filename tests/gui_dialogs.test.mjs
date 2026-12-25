// OpenCode 2.6 migration, plan item K5: the notifications screen, quick find, the New card dialog, the header's Inbox,
// Find and New card buttons, Copy card ID and Copy goal, and the find, open and create command requests, in the
// Psychoscript GUI (gui/).
// Loads gui/ through the vendored host stub at the ES2019 library level with a fake server that applies real board
// changes, and fakes for Dialog, Menu, System (clipboard) and Sessions (the routed chat). Synthetic boards only.
// Run: node --test tests/gui_dialogs.test.mjs   (bun test runs it too)
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)
const { createHost, findAll, findByKey, fire, textOf } = require("./psychoscript-host.cjs")
const gui = join(dirname(fileURLToPath(import.meta.url)), "..", "gui")
const core = require(join(gui, "lib", "core.js"))

/** Picks one entry of the header's More menu (Find card, Hooks, Board settings). */
const more = { id: null }
async function pickMore(tree, id) {
  more.id = id
  fire(findByKey(tree, "more"))
  await new Promise((resolve) => setImmediate(resolve))
}

function checkFrame(tree, title, scroll) {
  const headers = findAll(tree, node => node.type === "dialogHeader")
  assert.equal(headers.length, 1)
  assert.equal(headers[0].props.title, title)
  const body = findByKey(tree, "body")
  assert.equal(findByKey(body, "header"), undefined, "close control stays outside scrolling content")
  assert.equal(body.props.px, 16)
  assert.equal(body.props.pb, 16)
  assert.equal(body.props.scrollY, scroll)
}
// find-dialog.js needs @opencode/ui, which only the stub provides, so its debounce is read from the source.
const DEBOUNCE_SECONDS = Number(/const DEBOUNCE_SECONDS = ([\d.]+)/.exec(readFileSync(join(gui, "lib", "find-dialog.js"), "utf8"))[1])

const settle = async (rounds = 12) => { for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve)) }
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let ids = 0
const env = () => ({ now: () => "2026-12-10T10:00:00.000Z", id: () => `k5-${++ids}`, actor: "tester" })

/** Two cards; assigning "Write the spec" to Ana and "Ship it" to Bo leaves two unread notifications. */
function fixture() {
  const e = env()
  let board = core.emptyBoard()
  const add = (input) => {
    const result = core.createCard(board, input, e)
    board = core.notifyForChange(result.board, undefined, result.card, e)
    return result.card
  }
  const spec = add({ title: "Write the spec", columnId: "todo", assignee: "Ana", description: "Covers the timeline view in depth." })
  const ship = add({ title: "Ship it", columnId: "in_progress", assignee: "Bo" })
  return { board, spec, ship }
}

/** hold: when set, each mutate waits for hold.release() (a save still in flight). */
function fakeServer(board, hold) {
  let doc = core.encodeBoard(board)
  let version = 1
  const calls = []
  const e = core.defaultEnv("tester")
  const apply = (current, change) => {
    switch (change.kind) {
      case "markRead": return core.markRead(current, change.id, e)
      case "markAllRead": return core.markAllRead(current, e)
      case "create": return core.createCard(current, change.input, e).board
      case "move": return core.moveCard(current, change.id, change.columnId, change.index, e)
      default: throw new Error(`fake server: no ${change.kind}`)
    }
  }
  const answer = (output) => ({ ok: true, status: 200, json: { output }, text: "" })
  return {
    calls,
    async RpcAsync(rpcId, method, input) {
      calls.push({ method, input })
      if (method === "read") return answer({ projectID: "proj-1", doc, version })
      if (method === "mutate") {
        if (hold) await new Promise((resolve) => { hold.release = resolve })
        doc = core.encodeBoard(apply(core.decodeBoard(doc).board, input.op.change))
        version++
        return answer({ doc, version })
      }
      return { ok: false, status: 400, json: { message: "no" }, text: "" }
    },
    OnEvent() { return { Connect() { return { Connected: true, Disconnect() {} } } } },
    IsLocal: () => true,
  }
}

const PROPS = Object.freeze({ sessionId: "ses_k5", directory: "/work/app", active: true, placement: "side", width: 900, height: 800 })

async function open(options = {}) {
  const fx = options.fx || fixture()
  const server = fakeServer(fx.board, options.hold)
  const dialogs = { opened: [], closed: 0, selects: [], pick: null }
  const copied = []
  const routed = { id: options.routed === undefined ? "ses_k5" : options.routed }
  const host = createHost({
    root: gui,
    library: "es2019",
    options: { user: "tester" },
    services: {
      Server: server,
      Dialog: {
        Open: (id, data) => { dialogs.opened.push({ id, data }) },
        Close: () => { dialogs.closed++ },
        ConfirmAsync: async () => true,
        SelectAsync: async (spec) => { dialogs.selects.push(spec); return dialogs.pick },
      },
      Menu: { OpenAsync: async (spec) => spec.label === "More" ? more.id : (options.menuPick ? options.menuPick(spec) : null) },
      System: options.noClipboard ? {} : {
        CopyText: (text) => { if (options.clipboardThrows) throw new Error("denied"); copied.push(text) },
      },
      Sessions: Object.assign({ Routed: () => routed }, options.openChats ? {
        // The open chats (2.6 Sessions.Open) and their change signal, for releasing boards of closed chats.
        Open: () => options.openChats.map((id) => ({ id, serverId: "local", directory: "/work/app" })),
        Changed: { Connect(callback) { (options.sessionsChanged = options.sessionsChanged || []).push(callback); return {} } },
      } : {}),
      Composer: { Text: () => options.composer || "" },
    },
  })
  await host.startWindow()
  const panel = host.find("AddPanel", "main")
  const render = (over) => host.render(panel, Object.assign({}, PROPS, over || {}))
  render()
  await settle()
  return { fx, host, server, dialogs, copied, render, mutations: () => server.calls.filter((c) => c.method === "mutate") }
}

async function withPanel(options, run) {
  const p = await open(options)
  try { await run(p) } finally { p.host.dispose() }
}

test("the header shows Inbox as an icon with the unread count at every width", () => withPanel({}, async (p) => {
  let tree = p.render()
  assert.equal(findByKey(tree, "inbox").type, "iconButton")
  assert.equal(findByKey(tree, "inbox").props.label, "Inbox, 2 unread")
  assert.equal(textOf(findByKey(tree, "inbox-count")), "2")
  tree = p.render({ width: 400 })
  assert.equal(findByKey(tree, "inbox").type, "iconButton")
  assert.equal(findByKey(tree, "inbox").props.label, "Inbox, 2 unread")
  assert.equal(textOf(findByKey(tree, "inbox-count")), "2")
}))

test("the inbox lists notifications unread first, marks one read on press and opens its card, and marks all read", () => withPanel({}, async (p) => {
  fire(findByKey(p.render(), "inbox"))
  let tree = p.render()
  assert.equal(textOf(findByKey(tree, "title")), "Notifications")
  assert.equal(textOf(findByKey(tree, "meta")), "2 unread")
  const rows = findAll(tree, (n) => /^notification:/.test(n.key || ""))
  assert.equal(rows.length, 2)
  assert.match(textOf(rows[0]), /was assigned “/)
  assert.equal(findByKey(rows[0], "dot").props.label, "Unread")
  // Pressing a row marks it read (quietly) and opens its card.
  const shipRow = rows.find((row) => textOf(row).includes("Ship it"))
  fire(findByKey(shipRow, "open"))
  await settle()
  assert.deepEqual(p.mutations().map((c) => c.input.op.change.kind), ["markRead"])
  assert.equal(p.host.toasts.length, 0, "a quiet mark-read shows no toast")
  assert.equal(textOf(findByKey(p.render(), "detail-title")), "Ship it")
  fire(findByKey(p.render(), "back"))
  fire(findByKey(p.render(), "inbox"))
  tree = p.render()
  assert.equal(textOf(findByKey(tree, "meta")), "1 unread")
  assert.equal(findByKey(tree, "mark-all").props.disabled, false)
  await fire(findByKey(tree, "mark-all"))
  await settle()
  assert.equal(p.mutations().at(-1).input.op.change.kind, "markAllRead")
  assert.equal(p.host.toasts.at(-1).title, "All marked read")
  tree = p.render()
  assert.equal(textOf(findByKey(tree, "meta")), "0 unread")
  assert.equal(findByKey(tree, "mark-all").props.disabled, true)
  assert.equal(findAll(tree, (n) => n.key === "mark-read").length, 0)
}))

test("quick find opens for this board, searches after the debounce, moves with the arrows and opens the chosen card", () => withPanel({}, async (p) => {
  await pickMore(p.render(), "find")
  assert.deepEqual(p.dialogs.opened, [{ id: "find", data: { key: "ses_k5\n/work/app" } }])
  const dialog = p.host.find("AddDialog", "find")
  assert.equal(dialog.spec.title, "Find card")
  assert.equal(dialog.spec.size, "large")
  const draw = () => p.host.render(dialog, { data: { key: "ses_k5\n/work/app" } })
  let tree = draw()
  checkFrame(tree, "Find card", false)
  assert.equal(textOf(findByKey(tree, "prompt")), "Type to search titles and descriptions.")
  const editor = findByKey(tree, "find-field").props.editor
  editor.SetText("zzz")
  await wait(DEBOUNCE_SECONDS * 1000 + 80)
  assert.equal(textOf(findByKey(draw(), "none")), "No tasks found.")
  editor.SetText("i")
  await wait(DEBOUNCE_SECONDS * 1000 + 80)
  tree = draw()
  const options = findAll(tree, (n) => n.type === "option")
  assert.deepEqual(options.map((n) => n.props.label), ["Ship it", "Write the spec"])
  assert.equal(options[0].props.selected, true)
  editor.KeyPressed.Fire("ArrowDown")
  assert.equal(findAll(draw(), (n) => n.type === "option")[1].props.selected, true)
  editor.KeyPressed.Fire("ArrowDown")
  assert.equal(findAll(draw(), (n) => n.type === "option")[0].props.selected, true, "the arrows wrap")
  editor.SetText("timeline")
  await wait(DEBOUNCE_SECONDS * 1000 + 80)
  tree = draw()
  // The excerpt is rich text (a bold match); its words are in the segments.
  const excerpt = findByKey(tree, "excerpt").children[0].props.items.map((segment) => segment.text).join("")
  assert.match(excerpt, /timeline view/, "a description match shows its excerpt")
  assert.ok(findByKey(tree, "excerpt").children[0].props.items.some((segment) => segment.bold && /timeline/i.test(segment.text)), "the match is bold")
  fire(findByKey(tree, "find-field"), "onSubmit")
  assert.equal(p.dialogs.closed, 1)
  assert.equal(textOf(findByKey(p.render(), "detail-title")), "Write the spec")
  assert.equal(findByKey(draw(), "find-field").props.editor.Text(), "", "the next search starts empty")
}))

test("Copy card ID and Copy goal put the card's text on the clipboard and say so", () => withPanel({ menuPick: () => "copy-id" }, async (p) => {
  const { spec } = p.fx
  await fire(findByKey(p.render(), `menu:${spec.id}`))
  await settle()
  assert.deepEqual(p.copied, [spec.id])
  assert.equal(p.host.toasts.at(-1).title, "Card ID copied")
}))

test("Copy goal copies the card-only goal text", () => withPanel({ menuPick: () => "copy-goal" }, async (p) => {
  const { spec } = p.fx
  await fire(findByKey(p.render(), `menu:${spec.id}`))
  await settle()
  assert.equal(p.copied.length, 1)
  assert.equal(p.copied[0], core.cardGoal(spec))
  assert.equal(p.host.toasts.at(-1).title, "Goal copied")
}))

test("copying without a clipboard, or when it refuses, reports the reason", async () => {
  for (const [options, description] of [[{ noClipboard: true }, "The clipboard is not available here."], [{ clipboardThrows: true }, "The clipboard refused the text."]]) {
    await withPanel({ ...options, menuPick: () => "copy-id" }, async (p) => {
      await fire(findByKey(p.render(), `menu:${p.fx.spec.id}`))
      await settle()
      assert.deepEqual(p.host.toasts.at(-1), { variant: "error", title: "Could not copy", description })
    })
  }
})

test("a find request from this chat opens quick find; an open request opens the card or says it is not on the board", () => withPanel({}, async (p) => {
  const store = p.host.service("Store")
  const request = store.Memory("request", null)
  p.host.find("AddCommand", "find").spec.run()
  const asked = request.Get()
  assert.deepEqual({ kind: asked.kind, value: asked.value, sessionId: asked.sessionId }, { kind: "find", value: "", sessionId: "ses_k5" })
  assert.match(asked.nonce, /\S/, "each request carries a nonce")
  p.render()
  await settle()
  assert.equal(request.Get(), null, "the request is consumed once")
  assert.deepEqual(p.dialogs.opened.map((d) => d.id), ["find"])
  p.host.find("AddCommand", "open-card").spec.run(p.fx.spec.id.slice(0, 6))
  p.render()
  await settle()
  assert.equal(textOf(findByKey(p.render(), "detail-title")), "Write the spec")
  fire(findByKey(p.render(), "back"))
  p.host.find("AddCommand", "open-card").spec.run("no such card")
  p.render()
  await settle()
  assert.deepEqual(p.host.toasts.at(-1), { variant: "error", title: "That card is not in this project's board", description: "no such card" })
}))

test("an open request with no value offers a card picker; another chat's request is left for that chat", () => withPanel({}, async (p) => {
  const request = p.host.service("Store").Memory("request", null)
  p.dialogs.pick = p.fx.ship.id
  p.host.find("AddCommand", "open-card").spec.run("")
  p.render()
  await settle()
  const picker = p.dialogs.selects.at(-1)
  assert.equal(picker.title, "Open card")
  assert.deepEqual(picker.options.map((o) => o.label), ["Write the spec", "Ship it"])
  assert.equal(textOf(findByKey(p.render(), "detail-title")), "Ship it")
  fire(findByKey(p.render(), "back"))
  request.Set({ kind: "find", value: "", sessionId: "ses_other", nonce: "n-other" })
  p.render()
  await settle()
  assert.deepEqual(request.Get(), { kind: "find", value: "", sessionId: "ses_other", nonce: "n-other" }, "another chat's request stays")
  assert.equal(p.dialogs.opened.length, 0)
}))

// ── New card (K5 part 2) ──

const KEY = "ses_k5\n/work/app"

function createDialog(p) {
  const dialog = p.host.find("AddDialog", "create")
  return { dialog, draw: () => p.host.render(dialog, { data: { key: KEY } }) }
}

test("New card opens a fresh dialog for this board and saves every field through mutate", () => withPanel({}, async (p) => {
  fire(findByKey(p.render(), "new-card"))
  assert.deepEqual(p.dialogs.opened, [{ id: "create", data: { key: KEY } }])
  const { dialog, draw } = createDialog(p)
  assert.equal(dialog.spec.title, "New card")
  assert.equal(dialog.spec.size, "large")
  let tree = draw()
  checkFrame(tree, "New card", true)
  assert.equal(findByKey(tree, "header").props.description, "Adds a card to this project's board.")
  assert.deepEqual(findByKey(tree, "status-select").props.options.map((o) => o.label), p.fx.board.columns.map((c) => c.name))
  assert.equal(findByKey(tree, "status-select").props.value, p.fx.board.columns[0].id)
  assert.equal(findByKey(tree, "priority-select").props.value, "none")
  assert.equal(findByKey(tree, "type-select").props.value, "task")
  assert.equal(findByKey(tree, "description-field").props.multiline, true)
  assert.equal(findByKey(tree, "title-field").props.editor.Text(), "")

  findByKey(tree, "title-field").props.editor.SetText("Add the login page")
  findByKey(tree, "assignee-field").props.editor.SetText("Cy")
  findByKey(tree, "due-field").props.editor.SetText("2026-12-31")
  findByKey(tree, "estimate-field").props.editor.SetText("90")
  findByKey(tree, "description-field").props.editor.SetText("Email and password.")
  fire(findByKey(tree, "status-select"), "onChange", { value: "in_progress" })
  fire(findByKey(draw(), "priority-select"), "onChange", { value: "high" })
  fire(findByKey(draw(), "type-select"), "onChange", { value: "story" })
  tree = draw()
  assert.equal(findByKey(tree, "status-select").props.value, "in_progress")
  assert.equal(findByKey(tree, "priority-select").props.value, "high")
  fire(findByKey(tree, "create-card"))
  await settle()
  const change = p.mutations().at(-1).input.op.change
  assert.equal(change.kind, "create")
  assert.deepEqual(change.input, {
    title: "Add the login page", columnId: "in_progress", assignee: "Cy", priority: "high", issueType: "story",
    dueDate: "2026-12-31", estimateMinutes: 90, description: "Email and password.", parentId: null,
  })
  assert.equal(p.dialogs.closed, 1, "a saved card closes the dialog")
  assert.equal(p.host.toasts.at(-1).title, "Card created")
  assert.ok(findByKey(p.render(), "kanban"), "the panel draws again")

  // The next dialog starts empty.
  fire(findByKey(p.render(), "new-card"))
  tree = draw()
  assert.equal(findByKey(tree, "title-field").props.editor.Text(), "")
  assert.equal(findByKey(tree, "due-field").props.editor.Text(), "")
  assert.equal(findByKey(tree, "priority-select").props.value, "none")
}))

test("the dialog refuses a missing title, a bad estimate and a bad due date without saving", () => withPanel({}, async (p) => {
  fire(findByKey(p.render(), "new-card"))
  const { draw } = createDialog(p)
  fire(findByKey(draw(), "create-card"))
  await settle()
  let tree = draw()
  assert.equal(textOf(findByKey(tree, "error")), "A card needs a title.")
  assert.equal(findByKey(tree, "error").props.role, "alert")
  assert.equal(findByKey(tree, "title-field").props.invalid, true)
  findByKey(tree, "title-field").props.editor.SetText("Valid title")
  tree = draw()
  assert.equal(findByKey(tree, "error"), undefined, "typing a title clears the error")
  for (const [field, value, message] of [
    ["estimate-field", "-5", "The estimate is a number of minutes."],
    ["estimate-field", "soon", "The estimate is a number of minutes."],
    ["due-field", "31/12/2026", "The due date is a date like 2026-12-31."],
    ["due-field", "2026-02-30", "The due date is a date like 2026-12-31."],
  ]) {
    findByKey(draw(), "estimate-field").props.editor.SetText("")
    findByKey(draw(), "due-field").props.editor.SetText("")
    findByKey(draw(), field).props.editor.SetText(value)
    fire(findByKey(draw(), "create-card"))
    await settle()
    assert.equal(textOf(findByKey(draw(), "error")), message, `${field}=${value}`)
    assert.equal(findByKey(draw(), "title-field").props.invalid, false, "the title is not marked when it is filled")
  }
  assert.equal(p.mutations().length, 0)
  assert.equal(p.dialogs.closed, 0)
}))

test("a long title shows the started-goal note; pressing Create twice saves one card", () => withPanel({}, async (p) => {
  fire(findByKey(p.render(), "new-card"))
  const { draw } = createDialog(p)
  const long = "Long title ".repeat(1200)
  findByKey(draw(), "title-field").props.editor.SetText(long)
  const preview = core.cardGoalPreview({ id: "new-card", title: long }, "")
  assert.ok(preview.clipped || preview.raw > preview.limit, "the fixture title is over the goal limit")
  assert.match(textOf(findByKey(draw(), "goal-note")), /^A started goal would shorten this title: [\d,]+ characters against a [\d,]+ limit\./)
  findByKey(draw(), "title-field").props.editor.SetText("Short")
  assert.equal(findByKey(draw(), "goal-note"), undefined)
  const tree = draw()
  fire(findByKey(tree, "create-card"))
  fire(findByKey(tree, "create-card"))
  const busy = findByKey(draw(), "create-card")
  assert.equal(busy.props.disabled, true)
  assert.equal(busy.props.text, "Creating…")
  await settle()
  assert.equal(p.mutations().length, 1, "one card")
  assert.equal(findByKey(draw(), "create-card").props.text, "Create card")
}))

test("a /card request from this chat opens the dialog with its title; a board that is not open says so", () => withPanel({}, async (p) => {
  const request = p.host.service("Store").Memory("request", null)
  p.host.find("AddCommand", "card").spec.run("  Fix the footer  ")
  const asked = request.Get()
  assert.deepEqual({ kind: asked.kind, value: asked.value, sessionId: asked.sessionId }, { kind: "create", value: "Fix the footer", sessionId: "ses_k5" })
  p.render()
  await settle()
  assert.equal(request.Get(), null)
  assert.deepEqual(p.dialogs.opened.map((d) => d.id), ["create"])
  const { dialog, draw } = createDialog(p)
  assert.equal(findByKey(draw(), "title-field").props.editor.Text(), "Fix the footer")
  const missing = p.host.render(dialog, { data: { key: "ses_gone\n/elsewhere" } })
  assert.equal(textOf(missing), "The board is not open.")
}))

// ── K5 part 1 review fixes ──

test("inbox rows are focusable buttons in a focus-group list, unread first, and Mark read marks only that row", () => withPanel({}, async (p) => {
  // Read one notification first so the order shows unread before read.
  const [first] = core.sortedNotifications(p.fx.board)
  fire(findByKey(p.render(), "inbox"))
  let tree = p.render()
  const list = findByKey(tree, "notifications")
  assert.equal(list.type, "frame")
  assert.equal(list.props.role, "list")
  assert.equal(list.props.focusGroup, true, "one Tab stop; Space and Return press the focused row")
  const rows = findAll(tree, (n) => /^notification:/.test(n.key || ""))
  for (const row of rows) {
    const open = findByKey(row, "open")
    assert.equal(open.props.role, "button")
    assert.equal(open.props.focusable, true)
    assert.equal(typeof open.props.onPress, "function")
  }
  await fire(findByKey(rows.find((row) => row.key === `notification:${first.id}`), "mark-read"))
  await settle()
  assert.deepEqual(p.mutations().map((c) => c.input.op.change), [{ kind: "markRead", id: first.id }])
  tree = p.render()
  const after = findAll(tree, (n) => /^notification:/.test(n.key || ""))
  assert.equal(findByKey(after[0], "mark-read").type, "button", "the unread row comes first")
  assert.equal(findByKey(after[1], "mark-read"), undefined, "the read row comes last, with no Mark read")
}))

test("an empty inbox keeps its empty state inside the list region", () => withPanel({ fx: { board: core.emptyBoard() } }, async (p) => {
  fire(findByKey(p.render(), "inbox"))
  const list = findByKey(p.render(), "notifications")
  assert.equal(list.props.role, "list")
  const empty = findByKey(list, "inbox-empty")
  assert.ok(empty, "the empty state is a child of the list")
  assert.match(textOf(empty), /No notifications/)
  assert.match(textOf(empty), /Assignments and @mentions on cards appear here\./)
}))
test("quick find: hover moves the selection, ArrowUp wraps, and dismissing resets", () => withPanel({}, async (p) => {
  await pickMore(p.render(), "find")
  const dialog = p.host.find("AddDialog", "find")
  const draw = () => p.host.render(dialog, { data: { key: "ses_k5\n/work/app" } })
  const editor = findByKey(draw(), "find-field").props.editor
  editor.SetText("i")
  await wait(DEBOUNCE_SECONDS * 1000 + 80)
  let options = findAll(draw(), (n) => n.type === "option")
  assert.equal(options.length, 2)
  editor.KeyPressed.Fire("ArrowUp")
  options = findAll(draw(), (n) => n.type === "option")
  assert.equal(options[1].props.selected, true, "ArrowUp from the first result wraps to the last")
  fire(options[0], "onHover", { entered: true })
  assert.equal(findAll(draw(), (n) => n.type === "option")[0].props.selected, true, "hover selects")
  dialog.spec.onDismiss()
  assert.equal(findByKey(draw(), "find-field").props.editor.Text(), "", "dismissing empties the search")
  assert.equal(textOf(findByKey(draw(), "prompt")), "Type to search titles and descriptions.")
}))

test("with no routed chat a command says so and leaves no request for any panel", () => withPanel({ routed: "" }, async (p) => {
  const request = p.host.service("Store").Memory("request", null)
  p.host.find("AddCommand", "find").spec.run()
  assert.equal(request.Get(), null)
  assert.deepEqual(p.host.toasts.at(-1), { variant: "error", title: "Open a chat first", description: "The board belongs to the project of the chat you run this from." })
  p.render()
  await settle()
  assert.equal(p.dialogs.opened.length, 0)
}))

test("a request replaced by another chat's identical request before it runs is left for that chat", () => withPanel({}, async (p) => {
  const request = p.host.service("Store").Memory("request", null)
  p.host.find("AddCommand", "find").spec.run()
  p.render() // schedules the deferred consume for ses_k5
  // Before it runs, another chat in another window asks the same thing.
  request.Set({ kind: "find", value: "", sessionId: "ses_other", nonce: "n-2" })
  await settle()
  assert.deepEqual(request.Get(), { kind: "find", value: "", sessionId: "ses_other", nonce: "n-2" })
  assert.equal(p.dialogs.opened.length, 0, "this chat's panel did not run the other chat's request")
}))

test("two chats' boards: each consumes only its own request", () => withPanel({}, async (p) => {
  const request = p.host.service("Store").Memory("request", null)
  const other = { sessionId: "ses_two", directory: "/work/two" }
  p.render(other)
  await settle()
  p.render(other)
  request.Set({ kind: "find", value: "", sessionId: "ses_k5", nonce: "n-own" })
  p.render(other)
  await settle()
  assert.equal(request.Get().nonce, "n-own", "the other chat's panel leaves it")
  p.render()
  await settle()
  assert.equal(request.Get(), null)
  assert.deepEqual(p.dialogs.opened.map((d) => d.data.key), ["ses_k5\n/work/app"])
}))

// The live panel ran out of its 64 MB script memory once two chats of one project had shown a 7 MB board: each chat
// held its own copy (owner, 2026-12-19). Chats of one project now share one board session.
test("two chats of one project share one board: one read, one copy, and edits name the chat that shows it", () => withPanel({}, async (p) => {
  const reads = () => p.server.calls.filter((c) => c.method === "read").length
  assert.equal(reads(), 1)
  const sibling = { sessionId: "ses_sibling", directory: "/work/app" }
  p.render(sibling)
  await settle()
  const tree = p.render(sibling)
  assert.equal(reads(), 1, "the second chat reads no second copy of the board")
  assert.ok(findByKey(tree, "board-view"), "the second chat shows the board at once")
  const card = p.fx.board.cards.find((c) => c.columnId === "todo")
  await fire(findByKey(tree, `card:${card.id}`), "onKey", { keyName: "alt+ArrowRight" })
  await settle()
  const moved = p.mutations().at(-1)
  assert.ok(moved, "the move was saved")
  assert.equal(moved.input.sessionID, "ses_sibling", "the shared board calls through the chat that shows it")
  // Back in the first chat, the moved card shows there too, and calls name that chat again.
  const first = p.render()
  assert.ok(findByKey(first, `card:${card.id}`))
  assert.equal(reads(), 1)
  // A chat of another project still gets its own board.
  p.render({ sessionId: "ses_other_project", directory: "/work/two" })
  await settle()
  assert.equal(reads(), 2)
}))

// Review 2026-12-19: a board was only let go when eight later boards pushed it out, so a closed chat kept its decoded
// board in the window's 64 MB and its catch-up read running. Now a board goes when every chat that showed it is closed.
test("a board stays while any chat that showed it is open, and is let go when they have all closed", () => {
  const options = { openChats: ["ses_k5", "ses_sibling"] }
  return withPanel(options, async (p) => {
    const reads = () => p.server.calls.filter((c) => c.method === "read").length
    const sibling = { sessionId: "ses_sibling", directory: "/work/app" }
    p.render(sibling)
    await settle()
    p.render(sibling)
    assert.equal(reads(), 1)
    const changed = () => options.sessionsChanged.forEach((fn) => fn({ id: "ses_sibling" }))
    // The sibling chat closes: the first chat still shows the board, so it stays (no new read).
    options.openChats = ["ses_k5"]
    changed()
    await settle()
    assert.ok(findByKey(p.render(), "board-view"))
    assert.equal(reads(), 1, "the board is kept while one of its chats is open")
    // Every chat of the project closes: the board is let go, so drawing it again reads it afresh.
    options.openChats = ["ses_elsewhere"]
    changed()
    await settle()
    options.openChats = ["ses_k5"]
    p.render()
    await settle()
    assert.equal(reads(), 2, "a board no open chat showed was released")
  })
})

// ── K5 part 2 review fixes ──

test("/card with no typed title opens the dialog with the composer's text; typed input wins", () => withPanel({ composer: "  Draft from the composer  " }, async (p) => {
  const request = p.host.service("Store").Memory("request", null)
  p.host.find("AddCommand", "card").spec.run("")
  assert.equal(request.Get().value, "Draft from the composer")
  p.render()
  await settle()
  assert.equal(findByKey(createDialog(p).draw(), "title-field").props.editor.Text(), "Draft from the composer")
  p.host.find("AddCommand", "card").spec.run("Typed title")
  assert.equal(request.Get().value, "Typed title")
}))

test("a save still running for an earlier New card form never closes or unlocks the next one; Cancel waits while saving", () => {
  const hold = {}
  return withPanel({ hold }, async (p) => {
    fire(findByKey(p.render(), "new-card"))
    const { draw } = createDialog(p)
    findByKey(draw(), "title-field").props.editor.SetText("First")
    fire(findByKey(draw(), "create-card"))
    await settle()
    assert.equal(findByKey(draw(), "cancel").props.disabled, true, "Cancel waits while the card is saved")
    // The dialog is dismissed by the host and a fresh one opened before the first save answers.
    fire(findByKey(p.render(), "new-card"))
    assert.equal(findByKey(draw(), "create-card").props.disabled, false, "the fresh form is not busy")
    findByKey(draw(), "title-field").props.editor.SetText("Second")
    hold.release()
    await settle()
    assert.equal(p.dialogs.closed, 0, "the first save does not close the second dialog")
    assert.equal(findByKey(draw(), "create-card").props.disabled, false)
    assert.equal(findByKey(draw(), "title-field").props.editor.Text(), "Second")
    assert.equal(p.mutations().length, 1)
  })
})
