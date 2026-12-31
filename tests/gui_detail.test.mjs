// OpenCode 2.6 migration, plan item K5: the card detail screen in the Psychoscript GUI (gui/lib/detail.js and
// detail-view.js): the form and its save, validation, the unsaved-changes and changed-elsewhere guards, subtasks,
// description preview and @mentions, time tracking, custom fields, links, linked chats, comments and the card actions.
// Loads gui/ through the vendored host stub at the ES2019 library level with a fake server that applies real board
// changes through the compiled core (as src/board-ops.ts applyPanelOp does) and announces each saved version, and fakes
// for Dialog, Menu, System and Tabs. Synthetic boards only.
// Run: node --test tests/gui_detail.test.mjs   (bun test runs it too)
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)
const { createHost, findAll, findByKey, fire, textOf } = require("./psychoscript-host.cjs")
const gui = join(dirname(fileURLToPath(import.meta.url)), "..", "gui")
const core = require(join(gui, "lib", "core.js"))

const settle = async (rounds = 16) => { for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve)) }

let ids = 0
const env = () => ({ now: () => "2026-12-10T10:00:00.000Z", id: () => `det-${++ids}`, actor: "tester" })

/** An epic with a task under it, a second task to link to, and one custom number field. */
function fixture() {
  const e = env()
  let board = core.emptyBoard()
  const add = (input) => {
    const result = core.createCard(board, input, e)
    board = result.board
    return result.card
  }
  board = core.addFieldDef(board, { name: "Points", type: "number" }, e)
  board = core.addFieldDef(board, { name: "Region", type: "single_select", options: ["EMEA", "AMER"] }, e)
  const epic = add({ title: "Launch", columnId: "todo", issueType: "epic", description: "The **launch** plan." })
  const task = add({ title: "Write the spec", columnId: "todo", parentId: epic.id, assignee: "Ana", estimateMinutes: 60 })
  const other = add({ title: "Ship it", columnId: "in_progress" })
  board = core.addComment(board, task.id, "First thought", e, null).board
  // A chat linked to the task (as Start session records it).
  board = core.linkSession(board, task.id, { server: "local", sessionID: "ses_linked", title: "Spec chat", createdAt: "2026-12-10T09:00:00.000Z" }, e)
  return { board, epic, task, other, defs: board.customFieldDefs }
}

function apply(board, change, e) {
  switch (change.kind) {
    case "update": return core.updateCard(board, change.id, change.patch, e)
    case "move": return core.moveCard(board, change.id, change.columnId, change.index, e)
    case "delete": return core.deleteCard(board, change.id)
    case "addLink": return core.addLink(board, change.id, change.linkedId, change.type, e)
    case "removeLink": return core.removeLink(board, change.id, e)
    case "comment": return core.addComment(board, change.id, change.body, e, change.parentId).board
    case "editComment": return core.editComment(board, change.id, change.body, e)
    case "react": return core.toggleReaction(board, change.id, change.glyph, e.actor)
    case "addField": return core.addFieldDef(board, change.def, e)
    case "removeField": return core.removeFieldDef(board, change.id)
    default: throw new Error(`fake server: no ${change.kind}`)
  }
}

function fakeServer(board, options = {}) {
  let doc = core.encodeBoard(board)
  let version = 1
  const calls = []
  const listeners = []
  const e = core.defaultEnv("tester")
  const answer = (output) => ({ ok: true, status: 200, json: { output }, text: "" })
  const announce = () => {
    const saved = version
    Promise.resolve().then(() => { for (const listener of listeners) listener({ data: { projectID: "proj-1", version: saved } }) })
  }
  return {
    calls,
    /** A change made elsewhere (another window or a teammate): saved and announced. */
    elsewhere(change) {
      doc = core.encodeBoard(apply(core.decodeBoard(doc).board, change, e))
      version++
      announce()
    },
    async RpcAsync(rpcId, method, input) {
      calls.push({ method, input })
      if (method === "read" && input.panel && options.summary) {
        const b = JSON.parse(doc)
        if (input.history) {
          if (options.failHistory) return { ok: false, status: 500, json: { message: "offline" } }
          return answer({ projectID: "proj-1", version, doc: JSON.stringify({
            ...("check" in options && { check: options.check }),
            comments: b.comments.filter(c => c.cardId === input.history),
            activity: b.activity.filter(a => a.cardId === input.history),
          }) })
        }
        return answer({ projectID: "proj-1", version, commentCounts: "[]", doc: JSON.stringify({ ...b, comments: [], activity: [] }) })
      }
      if (method === "read") return answer({ projectID: "proj-1", doc, version })
      if (method === "agents") {
        if (options.agentsFail) return { ok: false, status: 500, json: { message: "no agents" }, text: "" }
        return answer({ agents: ["build", "plan", "reviewer"] })
      }
      if (method === "mutate") {
        if (options.hold) await new Promise((resolve) => { options.hold.release = resolve })
        doc = core.encodeBoard(apply(core.decodeBoard(doc).board, input.op.change, e))
        version++
        announce()
        return answer({ doc, version })
      }
      return { ok: false, status: 400, json: { message: "no" }, text: "" }
    },
    OnEvent() { return { Connect(listener) { listeners.push(listener); return { Connected: true, Disconnect() {} } } } },
    IsLocal: () => true,
  }
}

