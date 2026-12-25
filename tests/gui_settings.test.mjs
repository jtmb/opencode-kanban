// OpenCode 2.6 migration, plan item K5: the Board settings screen in the Psychoscript GUI (gui/lib/settings-view.js):
// columns (add, rename, WIP limit, done, reorder, delete with a target), custom fields (add, rename, options, remove),
// and the board file's export and import (card 31) with the stale-board guard. Loads gui/ through the vendored host
// stub at the ES2019 library level with a fake server that applies real board changes through the compiled core, and
// fakes for Dialog (prompts, selects, confirmations), System and Workspace (files). Synthetic boards only.
// Run: node --test tests/gui_settings.test.mjs   (bun test runs it too)
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)
const { createHost, findAll, findByKey, fire, textOf } = require("./psychoscript-host.cjs")
const gui = join(dirname(fileURLToPath(import.meta.url)), "..", "gui")
const core = require(join(gui, "lib", "core.js"))

const settle = async (rounds = 12) => { for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve)) }

let ids = 0
const env = () => ({ now: () => "2026-12-10T10:00:00.000Z", id: () => `set-${++ids}`, actor: "tester" })

/** Two cards in Todo, none elsewhere. */
/** Picks one entry of the header's More menu (Find card, Hooks, Board settings). */
const more = { id: null }
async function pickMore(tree, id) {
  more.id = id
  fire(findByKey(tree, "more"))
  await new Promise((resolve) => setImmediate(resolve))
}

function fixture() {
  const e = env()
  let board = core.emptyBoard()
  board = core.createCard(board, { title: "Write the spec", columnId: "todo" }, e).board
  board = core.createCard(board, { title: "Ship it", columnId: "todo" }, e).board
  return board
}

/** The server's applyPanelOp (src/board-ops.ts) for the settings changes, on the compiled core. */
function apply(board, change, e) {
  switch (change.kind) {
    case "addColumn": return core.addColumn(board, change.name, change.index)
    case "updateColumn": return core.updateColumn(board, change.id, change.patch)
    case "moveColumn": return core.moveColumn(board, change.id, change.index)
    case "deleteColumn": return core.deleteColumn(board, change.id, change.targetId, e)
    case "addField": return core.addFieldDef(board, Object.assign({}, change.def, { options: change.def.options && change.def.options.slice() }), e)
    case "updateField": return core.updateFieldDef(board, change.id, change.patch)
    case "removeField": return core.removeFieldDef(board, change.id)
    case "import": return core.decodeBoard(change.doc).board
    case "create": return core.createCard(board, change.input, e).board
    default: throw new Error(`fake server: no ${change.kind}`)
  }
}

/** files: { value, picked } the synthetic file system; remote: the server is not on this machine. */
function fakeServer(board, files, remote) {
  let doc = core.encodeBoard(board)
  let version = 1
  const calls = []
  const listeners = []
  const e = core.defaultEnv("tester")
  const answer = (output) => ({ ok: true, status: 200, json: { output }, text: "" })
  return {
    calls,
    async RpcAsync(rpcId, method, input) {
      calls.push({ method, input })
      if (method === "read") return answer({ projectID: "proj-1", doc, version })
      // src/board-file.ts readBoardFileAt: the parsed board, never the text; errors as BoardError messages.
      if (method === "readBoardFile") {
        if (files.value === null) return { ok: false, status: 400, json: { type: "board_error", message: "The file could not be read." }, text: "" }
        const parsed = core.parseBoardFile(files.value)
        if (!parsed.ok) return { ok: false, status: 400, json: { type: "board_error", message: parsed.error }, text: "" }
        return answer({ doc: core.encodeBoard(parsed.board), label: parsed.label, exportedAt: parsed.exportedAt })
      }
      if (method === "mutate") {
        doc = core.encodeBoard(apply(core.decodeBoard(doc).board, input.op.change, e))
        version++
        // The server announces each saved version, as the real one does (rpc.<id>.changed).
        const saved = version
        Promise.resolve().then(() => { for (const listener of listeners) listener({ data: { projectID: "proj-1", version: saved } }) })
        return answer({ doc, version })
      }
      return { ok: false, status: 400, json: { message: "no" }, text: "" }
    },
    OnEvent() { return { Connect(listener) { listeners.push(listener); return { Connected: true, Disconnect() {} } } } },
    IsLocal: () => !remote,
  }
}