const PROPS = Object.freeze({ sessionId: "ses_det", directory: "/work/app", active: true, placement: "side", width: 900, height: 900 })

async function open(options = {}) {
  const fx = fixture()
  const server = fakeServer(fx.board, options)
  const answers = { confirm: [], menu: [] }
  const asked = { confirm: [], menu: [] }
  const tabs = []
  const external = []
  const titles = {}
  const listeners = []
  const sessionsChanged = { Connect: (fn) => { listeners.push(fn); return { Disconnect() {} } }, Fire: (s) => listeners.forEach((fn) => fn(s)) }
  const take = (kind, spec, fallback) => {
    asked[kind].push(spec)
    return answers[kind].length ? answers[kind].shift() : fallback
  }
  const host = createHost({
    root: gui,
    library: "es2019",
    options: { user: "tester" },
    services: {
      Server: server,
      Dialog: {
        Open() {}, Close() {},
        ConfirmAsync: async (spec) => take("confirm", spec, false),
        SelectAsync: async () => null,
        PromptAsync: async () => null,
      },
      Menu: { OpenAsync: async (spec) => take("menu", spec, null) },
      System: { CopyText() {}, OpenExternal: (url) => external.push(url) },
      Tabs: { Open: (spec) => { tabs.push(spec); return spec.sessionId } },
      Sessions: {
        Routed: () => ({ id: "ses_det" }),
        Get: (id, server) => (titles[id] ? { id, title: titles[id], server } : null),
        Changed: sessionsChanged,
      },
    },
  })
  await host.startWindow()
  const panel = host.find("AddPanel", "main")
  const render = () => host.render(panel, PROPS)
  render()
  await settle()
  const show = async (card) => {
    const board = render()
    // A top-level card is drawn as a card; a subtask as a row under its parent.
    const node = findByKey(board, `card:${card.id}`) || findByKey(board, `subtask:${card.id}`)
    if (!node) throw new Error(`card ${card.title} is not drawn: ${textOf(board).slice(0, 400)}`)
    fire(node, "onPress")
    await settle()
    return render()
  }
  return {
    fx, host, server, answers, asked, tabs, external, render, show, titles, sessionsChanged,
    mutations: () => server.calls.filter((c) => c.method === "mutate").map((c) => c.input.op.change),
    toast: () => host.toasts.at(-1),
  }
}

async function withDetail(options, run) {
  const p = await open(options)
  try { await run(p) } finally { p.host.dispose() }
}

const editor = (tree, key) => findByKey(tree, key).props.editor

test("history is fetched on open, retried inline and released on back", async () => {
  const options = { summary: true, failHistory: true }
  await withDetail(options, async p => {
    const reads = () => p.server.calls.filter(c => c.input.history).map(c => c.input.history)
    assert.deepEqual(reads(), [])
    const tree = await p.show(p.fx.task)
    assert.deepEqual(reads(), [p.fx.task.id])
    options.failHistory = false
    fire(findByKey(tree, "retry-history"), "onPress")
    await settle()
    assert.equal(findByKey(p.render(), "body").props.source, "First thought")
    fire(findByKey(p.render(), "back"), "onPress")
    await settle()
    assert.match(textOf(await p.show(p.fx.other)), /No comments yet/)
    assert.deepEqual(reads(), [p.fx.task.id, p.fx.task.id, p.fx.other.id])
  })
})

test("a card shows what its delivery check recorded about docs and memory", async () => {
  const shown = async (check) => {
    let text
    await withDetail({ summary: true, ...(check !== undefined && { check }) }, async (p) => {
      const records = findByKey(await p.show(p.fx.other), "records")
      text = records && textOf(records)
    })
    return text
  }
  const pass = { at: Date.now() - 7200000, behaviour: "Exports keep their order.", docs: ["docs/EXPORT.md", "README.md"], docsReason: "", decisions: ["export-order"], decisionsReason: "" }
  const full = await shown(pass)
  for (const part of ["Docs and memory", "Check passed 2h ago", "Documentation updated", "docs/EXPORT.md", "README.md", "Memory notes saved", "export-order", "Exports keep their order."]) assert.ok(full.includes(part), `${part} in ${full}`)
  const none = await shown({ ...pass, docs: [], docsReason: "No behaviour changed.", decisions: [], decisionsReason: "" })
  assert.match(none, /None: No behaviour changed\./)
  assert.match(none, /None recorded\./)
  assert.match(await shown(null), /Not checked yet\. The agent doing the work updates both/)
  // A server from before this change sends nothing, and the window claims nothing.
  assert.ok(!(await shown(undefined)))
})

test("a card opens with its fields; editing marks it unsaved and Save sends one update", () => withDetail({}, async (p) => {
  let tree = await p.show(p.fx.task)
  assert.equal(textOf(findByKey(tree, "detail-title")), "Write the spec")
  assert.match(textOf(findByKey(tree, "detail-meta")), /^Task · created /)
  assert.equal(findByKey(tree, "save").props.disabled, true, "nothing to save yet")
  assert.equal(editor(tree, "title-field").Text(), "Write the spec")
  assert.equal(editor(tree, "assignee-field").Text(), "Ana")
  assert.equal(editor(tree, "estimate-field").Text(), "60")
  assert.equal(findByKey(tree, "status-select").props.value, "todo")
  assert.equal(findByKey(tree, "parent-select").props.value, p.fx.epic.id)
  editor(tree, "title-field").SetText("Write the full spec")
  editor(tree, "due-field").SetText("2026-12-31")
  fire(findByKey(p.render(), "priority-select"), "onChange", { value: "high" })
  tree = p.render()
  assert.match(textOf(findByKey(tree, "detail-meta")), / · unsaved changes$/)
  assert.equal(findByKey(tree, "save").props.disabled, false)
  fire(findByKey(tree, "save"))
  await settle()
  const change = p.mutations().at(-1)
  assert.equal(change.kind, "update")
  assert.equal(change.id, p.fx.task.id)
  assert.equal(change.patch.title, "Write the full spec")
  assert.equal(change.patch.priority, "high")
  assert.equal(change.patch.dueDate, "2026-12-31")
  assert.equal(change.patch.estimateMinutes, 60)
  assert.equal(change.patch.parentId, p.fx.epic.id)
  assert.equal(p.toast().title, "Card saved")
  tree = p.render()
  assert.equal(findByKey(tree, "save").props.disabled, true, "saved: nothing left to save")
  assert.doesNotMatch(textOf(findByKey(tree, "detail-meta")), /unsaved/)
  assert.equal(textOf(findByKey(tree, "detail-title")), "Write the full spec")
}))

test("Save refuses a missing title, bad minutes, a bad date and a due date before the start, without saving", () => withDetail({}, async (p) => {
  let tree = await p.show(p.fx.task)
  editor(tree, "title-field").SetText(" ")
  editor(tree, "spent-field").SetText("-3")
  editor(tree, "start-field").SetText("2026-12-20")
  editor(tree, "due-field").SetText("2026-12-01")
  fire(findByKey(p.render(), "save"))
  await settle()
  tree = p.render()
  assert.equal(p.toast().title, "Check the highlighted fields")
  assert.equal(textOf(findByKey(findByKey(tree, "title"), "error")), "A card needs a title.")
  assert.equal(textOf(findByKey(findByKey(tree, "spent"), "error")), "Enter minutes, 0 or more.")
  assert.equal(textOf(findByKey(findByKey(tree, "due"), "error")), "The due date is before the start date.")
  editor(tree, "due-field").SetText("2026-02-30")
  fire(findByKey(p.render(), "save"))
  await settle()
  assert.equal(textOf(findByKey(findByKey(p.render(), "due"), "error")), "Enter a date like 2026-12-31.")
  assert.equal(p.mutations().length, 0)
}))