const PROPS = Object.freeze({ sessionId: "ses_set", directory: "/work/app", active: true, placement: "side", width: 900, height: 800 })

async function open(options = {}) {
  const fileText = { value: null, picked: "/files/board.json" }
  const server = fakeServer(options.board || fixture(), fileText, options.remote)
  const answers = { prompt: [], select: [], confirm: [] }
  const asked = { prompt: [], select: [], confirm: [] }
  const saved = []
  const take = (kind, spec, fallback) => {
    asked[kind].push(spec)
    const next = answers[kind].length ? answers[kind].shift() : fallback
    return typeof next === "function" ? next(spec) : next
  }
  const host = createHost({
    root: gui,
    library: "es2019",
    options: { user: "tester" },
    services: {
      Server: server,
      Dialog: {
        Open() {}, Close() {},
        PromptAsync: async (spec) => take("prompt", spec, null),
        SelectAsync: async (spec) => take("select", spec, null),
        ConfirmAsync: async (spec) => take("confirm", spec, false),
      },
      Menu: { OpenAsync: async (spec) => (spec.label === "More" ? more.id : null) },
      System: {},
      // Contract 1.21: SaveDownloadAsync, PickFileAsync and ReadFileAsync are Workspace's; ReadFileAsync reads only
      // inside the workspace (/work/app).
      Workspace: options.noFiles ? {} : {
        SaveDownloadAsync: async (name, content) => { saved.push({ name, content }); return { path: `/downloads/${name}` } },
        PickFileAsync: async (opts) => { asked.pick = opts; return fileText.picked ? [fileText.picked] : null },
        ReadFileAsync: async (path) => {
          asked.workspaceRead = path
          if (path.indexOf("/work/app/") !== 0) return { error: "The path is outside the workspace." }
          return fileText.value === null ? { error: "missing" } : { text: fileText.value }
        },
      },
      Sessions: { Routed: () => ({ id: "ses_set" }) },
    },
  })
  await host.startWindow()
  const panel = host.find("AddPanel", "main")
  const render = (over) => host.render(panel, Object.assign({}, PROPS, over || {}))
  render()
  await settle()
  await pickMore(render(), "settings")
  return {
    host, server, answers, asked, saved, fileText, render,
    mutations: () => server.calls.filter((c) => c.method === "mutate").map((c) => c.input.op.change),
    toast: () => host.toasts.at(-1),
  }
}

async function withSettings(options, run) {
  const p = await open(options)
  try { await run(p) } finally { p.host.dispose() }
}

const row = (tree, id) => findByKey(tree, `column:${id}`)

test("Board settings lists the columns with their WIP limit, done switch, count and reorder limits, and Back returns", () => withSettings({}, async (p) => {
  const tree = p.render()
  assert.equal(textOf(findByKey(tree, "title")), "Board settings")
  assert.equal(findByKey(tree, "sections").props.maxW, PROPS.width - 32)
  const narrow = p.render({ width: 320 })
  assert.equal(findByKey(narrow, "sections").props.maxW, 288)
  for (const key of ["new-column-field", "field-name-field", "field-formula-field"]) {
    assert.equal(findByKey(narrow, key).props.w, "full")
  }
  assert.deepEqual(findAll(tree, (n) => n.key === "section-title").map(textOf), ["Columns", "Custom fields", "Export and import"])
  const todo = row(tree, "todo")
  assert.equal(findByKey(todo, "wip").props.text, "No WIP")
  assert.equal(findByKey(todo, "wip").props.label, "WIP limit for Todo")
  assert.equal(textOf(findByKey(todo, "count")), "2 cards")
  assert.equal(findByKey(todo, "left").props.disabled, true)
  assert.equal(findByKey(row(tree, "done"), "right").props.disabled, true)
  assert.equal(findByKey(row(tree, "done"), "done-switch").props.checked, true)
  assert.equal(findByKey(row(tree, "review"), "done-switch").props.checked, false)
  assert.equal(textOf(findByKey(tree, "no-fields")), "No custom fields.")
  fire(findByKey(tree, "back"))
  assert.ok(findByKey(p.render(), "kanban"), "Back shows the board")
}))