test("Back and opening a parent ask before dropping unsaved edits", () => withDetail({}, async (p) => {
  let tree = await p.show(p.fx.task)
  editor(tree, "title-field").SetText("Changed")
  p.answers.confirm.push(false)
  fire(findByKey(p.render(), "back"))
  await settle()
  assert.deepEqual(p.asked.confirm[0], { title: "Discard changes?", body: "Your edits to this card are not saved.", confirmLabel: "Discard", destructive: true })
  assert.ok(findByKey(p.render(), "detail-title"), "cancel keeps the card")
  p.answers.confirm.push(true)
  fire(findByKey(p.render(), `parent:${p.fx.epic.id}`))
  await settle()
  tree = p.render()
  assert.equal(textOf(findByKey(tree, "detail-title")), "Launch", "the parent opens after the confirmation")
  fire(findByKey(tree, "back"))
  await settle()
  assert.ok(findByKey(p.render(), "kanban"), "no edits: Back returns at once")
  assert.equal(p.asked.confirm.length, 2)
}))

test("a card changed elsewhere follows the board when untouched, and is a conflict with unsaved edits", () => withDetail({}, async (p) => {
  await p.show(p.fx.task)
  p.server.elsewhere({ kind: "update", id: p.fx.task.id, patch: { title: "Renamed by a teammate" } })
  await settle()
  p.render()
  await settle()
  let tree = p.render()
  assert.equal(editor(tree, "title-field").Text(), "Renamed by a teammate", "an untouched form follows the saved card")
  editor(tree, "assignee-field").SetText("Bo")
  p.server.elsewhere({ kind: "update", id: p.fx.task.id, patch: { title: "Renamed again" } })
  await settle()
  p.render()
  await settle()
  tree = p.render()
  assert.equal(findByKey(tree, "conflict").props.role, "alert")
  assert.equal(findByKey(tree, "save").props.disabled, true, "a conflict cannot be saved")
  assert.equal(editor(tree, "title-field").Text(), "Renamed by a teammate", "the edits stay until discarded")
  p.answers.confirm.push(true)
  fire(findByKey(tree, "discard-mine"))
  await settle()
  tree = p.render()
  assert.equal(findByKey(tree, "conflict"), undefined)
  assert.equal(editor(tree, "title-field").Text(), "Renamed again")
  assert.equal(editor(tree, "assignee-field").Text(), "Ana")
}))

test("an epic lists its subtasks; a status select moves one with Undo; the finished fold starts closed", () => withDetail({}, async (p) => {
  p.server.elsewhere({ kind: "update", id: p.fx.other.id, patch: { parentId: p.fx.epic.id, columnId: "done" } })
  await settle()
  let tree = await p.show(p.fx.epic)
  assert.equal(textOf(findByKey(tree, "count")), "1 of 2 done")
  const row = findByKey(tree, `subtask:${p.fx.task.id}`)
  assert.equal(findByKey(row, "open").props.role, "button")
  assert.equal(findByKey(row, "open").props.focusable, true)
  assert.equal(findByKey(tree, `subtask:${p.fx.other.id}`), undefined, "the finished fold is closed")
  fire(findByKey(row, "status"), "onChange", { value: "review" })
  await settle()
  assert.deepEqual(p.mutations().at(-1), { kind: "move", id: p.fx.task.id, columnId: "review" })
  assert.equal(p.toast().title, "Subtask moved")
  fire(findByKey(p.render(), `fold:${p.fx.epic.id}:card:done`))
  assert.ok(findByKey(p.render(), `subtask:${p.fx.other.id}`), "opening the fold shows the finished subtask")
}))

test("the description previews Markdown, edits in a field, and suggests the server's agents after @", () => withDetail({}, async (p) => {
  let tree = await p.show(p.fx.epic)
  assert.equal(findByKey(tree, "description-preview").props.source, "The **launch** plan.")
  assert.equal(findByKey(tree, "preview-tab").props.pressed, true)
  fire(findByKey(tree, "edit-tab"))
  tree = p.render()
  const field = editor(tree, "description-field")
  assert.equal(findByKey(tree, "description-field").props.multiline, true)
  field.SetText("Ask @bu")
  field.SetSelection(Buffer.byteLength("Ask @bu"), Buffer.byteLength("Ask @bu"))
  tree = p.render()
  const suggestions = findAll(findByKey(tree, "description-mentions"), (n) => n.type === "button")
  assert.deepEqual(suggestions.map((b) => b.props.text), ["@build"])
  fire(suggestions[0])
  assert.equal(field.Text(), "Ask @build ")
  assert.deepEqual(field.Selection(), { start: 11, stop: 11 })
  // Multi-byte text before the caret: offsets are UTF-8 bytes.
  field.SetText("Grüße @re")
  field.SetSelection(Buffer.byteLength("Grüße @re"), Buffer.byteLength("Grüße @re"))
  fire(findAll(findByKey(p.render(), "description-mentions"), (n) => n.type === "button")[0])
  assert.equal(field.Text(), "Grüße @reviewer ")
  assert.deepEqual(field.Selection(), { start: Buffer.byteLength("Grüße @reviewer "), stop: Buffer.byteLength("Grüße @reviewer ") })
  field.SetText("")
  fire(findByKey(p.render(), "preview-tab"))
  assert.equal(textOf(findByKey(p.render(), "no-description")), "No description. Choose Edit to add one.")
}))

test("without the agents list there are no @mention suggestions", () => withDetail({ agentsFail: true }, async (p) => {
  let tree = await p.show(p.fx.epic)
  fire(findByKey(tree, "edit-tab"))
  const field = editor(p.render(), "description-field")
  field.SetText("@b")
  field.SetSelection(2, 2)
  assert.equal(findByKey(p.render(), "description-mentions"), undefined)
}))

test("time tracking draws the donut from the fields; custom fields save with the card", () => withDetail({}, async (p) => {
  let tree = await p.show(p.fx.task)
  editor(tree, "spent-field").SetText("90")
  tree = p.render()
  const pie = findByKey(tree, "pie")
  assert.equal(pie.type, "progressCircle")
  assert.equal(textOf(findByKey(tree, "estimate-fact")), "Est: 60m")
  assert.equal(findByKey(tree, "estimate-fact").props.color, "status-danger", "over the estimate")
  const [points, region] = p.fx.defs
  const pointsField = findByKey(findByKey(tree, `custom:${points.id}`), "input")
  pointsField.props.editor.SetText("5")
  fire(findByKey(findByKey(p.render(), `custom:${region.id}`), "select"), "onChange", { value: "AMER" })
  fire(findByKey(p.render(), "save"))
  await settle()
  const change = p.mutations().at(-1)
  assert.equal(change.patch.spentMinutes, 90)
  assert.deepEqual(change.patch.customFields, { [points.id]: 5, [region.id]: "AMER" })
  tree = p.render()
  assert.equal(findByKey(findByKey(tree, `custom:${region.id}`), "select").props.value, "AMER")
}))

test("links: search, move with the arrows, add with Enter, open and remove", () => withDetail({}, async (p) => {
  let tree = await p.show(p.fx.task)
  assert.equal(textOf(findByKey(tree, "no-links")), "No links.")
  fire(findByKey(tree, "link-type"), "onChange", { value: "blocked_by" })
  const search = editor(p.render(), "link-field")
  // "h" matches both other cards (Launch, Ship it), never the card itself.
  search.SetText("h")
  let options = findAll(p.render(), (n) => n.type === "option" && /^result:/.test(n.key))
  assert.deepEqual(options.map((o) => o.props.label).sort(), ["Launch", "Ship it"])
  assert.equal(options[0].props.selected, true)
  search.KeyPressed.Fire("ArrowDown")
  options = findAll(p.render(), (n) => n.type === "option" && /^result:/.test(n.key))
  assert.equal(options[1].props.selected, true)
  const chosen = options[1].props.label
  fire(findByKey(p.render(), "link-field"), "onSubmit")
  await settle()
  const change = p.mutations().at(-1)
  assert.equal(change.kind, "addLink")
  assert.equal(change.type, "blocked_by")
  assert.equal(core.getCard(p.fx.board, change.linkedId).title, chosen, "Enter adds the active result")
  tree = p.render()
  assert.equal(search.Text(), "", "the search clears")
  const link = findAll(tree, (n) => /^link:/.test(n.key || ""))[0]
  assert.equal(textOf(findByKey(link, "type")), "Blocked by")
  fire(findByKey(link, "remove"))
  await settle()
  assert.equal(p.mutations().at(-1).kind, "removeLink")
  search.SetText("zzz")
  assert.equal(textOf(findByKey(p.render(), "no-results")), "No tasks found.")
  search.KeyPressed.Fire("Escape")
  assert.equal(search.Text(), "")
}))