test("adding a column uses the name and position, then clears the form; Add is disabled while the name is empty", () => withSettings({}, async (p) => {
  let tree = p.render()
  assert.equal(findByKey(tree, "add-column-button").props.disabled, true)
  assert.deepEqual(findByKey(tree, "position-select").props.options.map((o) => o.label), ["At the end", "After Todo", "After In Progress", "After Review", "After Done"])
  findByKey(tree, "new-column-field").props.editor.SetText("Blocked")
  fire(findByKey(p.render(), "position-select"), "onChange", { value: "todo" })
  tree = p.render()
  assert.equal(findByKey(tree, "add-column-button").props.disabled, false)
  fire(findByKey(tree, "add-column-button"))
  await settle()
  assert.deepEqual(p.mutations(), [{ kind: "addColumn", name: "Blocked", index: 1 }])
  assert.equal(p.toast().title, "Column added")
  tree = p.render()
  assert.equal(findByKey(tree, "new-column-field").props.editor.Text(), "")
  assert.equal(findByKey(tree, "position-select").props.value, "end")
  assert.equal(findAll(tree, (n) => /^column:/.test(n.key || "")).map((n) => textOf(findByKey(n, "name")))[1], "Blocked")
}))

test("rename, WIP limit, done and reorder each save one column change; a bad WIP limit is refused", () => withSettings({}, async (p) => {
  p.answers.prompt.push("Backlog")
  fire(findByKey(row(p.render(), "todo"), "rename"))
  await settle()
  assert.deepEqual(p.asked.prompt[0], { title: "Rename Todo", initial: "Todo", placeholder: "Column name", confirmLabel: "Rename" })
  p.answers.prompt.push("3")
  fire(findByKey(row(p.render(), "todo"), "wip"))
  await settle()
  assert.equal(findByKey(row(p.render(), "todo"), "wip").props.text, "WIP 3")
  p.answers.prompt.push("2.5", "abc", "")
  for (let i = 0; i < 3; i++) {
    fire(findByKey(row(p.render(), "todo"), "wip"))
    await settle()
  }
  assert.equal(p.asked.prompt[2].initial, "3", "the prompt starts from the current limit")
  fire(findByKey(row(p.render(), "review"), "done-switch"), "onChange", { checked: true })
  await settle()
  fire(findByKey(row(p.render(), "todo"), "right"))
  await settle()
  assert.deepEqual(p.mutations(), [
    { kind: "updateColumn", id: "todo", patch: { name: "Backlog" } },
    { kind: "updateColumn", id: "todo", patch: { wipLimit: 3 } },
    { kind: "updateColumn", id: "todo", patch: { wipLimit: null } },
    { kind: "updateColumn", id: "review", patch: { done: true } },
    { kind: "moveColumn", id: "todo", index: 1 },
  ])
  const errors = p.host.toasts.filter((t) => t.variant === "error")
  assert.equal(errors.length, 2, "2.5 and abc are refused")
  assert.equal(errors[0].description, "A WIP limit is a whole number of cards, 1 or more.")
  assert.ok(p.host.toasts.some((t) => t.title === "WIP limit cleared"))
  assert.equal(textOf(findByKey(row(p.render(), "todo"), "name")), "Backlog")
}))