test("comments: post, reply, edit and react", () => withDetail({}, async (p) => {
  let tree = await p.show(p.fx.task)
  const first = findAll(tree, (n) => /^comment:/.test(n.key || ""))[0]
  const commentId = first.key.slice("comment:".length)
  assert.equal(findByKey(tree, "post-comment").props.disabled, true)
  editor(tree, "comment-field").SetText("A new idea")
  fire(findByKey(p.render(), "post-comment"))
  await settle()
  assert.deepEqual(p.mutations().at(-1), { kind: "comment", id: p.fx.task.id, body: "A new idea", parentId: null })
  assert.equal(editor(p.render(), "comment-field").Text(), "")
  fire(findByKey(findByKey(p.render(), `comment:${commentId}`), "reply"))
  editor(p.render(), "reply-field").SetText("Agreed")
  fire(findByKey(p.render(), "send-reply"))
  await settle()
  assert.deepEqual(p.mutations().at(-1), { kind: "comment", id: p.fx.task.id, body: "Agreed", parentId: commentId })
  assert.equal(findByKey(p.render(), "reply-form"), undefined)
  fire(findByKey(findByKey(p.render(), `comment:${commentId}`), "edit-comment"))
  tree = p.render()
  assert.equal(editor(tree, "edit-field").Text(), "First thought")
  editor(tree, "edit-field").SetText("First thought, revised")
  fire(findByKey(p.render(), "save-edit"))
  await settle()
  assert.deepEqual(p.mutations().at(-1), { kind: "editComment", id: commentId, body: "First thought, revised" })
  const glyph = core.REACTIONS[0]
  fire(findByKey(findByKey(p.render(), `comment:${commentId}`), `react:${glyph}`))
  await settle()
  assert.deepEqual(p.mutations().at(-1), { kind: "react", id: commentId, glyph })
  const reaction = findByKey(findByKey(p.render(), `comment:${commentId}`), `react:${glyph}`)
  assert.equal(reaction.props.text, `${glyph} 1`)
  assert.equal(reaction.props.pressed, true, "the actor's own reaction is pressed")
  assert.match(textOf(findByKey(p.render(), "edited")), /edited/)
}))

test("linked chats open in their tab; the card actions start a session, copy and delete (then return to the board)", () => withDetail({}, async (p) => {
  let tree = await p.show(p.fx.task)
  assert.equal(findByKey(tree, "start-session").props.text, "Start session")
  const row = findByKey(tree, "session:local:ses_linked")
  assert.equal(textOf(findByKey(row, "title")), "Spec chat")
  fire(findByKey(row, "open-chat"))
  assert.deepEqual(p.tabs, [{ server: "local", sessionId: "ses_linked", focus: true }])
  p.answers.menu.push("copy-id")
  fire(findByKey(tree, "card-actions"))
  await settle()
  assert.deepEqual(p.asked.menu[0].items.map((i) => i.id || i.kind), ["start-session", "copy-id", "copy-goal", "separator", "delete"])
  assert.equal(p.toast().title, "Card ID copied")
  p.answers.menu.push("delete")
  p.answers.confirm.push(true)
  fire(findByKey(p.render(), "card-actions"))
  await settle()
  assert.equal(p.mutations().at(-1).kind, "delete")
  assert.ok(findByKey(p.render(), "kanban"), "a deleted card returns to the board")
}))
test("the activity log lists the card's history; a missing card says so", () => withDetail({}, async (p) => {
  let tree = await p.show(p.fx.task)
  const rows = findAll(findByKey(tree, "activity-rows"), (n) => /^activity:/.test(n.key || ""))
  assert.ok(rows.length >= 1)
  p.server.elsewhere({ kind: "delete", id: p.fx.task.id })
  await settle()
  p.render()
  await settle()
  tree = p.render()
  assert.equal(textOf(findByKey(tree, "detail-missing")).replace(/\s+/g, " ").trim(), "That card is not in this project's board. It may have been deleted.")
}))

// ── K5 part 2c review fixes ──

test("a custom field added or removed elsewhere joins or leaves the form without marking it unsaved, and edits stay", () => withDetail({}, async (p) => {
  let tree = await p.show(p.fx.task)
  p.server.elsewhere({ kind: "addField", def: { name: "Owner", type: "text" } })
  await settle()
  p.render()
  await settle()
  tree = p.render()
  const added = p.fx.board.customFieldDefs.length
  const rows = findAll(tree, (n) => /^custom:/.test(n.key || ""))
  assert.equal(rows.length, added + 1)
  assert.equal(findAll(tree, (n) => n.key === "loading").length, 0, "the new text field has its editor")
  assert.equal(findByKey(tree, "save").props.disabled, true, "a new definition is no edit")
  assert.doesNotMatch(textOf(findByKey(tree, "detail-meta")), /unsaved/)
  editor(tree, "assignee-field").SetText("Bo")
  const [points] = p.fx.defs
  p.server.elsewhere({ kind: "removeField", id: points.id })
  await settle()
  p.render()
  await settle()
  tree = p.render()
  assert.equal(findByKey(tree, `custom:${points.id}`), undefined)
  assert.equal(editor(tree, "assignee-field").Text(), "Bo", "the edit stays")
  assert.equal(findByKey(tree, "save").props.disabled, false)
  assert.equal(findByKey(tree, "conflict"), undefined, "a definition change is not a conflict")
  editor(tree, "assignee-field").SetText("Ana")
  tree = p.render()
  assert.equal(findByKey(tree, "save").props.disabled, true, "back to the saved value: nothing to save")
  fire(findByKey(tree, "back"))
  await settle()
  assert.equal(p.asked.confirm.length, 0, "Back does not ask about edits that do not exist")
}))

test("typing during a save keeps the new keystrokes and takes the saved, normalised value for the rest", () => {
  const hold = {}
  return withDetail({ hold }, async (p) => {
    let tree = await p.show(p.fx.task)
    editor(tree, "title-field").SetText("  Spaced title  ")
    fire(findByKey(p.render(), "save"))
    await settle()
    assert.equal(findByKey(p.render(), "save").props.text, "Saving…")
    editor(p.render(), "assignee-field").SetText("Cy")
    hold.release()
    await settle()
    tree = p.render()
    assert.equal(editor(tree, "title-field").Text(), "Spaced title", "the server's trimmed title")
    assert.equal(editor(tree, "assignee-field").Text(), "Cy", "the keystroke made during the save stays")
    assert.match(textOf(findByKey(tree, "detail-meta")), /unsaved changes/)
    editor(tree, "assignee-field").SetText("Ana")
    assert.equal(findByKey(p.render(), "save").props.disabled, true, "only the later keystroke was unsaved")
  })
})

test("a custom field's error clears as its text changes; a link row opens its card", () => withDetail({}, async (p) => {
  let tree = await p.show(p.fx.task)
  const [points] = p.fx.defs
  const field = findByKey(findByKey(tree, `custom:${points.id}`), "input").props.editor
  field.SetText("lots")
  fire(findByKey(p.render(), "save"))
  await settle()
  assert.ok(findByKey(findByKey(p.render(), `custom:${points.id}`), "error"), "a number field refuses text")
  field.SetText("3")
  assert.equal(findByKey(findByKey(p.render(), `custom:${points.id}`), "error"), undefined, "typing clears the error")
  field.SetText("")
  editor(p.render(), "link-field").SetText("Ship")
  fire(findByKey(p.render(), "link-field"), "onSubmit")
  await settle()
  const link = findAll(p.render(), (n) => /^link:/.test(n.key || ""))[0]
  fire(findByKey(link, "open"))
  await settle()
  assert.equal(textOf(findByKey(p.render(), "detail-title")), "Ship it")
}))

test("a linked chat shows its live title and follows a rename", () => withDetail({}, async (p) => {
  let tree = await p.show(p.fx.task)
  assert.equal(textOf(findByKey(findByKey(tree, "session:local:ses_linked"), "title")), "Spec chat", "the stored title until the host knows the chat")
  p.titles.ses_linked = "Spec chat (renamed)"
  p.sessionsChanged.Fire({ id: "ses_linked", title: "Spec chat (renamed)" })
  tree = p.render()
  assert.equal(textOf(findByKey(findByKey(tree, "session:local:ses_linked"), "title")), "Spec chat (renamed)")
}))