test("deleting a column with cards asks where they go and confirms; an empty column only confirms", () => withSettings({}, async (p) => {
  p.answers.select.push(null)
  fire(findByKey(row(p.render(), "todo"), "delete"))
  await settle()
  assert.equal(p.asked.select[0].title, "Move 2 cards from Todo to…")
  assert.deepEqual(p.asked.select[0].options.map((o) => o.label), ["In Progress", "Review", "Done"])
  assert.equal(p.asked.confirm.length, 0, "cancelling the target asks nothing more")
  p.answers.select.push("review")
  p.answers.confirm.push(true)
  fire(findByKey(row(p.render(), "todo"), "delete"))
  await settle()
  assert.deepEqual(p.asked.confirm[0], { title: "Delete Todo?", body: "Its cards move to Review.", confirmLabel: "Delete", destructive: true })
  p.answers.confirm.push(true)
  fire(findByKey(row(p.render(), "in_progress"), "delete"))
  await settle()
  assert.equal(p.asked.confirm[1].body, "It has no cards.")
  assert.equal(p.asked.select.length, 2)
  assert.deepEqual(p.mutations(), [
    { kind: "deleteColumn", id: "todo", targetId: "review" },
    { kind: "deleteColumn", id: "in_progress", targetId: "review" },
  ])
  assert.equal(textOf(findByKey(row(p.render(), "review"), "count")), "2 cards")
}))

test("custom fields: add a choice field with options, rename it, change its options, and remove it", () => withSettings({}, async (p) => {
  let tree = p.render()
  assert.equal(findByKey(tree, "add-field-button").props.disabled, true)
  assert.equal(findByKey(tree, "field-options"), undefined, "a text field has no options")
  assert.ok(findByKey(tree, "field-formula"), "a text field may have a formula")
  findByKey(tree, "field-name-field").props.editor.SetText("Region")
  fire(findByKey(p.render(), "field-type-select"), "onChange", { value: "single_select" })
  tree = p.render()
  assert.equal(findByKey(tree, "field-formula"), undefined)
  findByKey(tree, "field-options-field").props.editor.SetText("EMEA, AMER")
  fire(findByKey(p.render(), "add-field-button"))
  await settle()
  assert.deepEqual(p.mutations()[0], { kind: "addField", def: { name: "Region", type: "single_select", options: ["EMEA", " AMER"] } })
  assert.equal(p.toast().title, "Field added")
  tree = p.render()
  const fieldRow = findAll(tree, (n) => /^field:/.test(n.key || ""))[0]
  assert.equal(textOf(findByKey(fieldRow, "name")), "Region")
  assert.equal(textOf(findByKey(fieldRow, "facts")), "Single select · EMEA, AMER")
  assert.equal(findByKey(fieldRow, "formula"), undefined)
  assert.equal(findByKey(tree, "field-name-field").props.editor.Text(), "", "the add form is cleared")
  const id = fieldRow.key.slice("field:".length)
  p.answers.prompt.push("Market", "EMEA, AMER, APAC")
  fire(findByKey(fieldRow, "rename"))
  await settle()
  fire(findByKey(findByKey(p.render(), `field:${id}`), "options"))
  await settle()
  assert.equal(p.asked.prompt[1].initial, "EMEA, AMER")
  p.answers.confirm.push(true)
  fire(findByKey(findByKey(p.render(), `field:${id}`), "remove"))
  await settle()
  assert.deepEqual(p.asked.confirm[0], { title: "Remove Market?", body: "Its value is removed from every card.", confirmLabel: "Remove", destructive: true })
  assert.deepEqual(p.mutations().slice(1), [
    { kind: "updateField", id, patch: { name: "Market" } },
    { kind: "updateField", id, patch: { options: ["EMEA", " AMER", " APAC"] } },
    { kind: "removeField", id },
  ])
  assert.equal(textOf(findByKey(p.render(), "no-fields")), "No custom fields.")
}))

test("Export board saves the board file named for the project; without file services it says so", async () => {
  await withSettings({}, async (p) => {
    fire(findByKey(p.render(), "export"))
    await settle()
    assert.equal(p.saved.length, 1)
    assert.match(p.saved[0].name, /^kanban-app-\d{4}-\d{2}-\d{2}\.json$/)
    const parsed = core.parseBoardFile(p.saved[0].content)
    assert.equal(parsed.ok, true)
    assert.equal(parsed.label, "app")
    assert.deepEqual(parsed.board.cards.map((c) => c.title), ["Write the spec", "Ship it"])
    assert.deepEqual(p.toast(), { variant: "success", title: "Board exported", description: "2 cards saved to the file." })
  })
  await withSettings({ noFiles: true }, async (p) => {
    fire(findByKey(p.render(), "export"))
    await settle()
    assert.deepEqual(p.toast(), { variant: "error", title: "Could not export the board", description: "This window cannot save files." })
    fire(findByKey(p.render(), "import"))
    await settle()
    assert.deepEqual(p.toast(), { variant: "error", title: "Could not import the board", description: "This window cannot open files." })
  })
})

test("Import board previews, confirms and replaces the board; a bad file and a board changed meanwhile are refused", () => withSettings({}, async (p) => {
  const e = env()
  const incoming = core.createCard(core.emptyBoard(), { title: "From the other machine", columnId: "review" }, e).board
  p.fileText.value = core.exportBoard(incoming, { label: "elsewhere" })
  p.answers.select.push("replace")
  p.answers.confirm.push(true)
  fire(findByKey(p.render(), "import"))
  await settle()
  assert.deepEqual(p.asked.pick, { title: "Board file to import", extensions: ["json"] })
  // A local server reads the picked file wherever it is (src/board-file.ts); the window never reads it.
  assert.deepEqual(p.server.calls.filter((c) => c.method === "readBoardFile").map((c) => c.input), [{ sessionID: "ses_set", path: "/files/board.json" }])
  assert.equal(p.asked.workspaceRead, undefined)
  assert.equal(p.asked.select[0].title, "Import 1 card from elsewhere")
  assert.deepEqual(p.asked.select[0].options.map((o) => o.label), ["Add to this board", "Replace this board"])
  assert.equal(p.asked.confirm[0].title, "Replace this board with the file?")
  assert.equal(p.asked.confirm[0].destructive, true)
  assert.equal(p.asked.confirm[0].confirmLabel, "Replace")
  assert.equal(p.mutations().at(-1).kind, "import")
  assert.deepEqual(core.decodeBoard(p.mutations().at(-1).doc).board.cards.map((c) => c.title), ["From the other machine"])
  assert.equal(p.toast().title, "Board replaced from the file")
  assert.equal(findByKey(p.render(), "import").props.disabled, false, "the button is enabled again")

  // A file that is not a board.
  p.fileText.value = "{\"hello\": 1}"
  fire(findByKey(p.render(), "import"))
  await settle()
  assert.equal(p.toast().title, "Could not import the board")
  // The board changes while the confirmation is open: nothing is written.
  p.fileText.value = core.exportBoard(incoming, { label: "elsewhere" })
  const before = p.mutations().length
  p.answers.select.push("merge")
  p.answers.confirm.push(async () => {
    await p.server.RpcAsync("opencode-kanban.server", "mutate", { op: { change: { kind: "create", input: { title: "Meanwhile", columnId: "todo" } } } })
    p.render()
    await settle()
    return true
  })
  // The session reads the newer board when it is told about it.
  fire(findByKey(p.render(), "import"))
  await settle(40)
  const imports = p.mutations().slice(before).filter((c) => c.kind === "import")
  assert.equal(imports.length, 0, "a stale import writes nothing")
  assert.equal(p.toast().title, "Board was not imported")
}))

test("with a remote server, import reads only a file inside the workspace and says so otherwise", () => withSettings({ remote: true }, async (p) => {
  const incoming = core.createCard(core.emptyBoard(), { title: "From the workspace", columnId: "todo" }, env()).board
  p.fileText.value = core.exportBoard(incoming, { label: "here" })
  fire(findByKey(p.render(), "import"))
  await settle()
  assert.equal(p.asked.workspaceRead, "/files/board.json")
  assert.deepEqual(p.toast(), { variant: "error", title: "Could not import the board", description: "The path is outside the workspace." })
  assert.equal(p.server.calls.filter((c) => c.method === "readBoardFile").length, 0, "a remote server cannot read this machine's files")
  p.fileText.picked = "/work/app/exports/board.json"
  p.answers.select.push("merge")
  p.answers.confirm.push(true)
  fire(findByKey(p.render(), "import"))
  await settle()
  assert.equal(p.asked.select[0].title, "Import 1 card from here")
  assert.equal(p.mutations().at(-1).kind, "import")
  assert.equal(p.toast().title, "Cards imported")
}))
