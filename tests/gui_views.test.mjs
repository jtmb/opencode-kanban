// OpenCode 2.6 migration, plan item K4: the board, list and timeline views of the Psychoscript GUI (plugins/kanban/gui).
// Part 1 unit-tests the host-free board session (gui/lib/session.js) and RPC wrapper (gui/lib/rpc.js) with fakes.
// Part 2 loads gui/ through the vendored host stub (tests/psychoscript-host.cjs) with a fake server whose `read` and
// `mutate` apply real board changes from the compiled core, and drives the views through their node trees: the
// handlers the host would call (onPress, onDrop, onKey, onSubmit, onChange) and the services it would answer
// (Server.RpcAsync, Server.OnEvent, Menu.OpenAsync, Dialog.ConfirmAsync, Toast). No Desktop, server or network.
// Run: node --test tests/gui_views.test.mjs   (bun test runs it too)
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)
const { createHost, findAll, findByKey, fire, textOf } = require("./psychoscript-host.cjs")
const gui = join(dirname(fileURLToPath(import.meta.url)), "..", "gui")
const core = require(join(gui, "lib", "core.js"))
const { createRpc, errorText } = require(join(gui, "lib", "rpc.js"))
const { CATCH_UP_SECONDS, CATCH_UP_TIMEOUT_SECONDS, createBoardSession } = require(join(gui, "lib", "session.js"))

const settle = async (rounds = 12) => { for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve)) }

// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────────────────

let ids = 0
const fixedEnv = () => ({ now: () => "2026-12-10T10:00:00.000Z", id: () => `fx${++ids}`, actor: "tester" })

/** Todo: "Write the spec" (high, Ana, due, time, one subtask) and "Review the draft" (low); In Progress: "Ship it"
 *  (critical, dated); Done: "Old work". */
function fixture() {
  const env = fixedEnv()
  let board = core.emptyBoard()
  const add = (input) => {
    const result = core.createCard(board, input, env)
    board = result.board
    return result.card
  }
  const spec = add({ title: "Write the spec", columnId: "todo", priority: "high", assignee: "Ana", dueDate: "2026-12-20", estimateMinutes: 60 })
  const review = add({ title: "Review the draft", columnId: "todo", priority: "low" })
  const ship = add({ title: "Ship it", columnId: "in_progress", priority: "critical", startDate: "2026-12-15", dueDate: "2026-12-19" })
  const old = add({ title: "Old work", columnId: "done" })
  const child = add({ title: "Write the spec - outline", columnId: "todo", parentId: spec.id, issueType: "subtask" })
  return { board, spec, review, ship, old, child }
}

/** A KanbanRpc server double: `read` and `mutate` over one board document with the server's version guard. */
function fakeServer(board, options = {}) {
  // `options.doc`: the stored document text as it is, such as one that does not decode.
  let doc = options.doc !== undefined ? options.doc : core.encodeBoard(board)
  let version = 1
  const calls = []
  const listeners = []
  const env = core.defaultEnv("tester")
  const fail = options.fail || {}
  const apply = (current, change) => {
    switch (change.kind) {
      case "create": return core.createCard(current, change.input, env).board
      case "update": return core.updateCard(current, change.id, change.patch, env)
      case "delete": return core.deleteCard(current, change.id)
      case "move": return core.moveCard(current, change.id, change.columnId, change.index, env)
      case "bulk": {
        let next = change.columnId ? core.bulkMove(current, change.ids, change.columnId, env) : current
        const patch = {}
        if (change.priority !== undefined) patch.priority = change.priority
        if (change.assignee !== undefined) patch.assignee = change.assignee
        return Object.keys(patch).length ? core.bulkSet(next, change.ids, patch, env) : next
      }
      case "undo": return core.decodeBoard(change.doc).board
      default: throw new Error(`fake server: no ${change.kind}`)
    }
  }
  const answer = (output) => ({ ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) })
  const refuse = (message) => ({ ok: false, status: 400, json: { _tag: "RpcError", type: "board_error", message }, text: "" })
  return {
    calls,
    get version() { return version },
    board: () => core.decodeBoard(doc).board,
    /** Another client saved a change: bump the document and announce it. */
    replace(next, announce = true) {
      doc = core.encodeBoard(next)
      version++
      if (announce) for (const listener of listeners) listener({ type: "rpc.opencode-kanban.server.changed", data: { projectID: "proj-1", version }, serverId: "local" })
    },
    emit(data) { for (const listener of listeners) listener({ type: "rpc.opencode-kanban.server.changed", data, serverId: "local" }) },
    async RpcAsync(rpcId, method, input, opts) {
      // No Swarm in this window: its server half does not answer (the board's Swarm-absent behaviour).
      if (rpcId !== "opencode-kanban.server") return { ok: false, status: 404, json: null }
      calls.push({ rpcId, method, input, opts })
      if (method === "mutate" && typeof options.holdMutate === "function") await options.holdMutate(input)
      if (typeof fail[method] === "string") return refuse(fail[method])
      if (method === "read") {
        const captured = { projectID: options.readProjectID || "proj-1", doc, version }
        if (typeof options.holdRead === "function") await options.holdRead(input)
        return answer(captured)
      }
      if (method === "mutate") {
        if (input.op.version !== version) return refuse("The board changed since it was read.")
        doc = core.encodeBoard(apply(core.decodeBoard(doc).board, input.op.change))
        version++
        return answer({ doc, version })
      }
      return refuse(`fake server: no method ${method}`)
    },
    OnEvent(prefix) {
      return { Connect(callback) { listeners.push((event) => { if (event.type.startsWith(prefix)) callback(event) }); return { Connected: true, Disconnect() {} } } }
    },
    IsLocal: () => true,
  }
}

// ── Part 1: rpc.js and session.js ────────────────────────────────────────────────────────────────────────

test("rpc: unwraps { output }, passes the directory and timeout, and names the server's reason on failure", async () => {
  const seen = []
  const replies = [
    { ok: true, status: 200, json: { output: { projectID: "p", doc: null } }, text: "" },
    { ok: false, status: 400, json: { _tag: "RpcError", type: "board_error", message: "That session is not this project." }, text: "" },
    { ok: false, status: 0, error: "connection refused", text: "" },
    { ok: false, status: 503, text: "" },
  ]
  const call = createRpc({ RpcAsync: async (...args) => { seen.push(args); return replies.shift() } })
  assert.deepEqual(await call("read", { sessionID: "s" }, { directory: "/d", timeout: 60 }), { projectID: "p", doc: null })
  assert.deepEqual(seen[0], ["opencode-kanban.server", "read", { sessionID: "s" }, { directory: "/d", timeout: 60 }])
  await assert.rejects(call("mutate", {}), (error) => errorText(error) === "board_error: That session is not this project.")
  await assert.rejects(call("read", {}), (error) => error.message === "connection refused" && error.status === 0)
  await assert.rejects(call("read", {}), (error) => error.message === "The board server answered 503.")
})

function sessionHarness(options = {}) {
  const { board } = fixture()
  const server = fakeServer(board, options)
  const timers = []
  const toasts = []
  const accepted = []
  let active = true
  let redraws = 0
  const session = createBoardSession({
    sessionId: "ses_1",
    directory: "/work/app",
    call: createRpc(server),
    actor: "tester",
    schedule: (seconds, run) => { const timer = { seconds, run, cancelled: false, cancel() { this.cancelled = true } }; timers.push(timer); return timer },
    isActive: () => active,
    toast: {
      show: (spec) => toasts.push(spec),
      success: (title) => toasts.push({ variant: "success", title }),
      error: (title, description) => toasts.push({ variant: "error", title, description }),
    },
    changed: () => { redraws++ },
    onAccept: (next, before) => accepted.push({ cards: next.cards.length, before: before ? before.cards.length : undefined }),
  })
  return { session, server, timers, toasts, accepted, setActive: (value) => { active = value }, redraws: () => redraws }
}

test("panel: 100 change events share one in-flight read and a single catch-up; no history retained", async () => {
  const calls = []
  let release
  const session = createBoardSession({
    panel: true, sessionId: "s", call: async (method, input) => {
      calls.push(input)
      const version = calls.length === 1 ? 1 : calls.length === 2 ? 2 : 101
      if (version === 2) await new Promise(resolve => { release = resolve })
      return { projectID: "p", version, doc: core.encodeBoard(core.emptyBoard()), commentCounts: '[["x",7]]' }
    },
  })
  await session.start()
  for (let version = 2; version <= 101; version++) session.onEvent({ projectID: "p", version })
  assert.equal(calls.length, 2)
  release()
  await settle()
  assert.deepEqual(calls.map(input => input.known), [0, 1, 2])
  assert.equal(session.version(), 101)
  assert.equal(session.board().commentCounts.get("x"), 7)
  await assert.rejects(session.fullBoard(), /Board changed/)
})

test("session: the first read names the chat and its directory, decodes the board and arms the catch-up read", async () => {
  const h = sessionHarness()
  assert.equal(h.session.ready(), false)
  await h.session.start()
  assert.deepEqual(h.server.calls.map((c) => [c.method, c.input, c.opts]), [["read", { sessionID: "ses_1" }, { directory: "/work/app" }]])
  assert.equal(h.session.ready(), true)
  assert.equal(h.session.error(), undefined)
  assert.equal(h.session.projectID(), "proj-1")
  assert.equal(h.session.version(), 1)
  assert.equal(h.session.board().cards.length, 5)
  assert.deepEqual(h.accepted, [{ cards: 5, before: undefined }])
  assert.equal(h.timers.length, 1)
  assert.equal(h.timers[0].seconds, CATCH_UP_SECONDS)
  assert.ok(h.redraws() > 0)
})

test("session: a changed event reads again only for a newer version of its own project; early events wait", async () => {
  const h = sessionHarness()
  // An event before the project is known is kept, then read once the first answer names the project.
  h.session.onEvent({ projectID: "proj-1", version: 5 })
  await h.session.start()
  assert.deepEqual(h.server.calls.map((c) => c.method), ["read", "read"])
  h.session.onEvent({ projectID: "other", version: 99 })
  h.session.onEvent({ projectID: "proj-1", version: 1 })
  h.session.onEvent({ projectID: "proj-1" })
  await settle()
  assert.equal(h.server.calls.length, 2, "foreign, stale and malformed events do not read")
  const next = core.moveCard(h.session.board(), h.session.board().cards[0].id, "review", 0, fixedEnv())
  h.server.replace(next, false)
  h.session.onEvent({ projectID: "proj-1", version: h.server.version })
  await settle()
  assert.equal(h.server.calls.length, 3)
  assert.equal(h.session.version(), 2)
  assert.equal(h.session.board().cards.find((c) => c.columnId === "review").title, "Write the spec")
})

test("session: commit sends the loaded version and actor, applies the saved board, and Undo restores it once", async () => {
  const h = sessionHarness()
  await h.session.start()
  const card = h.session.board().cards.find((c) => c.title === "Review the draft")
  const before = h.session.board()
  const saved = await h.session.commit({ kind: "move", id: card.id, columnId: "review", index: 0 }, { undo: "Moved to Review" })
  assert.equal(core.getCard(saved, card.id).columnId, "review")
  const mutate = h.server.calls.find((c) => c.method === "mutate")
  assert.deepEqual(mutate.input, { sessionID: "ses_1", op: { version: 1, actor: "tester", change: { kind: "move", id: card.id, columnId: "review", index: 0 } } })
  assert.deepEqual(mutate.opts, { directory: "/work/app" })
  assert.equal(h.session.version(), 2)
  assert.equal(core.getCard(h.session.board(), card.id).columnId, "review")
  const toast = h.toasts.at(-1)
  assert.equal(toast.title, "Moved to Review")
  assert.deepEqual(toast.actions.map((a) => a.label), ["Undo"])
  toast.actions[0].run()
  await settle()
  assert.equal(h.server.calls.at(-1).input.op.change.kind, "undo")
  assert.deepEqual(core.decodeBoard(h.server.calls.at(-1).input.op.change.doc).board, before, "Undo sends the board as it was")
  assert.equal(core.getCard(h.session.board(), card.id).columnId, "todo")
  assert.equal(h.toasts.at(-1).title, "Undone")
  // The same Undo again is refused: the board changed since that edit.
  toast.actions[0].run()
  await settle()
  assert.deepEqual(h.toasts.at(-1), { variant: "error", title: "Cannot undo", description: "The board changed since this edit." })
})

// The live panel stopped with "Execution exceeded its memory limit of 67108864 bytes" (owner, 2026-12-19): the window
// script has 64 MB, the project's board document was 7 MB, and the session kept its text beside the decoded board,
// every Undo toast another whole document, and one copy of all that per chat.
test("session: a readable board keeps no copy of its document text; an unreadable one keeps it for Export raw JSON", async () => {
  const h = sessionHarness()
  await h.session.start()
  assert.equal(h.session.ready(), true)
  assert.equal(h.session.raw(), "", "a board that decodes keeps only the decoded board")
  assert.equal(h.session.version(), 1)
  const broken = sessionHarness({ doc: "{ not json" })
  await broken.session.start()
  assert.match(broken.session.error(), /not valid JSON/)
  assert.equal(broken.session.raw(), "{ not json", "the unreadable text stays for export")
})

test("session: only the newest edit keeps an undo document; an older toast's Undo says the board changed", async () => {
  const h = sessionHarness()
  await h.session.start()
  const card = h.session.board().cards.find((c) => c.title === "Review the draft")
  await h.session.commit({ kind: "move", id: card.id, columnId: "review", index: 0 }, { undo: "Moved to Review" })
  const first = h.toasts.at(-1)
  await h.session.commit({ kind: "move", id: card.id, columnId: "done", index: 0 }, { undo: "Moved to Done" })
  const second = h.toasts.at(-1)
  const sent = h.server.calls.length
  first.actions[0].run()
  await settle()
  assert.equal(h.server.calls.length, sent, "the older Undo sends nothing")
  assert.deepEqual(h.toasts.at(-1), { variant: "error", title: "Cannot undo", description: "The board changed since this edit." })
  second.actions[0].run()
  await settle()
  assert.equal(h.server.calls.at(-1).input.op.change.kind, "undo")
  assert.equal(core.getCard(h.session.board(), card.id).columnId, "review", "the newest Undo restores the board before it")
  // A change saved elsewhere moves the board past the edit: its undo document is dropped at once.
  await h.session.commit({ kind: "move", id: card.id, columnId: "todo", index: 0 }, { undo: "Moved to Todo" })
  const third = h.toasts.at(-1)
  h.server.replace(core.moveCard(h.server.board(), card.id, "done", 0, core.defaultEnv("other")), false)
  h.session.onEvent({ projectID: "proj-1", version: h.server.version })
  await settle()
  assert.equal(core.getCard(h.session.board(), card.id).columnId, "done", "the other client's change was read")
  const before = h.server.calls.length
  third.actions[0].run()
  await settle()
  assert.equal(h.server.calls.length, before, "an Undo past another client's change sends nothing")
})

test("session: use() names the chat that calls through a shared board", async () => {
  const h = sessionHarness()
  await h.session.start()
  h.session.use("ses_2")
  assert.equal(h.session.sessionId, "ses_2")
  const card = h.session.board().cards[0]
  await h.session.commit({ kind: "move", id: card.id, columnId: "review", index: 0 })
  assert.equal(h.server.calls.at(-1).input.sessionID, "ses_2")
  h.session.use("")
  assert.equal(h.session.sessionId, "ses_2", "an empty id is ignored")
})

test("session: commits run one at a time, each on the version the previous one saved", async () => {
  const h = sessionHarness()
  await h.session.start()
  const [a, b] = h.session.board().cards
  const first = h.session.commit({ kind: "update", id: a.id, patch: { assignee: "Bo" } }, { success: "Saved" })
  const second = h.session.commit({ kind: "update", id: b.id, patch: { assignee: "Cy" } }, { success: "Saved", quiet: true })
  await Promise.all([first, second])
  assert.deepEqual(h.server.calls.filter((c) => c.method === "mutate").map((c) => c.input.op.version), [1, 2])
  assert.deepEqual(h.toasts.filter((t) => t.title === "Saved").length, 1, "a quiet success shows no toast")
})

test("session: a slow catch-up reply never overwrites a newer board", async () => {
  let release
  let hold = false
  const h = sessionHarness({ holdRead: async () => { if (hold) await new Promise((resolve) => { release = resolve }) } })
  await h.session.start()
  hold = true
  const catchUp = h.timers[0].run()
  await settle(2)
  const card = h.session.board().cards[0]
  await h.session.commit({ kind: "update", id: card.id, patch: { title: "Newer title" } }, { success: "Saved" })
  assert.equal(h.session.version(), 2)
  hold = false
  release()
  await catchUp
  assert.equal(h.session.version(), 2, "the stale catch-up reply is ignored")
  assert.equal(core.getCard(h.session.board(), card.id).title, "Newer title")
  assert.equal(h.session.error(), undefined)
})

test("session: a background read failure keeps the working board; a later catch-up clears a transient event-read error", async () => {
  const fail = {}
  const h = sessionHarness({ fail })
  await h.session.start()
  fail.read = "down"
  await h.timers[0].run()
  assert.equal(h.session.error(), undefined, "a silent catch-up failure replaces nothing")
  assert.equal(h.session.board().cards.length, 5)
  h.session.onEvent({ projectID: "proj-1", version: 9 })
  await settle()
  assert.match(h.session.error(), /down/, "an event-driven read still reports its failure")
  fail.read = undefined
  await h.timers.at(-1).run()
  assert.equal(h.session.error(), undefined, "the next successful catch-up clears the error")
  assert.equal(h.session.board().cards.length, 5)
})

test("session: a reply for another project from a catch-up or event read is ignored", async () => {
  const options = {}
  const h = sessionHarness(options)
  await h.session.start()
  options.readProjectID = "other-project"
  h.session.onEvent({ projectID: "proj-1", version: 5 })
  await settle()
  assert.equal(h.session.board().cards.length, 5)
  assert.equal(h.session.version(), 1)
  assert.equal(h.session.error(), undefined)
  options.readProjectID = undefined
})

test("session: a refused save shows the reason and reads the board again", async () => {
  const h = sessionHarness({ fail: { mutate: "The board changed since it was read." } })
  await h.session.start()
  const result = await h.session.commit({ kind: "delete", id: h.session.board().cards[0].id }, { undo: "Card deleted" })
  assert.equal(result, undefined)
  assert.deepEqual(h.toasts.at(-1), { variant: "error", title: "Could not save the board", description: "board_error: The board changed since it was read." })
  assert.equal(h.server.calls.at(-1).method, "read")
  assert.equal(h.session.board().cards.length, 5)
})

test("session: move, update and bulk edits show at once with a saving mark before the server answers", async () => {
  const gates = []
  const h = sessionHarness({ holdMutate: () => new Promise((resolve) => gates.push(resolve)) })
  await h.session.start()
  const card = h.session.board().cards.find((c) => c.title === "Write the spec")
  const other = h.session.board().cards.find((c) => c.title === "Review the draft")
  // Card 11 (legacy 5154): the move shows on the board at once, dimmed as saving until the server confirms it.
  const moving = h.session.commit({ kind: "move", id: card.id, columnId: "review", index: 0 }, { undo: "Moved to Review" })
  assert.equal(core.getCard(h.session.board(), card.id).columnId, "review", "shown before the server answers")
  assert.equal(h.session.saving(card.id), true)
  const updating = h.session.commit({ kind: "update", id: card.id, patch: { assignee: "Bo" } }, { success: "Saved" })
  assert.equal(core.getCard(h.session.board(), card.id).assignee, "Bo")
  const bulking = h.session.commit({ kind: "bulk", ids: [other.id], priority: "high" }, { success: "Bulk updated" })
  assert.equal(core.getCard(h.session.board(), other.id).priority, "high")
  assert.equal(h.session.saving(other.id), true)
  // Two quick moves keep their order (legacy 5225): the second applies after the first, as the queue sends them.
  const reordering = h.session.commit({ kind: "move", id: other.id, columnId: "done", index: 0 })
  assert.equal(core.getCard(h.session.board(), other.id).columnId, "done")
  await settle(2)
  assert.equal(gates.length, 1, "commits run one at a time")
  for (let i = 0; i < 4; i++) {
    while (!gates[i]) await settle(1)
    gates[i]()
    await settle()
  }
  await Promise.all([moving, updating, bulking, reordering])
  assert.equal(core.getCard(h.session.board(), card.id).columnId, "review")
  assert.equal(core.getCard(h.session.board(), card.id).assignee, "Bo")
  assert.equal(core.getCard(h.session.board(), other.id).columnId, "done")
  assert.equal(h.session.saving(card.id), false)
  assert.equal(h.session.saving(other.id), false)
  assert.equal(h.server.calls.filter((c) => c.method === "mutate").length, 4)
})

test("session: a refused in-place edit rolls back, clears saving and names the HTTP refusal as a sentence", async () => {
  const { board, spec } = fixture()
  const doc = core.encodeBoard(board)
  const toasts = []
  let released
  const gate = new Promise((resolve) => { released = resolve })
  const session = createBoardSession({
    sessionId: "ses_1",
    directory: "/work/app",
    call: async (method) => {
      if (method === "read") return { projectID: "proj-1", version: 1, doc }
      await gate
      const error = new Error("The board server answered 503.")
      error.status = 503
      throw error
    },
    toast: {
      show: (spec) => toasts.push(spec),
      success: (title) => toasts.push({ variant: "success", title }),
      error: (title, description) => toasts.push({ variant: "error", title, description }),
    },
  })
  await session.start()
  const card = core.getCard(board, spec.id)
  const pending = session.commit({ kind: "update", id: card.id, patch: { title: "Changed" } }, { success: "Saved" })
  assert.equal(core.getCard(session.board(), card.id).title, "Changed")
  assert.equal(session.saving(card.id), true)
  released()
  await pending
  await settle()
  assert.equal(core.getCard(session.board(), card.id).title, card.title, "the board shows what was last saved")
  assert.equal(session.saving(card.id), false)
  assert.deepEqual(toasts.at(-1), {
    variant: "error",
    title: "Could not save the board",
    description: "The server refused the change (HTTP 503). The board shows what was last saved.",
  })
})

test("session: a failed first read is an error the panel can retry; nothing is committed meanwhile", async () => {
  const h = sessionHarness({ fail: { read: "Session ses_1 does not belong to the RPC destination project." } })
  await h.session.start()
  assert.equal(h.session.ready(), true)
  assert.match(h.session.error(), /^Board unavailable: the board server refused this chat's project "app" \(\/work\/app\)/)
  assert.equal(h.timers.length, 0, "no catch-up read without a board")
  assert.equal(await h.session.commit({ kind: "delete", id: "x" }), undefined)
  assert.deepEqual(h.toasts.at(-1), { variant: "error", title: "The board is not available yet", description: undefined })
})

test("session: the catch-up read waits while hidden, has its own deadline, stays silent on failure, and stops on dispose", async () => {
  const h = sessionHarness()
  await h.session.start()
  h.setActive(false)
  await h.timers[0].run()
  assert.equal(h.server.calls.length, 1, "a hidden panel does not read")
  assert.equal(h.timers.length, 2, "but keeps its timer")
  h.setActive(true)
  await h.timers[1].run()
  assert.deepEqual(h.server.calls.at(-1).opts, { directory: "/work/app", timeout: CATCH_UP_TIMEOUT_SECONDS })
  h.server.calls.length = 0
  const failing = sessionHarness({ fail: { read: "down" } })
  await failing.session.start()
  assert.ok(failing.session.error())
  h.session.dispose()
  assert.equal(h.timers.at(-1).cancelled, true)
  h.session.onEvent({ projectID: "proj-1", version: 50 })
  await settle()
  assert.equal(h.server.calls.length, 0, "a disposed session never reads")
})

// ── Part 2: the panel through the host stub ──────────────────────────────────────────────────────────────

const PROPS = Object.freeze({ sessionId: "ses_fixture", directory: "/work/app", active: true, placement: "side", width: 900, height: 800 })

async function openPanel(options = {}) {
  const fx = fixture()
  const server = fakeServer(options.board || fx.board, options)
  const menus = []
  const confirms = []
  const control = { pick: () => null, confirm: true }
  const host = createHost({
    root: gui,
    fixedNow: options.fixedNow,
    // The 2.6 engine's library level is unconfirmed until M0.1: the views run with ES2020+ built-ins removed.
    library: "es2019",
    options: { user: "tester" },
    services: Object.assign({
      Server: server,
      Menu: { OpenAsync: async (spec) => { menus.push(spec); return control.pick(spec) } },
      Dialog: { ConfirmAsync: async (spec) => { confirms.push(spec); return control.confirm } },
    }, options.services || {}),
  })
  await host.startWindow()
  const panel = host.find("AddPanel", "main")
  const render = (over) => host.render(panel, Object.assign({}, PROPS, over || {}))
  const first = render()
  await settle()
  return { fx, host, server, menus, confirms, control, render, first, mutations: () => server.calls.filter((c) => c.method === "mutate") }
}

async function withPanel(options, run) {
  const panel = await openPanel(options)
  try {
    await run(panel)
  } finally {
    panel.host.dispose()
  }
}

const cardTitles = (tree) => findAll(tree, (n) => n.type === "frame" && /^card:/.test(n.key || "")).map((n) => textOf(findByKey(n, "title")))

test("panel: shows Loading board first, then the board of the chat's project with every column and card", () => withPanel({ fixedNow: new Date(2026, 11, 20, 12).getTime() }, async (p) => {
  assert.match(textOf(p.first), /Loading board/)
  // The header's sync control also reads `syncStatus` once (K6); the board itself is one `read`.
  assert.deepEqual(p.server.calls.map((c) => [c.method, c.input, c.opts]), [["read", { sessionID: "ses_fixture", panel: true, known: 0 }, { directory: "/work/app" }], ["syncStatus", { sessionID: "ses_fixture" }, { directory: "/work/app" }]])
  const tree = p.render()
  assert.ok(textOf(findByKey(tree, "heading")), "the header names the board")
  assert.equal(findByKey(tree, "meta").props.label, "app")
  const columns = findAll(tree, (n) => n.type === "dropZone" && /^column:all:/.test(n.key))
  assert.deepEqual(columns.map((n) => n.key), ["column:all:todo", "column:all:in_progress", "column:all:review", "column:all:done"])
  assert.deepEqual(columns.map((n) => textOf(findByKey(n, "name"))), ["Todo", "In Progress", "Review", "Done"])
  // Column counts include subtasks; In Progress shows its WIP limit.
  assert.equal(findByKey(columns[0], "wip").props.label, "3 cards")
  assert.equal(findByKey(columns[1], "wip").props.label, "1 of 5 cards")
  // The subtask is listed under its parent, not as a card of its own.
  assert.deepEqual(cardTitles(tree), ["Write the spec", "Review the draft", "Ship it", "Old work"])
  assert.equal(textOf(findByKey(columns[2], "empty")), "No cards shown here.")
  const spec = findByKey(tree, `card:${p.fx.spec.id}`)
  assert.equal(spec.props.label, "Write the spec. High. Task.")
  assert.deepEqual(spec.props.keys, ["Enter", "alt+ArrowUp", "alt+ArrowDown", "alt+ArrowLeft", "alt+ArrowRight"])
  const meta = findByKey(spec, "meta")
  assert.match(textOf(meta), /High Task Due Dec 20/)
  assert.equal(findByKey(meta, "assignee").props.label, "Assigned to Ana")
  assert.equal(findByKey(meta, "time").type, "progressCircle")
  assert.match(textOf(findByKey(spec, `subtasks:${p.fx.spec.id}`)), /Subtasks 0\/1 .*outline/)
  assert.deepEqual(p.host.view.memos.map((memo) => memo.key), ["kanban"])
}))

// Swarm's optional contract (plugins/swarm/docs/CONTRACT.md, version 2) in its live form with function operations.
function swarmServices(extra) {
  const tracked = []
  const value = Object.assign({
    version: 2, signal: "live", ops: "functions", at: 1,
    nodes: [{ id: "local", name: "This computer", local: true }, { id: "opencode-swarm:lab", name: "Lab", local: false }],
    projects: [
      { node: "local", nodeName: "This computer", id: "prj_app", name: "app", worktree: "/work/app" },
      { node: "opencode-swarm:lab", nodeName: "Lab", id: "prj_api", name: "api", worktree: "/srv/api" },
    ],
    sessions: [{ server: "opencode-swarm:lab", sessionID: "ses_remote", state: "needs-input" }],
    executor: {},
    refreshProjects: async () => [],
    track: (server, id, label) => { tracked.push([server, id, label]); return true },
  }, extra)
  const listed = []
  return {
    tracked,
    listed,
    services: {
      Contracts: { Use: () => ({ State: () => "active", Get: () => value, Generation: () => 1, Changed: { Connect: () => ({ Disconnect() {} }) } }) },
      Sessions: {
        Routed: () => null,
        Get: () => null,
        List: (opts) => {
          listed.push(opts)
          return opts.server === "opencode-swarm:lab" && opts.directory === "/srv/api"
            ? [{ id: "ses_old", serverId: opts.server, directory: "/srv/api", projectId: "prj_api", updated: 1 }, { id: "ses_api", serverId: opts.server, directory: "/srv/api", projectId: "prj_api", updated: 5 }, { id: "ses_child", parentId: "ses_api", directory: "/srv/api", projectId: "prj_api", updated: 9 }]
            : []
        },
      },
    },
  }
}

// Owner, 2026-12-24: "ui gets broken in kanban when the sidepanel is smaller (text overlaps eachother)".
test("panel: in a narrow panel the name shortens instead of running under the actions", () => {
  const swarm = swarmServices()
  return withPanel({ services: swarm.services }, async (p) => {
    for (const width of [256, 339, 340, 399, 400, 700]) {
      const tree = p.render({ width })
      const header = findByKey(tree, "header"), toolbar = findByKey(tree, "toolbar")
      // One box that may not shrink keeps its full width, and everything in it is drawn over the actions.
      for (const key of ["project-menu", "meta", "name"]) assert.equal(findByKey(header, key).props.shrink, true, `${key} shrinks at ${width}`)
      for (const key of ["project-menu", "meta"]) assert.equal(findByKey(header, key).props.minW, 0, `${key} at ${width}`)
      assert.equal(findByKey(header, "name").props.truncate, true)
      assert.equal(!!findByKey(header, "where"), width >= 400, `the machine at ${width}`)
      const create = findByKey(header, "new-card")
      assert.equal(create.type, width < 340 ? "iconButton" : "button")
      assert.equal(create.props.variant, "contrast")
      if (width < 340) assert.ok(create.props.help === "New card" && create.props.label === "New card")
      assert.equal(!!findByKey(toolbar, "tools").props.pin, width >= 340, `the tools leave the tabs' row at ${width}`)
      for (const key of ["sync", "inbox", "more"]) assert.ok(findByKey(header, key), `${key} at ${width}`)
      for (const key of ["views", "search-toggle", "filter", "view-options"]) assert.ok(findByKey(toolbar, key), `${key} at ${width}`)
    }
  })
})

// Owner, 2026-12-22: "simplify it, make it look good ... and dont remove functionality".
test("panel: two rows at every width, one style of control, and every function still reachable", () => {
  const swarm = swarmServices()
  return withPanel({ services: swarm.services }, async (p) => {
    for (const width of [340, 420, 590, 700, 1200]) {
      const tree = p.render({ width })
      const header = findByKey(tree, "header"), toolbar = findByKey(tree, "toolbar")
      assert.equal(findByKey(header, "header-content").type, "row", "the header is one row")
      assert.ok(findByKey(toolbar, "views").props.w === "full" && findByKey(toolbar, "tools").props.pin, "the tools sit on the tab strip's own row")
      for (const row of [findByKey(header, "header-content"), findByKey(header, "header-actions"), toolbar, findByKey(toolbar, "controls")])
        assert.notEqual(row.props.wrap, true, "a row is never allowed to wrap (that it fits is checked in the captures)")
      // One filled button; every other control is a small muted icon button that names itself on hover.
      assert.deepEqual(findAll(tree, (n) => n.type === "button" && n.props.variant === "contrast").map((n) => n.key), ["new-card"])
      for (const area of [header, toolbar]) {
        assert.deepEqual(findAll(area, (n) => n.type === "button" || n.type === "select").map((n) => n.key).filter((key) => key !== "new-card"), [])
        for (const icon of findAll(area, (n) => n.type === "iconButton")) {
          assert.equal(icon.props.size, "small", icon.key)
          assert.equal(icon.props.variant, "ghost-muted", icon.key)
          assert.ok(icon.props.help && icon.props.label, `${icon.key} names itself`)
        }
      }
      for (const key of ["project-menu", "sync", "inbox", "more", "new-card"]) assert.ok(findByKey(header, key), `${key} at ${width}`)
      for (const key of ["views", "filter", "view-options"]) assert.ok(findByKey(toolbar, key), `${key} at ${width}`)
      assert.equal(findByKey(toolbar, "views").props.items.at(-1).label, width < 400 ? "All" : "All boards")
      assert.ok(findByKey(toolbar, width < 740 ? "search-toggle" : "search"))
    }
    const menuOf = async (key) => {
      p.control.pick = () => null
      fire(findByKey(p.render(), key))
      await settle()
      return p.menus.at(-1).items.filter((i) => i.id).map((i) => i.title)
    }
    assert.deepEqual(await menuOf("more"), ["Find card", "Hooks", "Board settings"])
    assert.equal(p.menus.at(-1).items[0].keybind, "opencode-kanban.find", "the shortcut shows beside its name")
    const view = await menuOf("view-options")
    assert.deepEqual(view, [...Object.values(core.SWIMLANE_LABEL), "Compact cards", "Bulk edit"])
    assert.ok((await menuOf("filter")).includes("Show subtasks"))
  })
})

test("panel: in a narrow panel the search opens in place of the views, and closing it clears it", () => withPanel({}, async (p) => {
  const at = () => p.render({ width: 500 })
  assert.equal(findByKey(at(), "search"), undefined)
  fire(findByKey(at(), "search-toggle"))
  let tree = at()
  assert.ok(findByKey(tree, "search"))
  assert.equal(findByKey(tree, "views"), undefined)
  assert.equal(findByKey(tree, "search-toggle").props.help, "Close search")
  findByKey(tree, "search").props.editor.SetText("old")
  assert.deepEqual(cardTitles(at()), ["Old work"])
  fire(findByKey(at(), "search-toggle"))
  tree = at()
  assert.ok(findByKey(tree, "views"))
  assert.ok(cardTitles(tree).length > 1, "no hidden search goes on filtering the board")
  // Escape closes it too, and words typed in a wide panel stay visible in a narrow one.
  findByKey(p.render({ width: 1200 }), "search").props.editor.SetText("old")
  assert.ok(findByKey(at(), "search"))
  findByKey(at(), "search").props.editor.KeyPressed.Fire("Escape")
  assert.equal(findByKey(at(), "search"), undefined)
}))

test("panel: leaving the board ends bulk edit, which only the board can show", () => withPanel({}, async (p) => {
  await setView(p, "bulk")
  assert.ok(findByKey(p.render(), "bulk-done"))
  fire(findByKey(p.render(), "views"), "onChange", { value: "list" })
  p.render()
  fire(findByKey(p.render(), "views"), "onChange", { value: "board" })
  assert.equal(findByKey(p.render(), "bulk-done"), undefined)
  await setView(p, "bulk")
  fire(findByKey(p.render(), "bulk-priority"), "onChange", { value: "high" })
  fire(findByKey(p.render(), "bulk-done"))
  assert.equal(findByKey(p.render(), "bulk-done"), undefined, "Done ends it")
  await setView(p, "bulk")
  assert.equal(findByKey(p.render(), "bulk-priority").props.value || undefined, undefined, "the next bulk edit starts empty")
}))

test("board: a stacked column with no cards takes one line and says why", () => withPanel({ board: core.emptyBoard() }, async (p) => {
  const column = findByKey(findByKey(p.render({ width: 420 }), "column:all:todo"), "column")
  assert.equal(column.children.filter(Boolean).length, 1, "the header line only")
  assert.equal(column.props.minH, 0)
  assert.equal(textOf(findByKey(column, "empty")), "Empty")
  assert.ok(findByKey(column, "add"), "a card can still be added")
}))

/** Picks one entry of the View options menu. */
async function setView(p, id) {
  p.control.pick = () => id
  fire(findByKey(p.render(), "view-options"))
  await settle()
}

test("swarm absent: no Project menu and no All boards tab, as before", () => withPanel({}, async (p) => {
  const tree = p.render()
  assert.equal(findByKey(tree, "project-menu"), undefined)
  assert.deepEqual(findByKey(tree, "views").props.items.map((i) => i.id), ["board", "list", "timeline"])
}))

test("swarm: the Project menu lists each machine's projects and opens another machine's board through its newest chat", () => {
  const swarm = swarmServices()
  return withPanel({ services: swarm.services }, async (p) => {
    let tree = p.render()
    const menu = findByKey(tree, "project-menu")
    assert.ok(menu, "the header has the Project menu while Swarm is in use")
    // The board's name is the project switcher.
    assert.match(menu.props.help, / — switch project$/, "the hover text carries the full name, which a narrow panel shortens")
    assert.equal(findByKey(tree, "meta").props.label, "This computer · app")
    assert.deepEqual(findByKey(tree, "views").props.items.map((i) => i.id), ["board", "list", "timeline", "all"])
    p.control.pick = (spec) => spec.items.find((i) => i.title === "api — /srv/api").id
    fire(menu, "onPress")
    await settle()
    const spec = p.menus[p.menus.length - 1]
    assert.deepEqual(spec.items.map((i) => i.kind === "group" ? `[${i.title}]` : i.title), [
      "Back to this chat's project", "Pin this board for app", "Refresh projects",
      "[This computer]", "app — /work/app", "[Lab]", "api — /srv/api",
    ])
    // Menu.OpenAsync items take `enabled` (as the card and filter menus); `disabled` left them looking available.
    assert.equal(spec.items[0].enabled, false, "already on this chat's project")
    assert.equal(spec.items[1].enabled, false, "nothing to pin while this chat's own board shows")
    assert.equal(spec.items[2].enabled, true)
    assert.ok(spec.items.every((i) => !("disabled" in i)))
    p.render()
    await settle()
    const read = p.server.calls.filter((c) => c.method === "read").pop()
    assert.deepEqual([read.input, read.opts], [{ sessionID: "ses_api", panel: true, known: 0 }, { directory: "/srv/api", server: "opencode-swarm:lab" }], "the newest top-level chat of that project, on that machine")
    tree = p.render()
    assert.equal(findByKey(tree, "meta").props.label, "Lab · api")
    // Pin it, then go back to this chat's project.
    p.control.pick = () => "pin"
    fire(findByKey(tree, "project-menu"), "onPress")
    await settle()
    tree = p.render()
    assert.equal(findByKey(tree, "meta").props.label, "Lab · api · pinned")
    p.control.pick = () => "back"
    fire(findByKey(tree, "project-menu"), "onPress")
    await settle()
    assert.equal(findByKey(p.render(), "meta").props.label, "This computer · app")
  })
})

test("swarm: a window that works with another machine calls that machine its own", () => {
  const swarm = swarmServices({ projects: [
    { node: "local", nodeName: "This computer", id: "prj_app", name: "app", worktree: "/work/app" },
    { node: "opencode-swarm:lab", nodeName: "Lab", id: "prj_lab", name: "app", worktree: "/work/app" },
  ] })
  const services = Object.assign({}, swarm.services, { Servers: { Current: () => "opencode-swarm:lab", Endpoint: () => null } })
  return withPanel({ services }, async (p) => {
    assert.equal(findByKey(p.render(), "meta").props.label, "Lab · app")
    // Its count goes under Lab's name in the list all windows share, never under this computer's folder of that name.
    await settle()
    assert.deepEqual(Object.keys(JSON.parse(p.host.service("Store").__saved().index.json)).map((key) => key.includes("opencode-swarm:lab")), [true])
  })
})

test("swarm: a pinned board never redirects this chat's card command to the other project", () => {
  const swarm = swarmServices()
  swarm.services.Sessions.Routed = () => ({ id: "ses_fixture" })
  const opened = []
  const services = Object.assign({}, swarm.services, {
    Dialog: { Open: (id, data) => opened.push([id, data]), Close() {}, ConfirmAsync: async () => true },
  })
  return withPanel({ services }, async (p) => {
    p.control.pick = (spec) => spec.items.find((i) => /\/srv\/api/.test(i.title)).id
    fire(findByKey(p.render(), "project-menu"), "onPress")
    await settle()
    p.render()
    await settle()
    p.control.pick = () => "pin"
    fire(findByKey(p.render(), "project-menu"), "onPress")
    await settle()
    p.render()
    await settle()
    assert.match(findByKey(p.render(), "meta").props.label, /pinned/)
    p.host.find("AddCommand", "card").spec.run("Own card")
    for (let i = 0; i < 3; i++) { p.render(); await settle() }
    const metaText = findByKey(p.render(), "meta").props.label
    assert.ok(metaText.startsWith("This computer") && metaText.endsWith("app") && !/pinned/.test(metaText), "the request switches back to this chat's project: " + metaText)
    assert.deepEqual(opened.at(-1), ["create", { key: "ses_fixture\n/work/app" }], "the dialog opens for this chat's own board")
  })
})

test("swarm: a project with no chat on that machine says so and keeps this board", () => {
  const swarm = swarmServices({ projects: [{ node: "opencode-swarm:lab", nodeName: "Lab", id: "prj_web", name: "web", worktree: "/srv/web" }] })
  return withPanel({ services: swarm.services }, async (p) => {
    p.control.pick = () => `project:${p.menus.length >= 0 ? "opencode-swarm:lab" : ""}\n/srv/web`
    fire(findByKey(p.render(), "project-menu"), "onPress")
    await settle()
    const toast = p.host.toasts.pop()
    assert.equal(toast.title, "Could not open that project's board")
    assert.equal(toast.description, "Open a session in that project before opening its board.")
    assert.equal(findByKey(p.render(), "meta").props.label, "This computer · app")
  })
})

test("swarm: All boards lists every machine's projects with their board summary, and opens one", () => {
  const swarm = swarmServices()
  return withPanel({ services: swarm.services }, async (p) => {
    fire(findByKey(p.render(), "views"), "onChange", { value: "all" })
    await settle()
    const tree = p.render()
    const all = findByKey(tree, "all-boards")
    assert.ok(all, "the All boards view replaces the board")
    for (const key of ["search", "search-toggle", "filter", "view-options"]) assert.equal(findByKey(tree, key), undefined, `no ${key} on All boards`)
    assert.equal(findByKey(tree, "views").props.value, "all")
    assert.deepEqual(findAll(all, (n) => n.key === "node-name").map(textOf), ["This computer", "Lab"])
    const app = findByKey(all, "project:local\n/work/app")
    assert.match(textOf(findByKey(app, "summary")), /^\d+ open · \d+ in progress · \d+ done/)
    assert.equal(textOf(findByKey(findByKey(all, "project:opencode-swarm:lab\n/srv/api"), "summary")), "No board yet")
    fire(findByKey(all, "project:opencode-swarm:lab\n/srv/api"), "onPress")
    await settle()
    p.render()
    await settle()
    const after = p.render()
    assert.equal(findByKey(after, "all-boards"), undefined, "opening a board leaves All boards")
    assert.equal(findByKey(after, "meta").props.label, "Lab · api")
  })
})

test("swarm: All boards rows open their board from the keyboard (Enter), as legacy's buttons did", () => {
  const swarm = swarmServices()
  return withPanel({ services: swarm.services }, async (p) => {
    fire(findByKey(p.render(), "views"), "onChange", { value: "all" })
    await settle()
    const row = findByKey(findByKey(p.render(), "all-boards"), "project:opencode-swarm:lab\n/srv/api")
    assert.deepEqual(row.props.keys, ["Enter"])
    fire(row, "onKey", { keyName: "Enter" })
    await settle()
    p.render()
    await settle()
    assert.equal(findByKey(p.render(), "meta").props.label, "Lab · api")
  })
})

// Review 2026-12-19: Swarm lists this computer as node "local", while a chat's own board reads with server "". The
// Project menu then made a same-machine project a second machine: a second board session (a second copy of a large
// board), its index entry under another key (All boards said "No board yet") and no file actions.
test("swarm: a project on this computer opened from the Project menu shares its board session and index entry", () => {
  const swarm = swarmServices({ projects: [
    { node: "local", nodeName: "This computer", id: "prj_app", name: "app", worktree: "/work/app" },
    { node: "local", nodeName: "This computer", id: "prj_lib", name: "lib", worktree: "/work/lib" },
  ] })
  swarm.services.Sessions.List = (opts) => (opts.server === "local" && opts.directory === "/work/lib"
    ? [{ id: "ses_lib", serverId: "local", directory: "/work/lib", projectId: "prj_lib", updated: 1 }]
    : [])
  return withPanel({ services: swarm.services }, async (p) => {
    const libReads = () => p.server.calls.filter((c) => c.method === "read" && c.opts && c.opts.directory === "/work/lib")
    // lib's own chat shows its board first.
    const lib = { sessionId: "ses_lib", directory: "/work/lib" }
    p.render(lib)
    await settle()
    assert.ok(findByKey(p.render(lib), "board-view"))
    assert.equal(libReads().length, 1)
    // The app chat opens lib from the Project menu.
    p.control.pick = () => "project:local\n/work/lib"
    fire(findByKey(p.render(), "project-menu"), "onPress")
    await settle()
    p.render()
    await settle()
    const tree = p.render()
    assert.equal(findByKey(tree, "meta").props.label, "This computer · lib")
    assert.ok(findByKey(tree, "board-view"), "lib's board shows at once")
    assert.equal(libReads().length, 1, "one board session for the project, however it was opened")
    assert.ok(libReads().every((c) => !c.opts.server), "read through this window's own server")
    // Each chat keeps its own panel state over the shared session: List here leaves lib's own chat on Board.
    fire(findByKey(tree, "views"), "onChange", { value: "list" })
    await settle()
    assert.equal(findByKey(p.render(), "views").props.value, "list")
    assert.equal(findByKey(p.render(lib), "views").props.value, "board")
    // Its summary is under the key All boards reads.
    fire(findByKey(p.render(), "views"), "onChange", { value: "all" })
    await settle()
    const all = findByKey(p.render(), "all-boards")
    assert.match(textOf(findByKey(findByKey(all, "project:local\n/work/lib"), "summary")), /^\d+ open · /)
  })
})

test("swarm: a card shows the state of each chat linked on another machine, and Swarm follows it", () => {
  const swarm = swarmServices()
  const fx = fixture()
  const linked = Object.assign({}, fx.board, { cards: fx.board.cards.map((card) => card.id !== fx.spec.id ? card : Object.assign({}, card, { sessions: [
    { sessionID: "ses_remote", server: "opencode-swarm:lab", title: "Fix the lab", createdAt: "2026-12-19T00:00:00.000Z" },
    { sessionID: "ses_here", server: "local", title: "Here", createdAt: "2026-12-19T00:00:00.000Z" },
  ] })) })
  return withPanel({ services: swarm.services, board: linked }, async (p) => {
    const spec = findByKey(p.render(), `card:${fx.spec.id}`)
    const states = findByKey(spec, "session-states")
    assert.ok(states, "the status row is drawn")
    assert.deepEqual(findAll(states, (n) => /^session-state:/.test(n.key || "")).map((n) => n.key), ["session-state:opencode-swarm:lab:ses_remote"],
      "only the chat on another machine; this computer's own chat has no state, as legacy")
    assert.equal(findByKey(states, "session-state:opencode-swarm:lab:ses_remote").props.label, "Fix the lab: Needs input")
    await settle()
    assert.deepEqual(swarm.tracked, [["opencode-swarm:lab", "ses_remote", "Fix the lab"]])
  })
})

test("board: card and column titles may shrink to wrap inside their box", () => withPanel({}, async (p) => {
  // 2.6.4 measures text at its natural width unless it may shrink: a long epic title ran out of its card into the
  // next column and pushed the card menu with it (owner screenshot, 2026-12-19; board-look/real-dark.png).
  const tree = p.render()
  const spec = findByKey(tree, `card:${p.fx.spec.id}`)
  const title = findByKey(findByKey(spec, "head"), "title").children[0]
  assert.equal(title.props.wrap, true)
  assert.equal(title.props.shrink, true, "a card title shrinks to its card and wraps")
  const name = findByKey(findByKey(tree, "column:all:todo"), "name").children[0]
  assert.equal(name.props.shrink, true, "a column name shrinks to its header and wraps")
}))

test("board: inset subtasks keep status accessible without crowding narrow cards", () => withPanel({}, async (p) => {
  const key = `subtask:${p.fx.child.id}`
  const narrow = p.render({ width: 644 })
  assert.equal(findByKey(narrow, "column:all:todo").props.w, 240)
  const stacked = p.render({ width: 344 })
  assert.equal(findByKey(stacked, "column:all:todo").props.w, 320)
  const row = findByKey(narrow, key)
  assert.ok(findByKey(narrow, "subtask-rule"))
  assert.equal(row.props.fill, "surface-1")
  assert.equal(row.props.borderWidth, 0.5)
  assert.equal(row.props.py, 5)
  assert.equal(row.props.radius, 6)
  assert.match(row.props.label, /Todo/)
  assert.ok(findByKey(row, "status-dot"))
  assert.equal(findByKey(row, "status"), undefined)
  const wide = findByKey(p.render({ width: 1500 }), key)
  assert.equal(textOf(findByKey(wide, "status")), "Todo")
  assert.equal(findByKey(wide, "status-dot"), undefined)
}))

test("panel: the memo version holds steady until something the panel draws changes", () => withPanel({}, async (p) => {
  p.render()
  const a = p.host.view.memos[0].version
  p.render()
  assert.equal(p.host.view.memos[0].version, a)
  await setView(p, "bulk")
  p.render()
  assert.notEqual(p.host.view.memos[0].version, a)
}))

test("panel: the view switch shows the list and timeline of the same board, and ignores an unknown view", () => withPanel({}, async (p) => {
  let tree = p.render()
  const views = findByKey(tree, "views")
  assert.equal(views.type, "tabs")
  assert.equal(views.props.variant, "underline", "Desktop's tab language: no filled or boxed tabs")
  assert.deepEqual(views.props.items.map((item) => [item.id, item.label]), [["board", "Board"], ["list", "List"], ["timeline", "Timeline"]])
  fire(views, "onChange", { value: "list" })
  tree = p.render()
  assert.equal(findByKey(tree, "views").props.value, "list")
  assert.ok(findByKey(tree, "list-view"))
  assert.equal(findByKey(tree, "view-options"), undefined, "view options belong to the board")
  fire(findByKey(tree, "views"), "onChange", { value: "timeline" })
  tree = p.render()
  assert.ok(findByKey(tree, "timeline-view"))
  fire(findByKey(tree, "views"), "onChange", { value: "kanban-2" })
  assert.ok(findByKey(p.render(), "board-view"))
}))

test("panel: dropping a card before another commits the move with the column index and an undo toast", () => withPanel({}, async (p) => {
  let tree = p.render()
  const { review, spec, ship } = p.fx
  // Reorder within Todo: drop "Review the draft" before "Write the spec".
  fire(findByKey(tree, `drag:${review.id}`), "onDragStart")
  fire(findByKey(tree, `drop:all:${spec.id}`), "onDragOver", { data: review.id, placement: "before" })
  tree = p.render()
  const todo = findByKey(tree, "column:all:todo")
  assert.ok(findByKey(todo, "indicator:0"), "the drop line shows before the first card")
  assert.equal(findByKey(todo, "column").props.border, "border-focus")
  assert.equal(findByKey(tree, `card:${review.id}`), undefined, "the dragged card leaves its slot while dragging")
  await fire(findByKey(tree, `drop:all:${spec.id}`), "onDrop", { data: review.id, placement: "before" })
  await settle()
  assert.deepEqual(p.mutations().map((c) => c.input.op.change), [{ kind: "move", id: review.id, columnId: "todo", index: 0 }])
  assert.equal(p.host.toasts.at(-1).title, "Card reordered")
  tree = p.render()
  assert.deepEqual(cardTitles(findByKey(tree, "column:all:todo")), ["Review the draft", "Write the spec"])
  assert.equal(findByKey(tree, "indicator:0"), undefined)
  // Across columns: drop "Ship it" at the end of Review.
  await fire(findByKey(tree, "column:all:review"), "onDrop", { data: ship.id, placement: "inside" })
  await settle()
  assert.deepEqual(p.mutations().at(-1).input.op.change, { kind: "move", id: ship.id, columnId: "review", index: 0 })
  assert.equal(p.host.toasts.at(-1).title, "Moved to Review")
  // Dropping a card where it already is commits nothing.
  const before = p.mutations().length
  await fire(findByKey(p.render(), `drop:all:${spec.id}`), "onDrop", { data: spec.id, placement: "after" })
  await settle()
  assert.equal(p.mutations().length, before)
}))

test("panel: Alt+Arrow moves a card within its column and to the neighbouring column's end; Enter opens it", () => withPanel({}, async (p) => {
  const { spec, review } = p.fx
  const moving = fire(findByKey(p.render(), `card:${spec.id}`), "onKey", { keyName: "alt+ArrowDown" })
  // While the move is saved the card is dimmed and says so (legacy board.tsx 349-350).
  const saving = findByKey(p.render(), `card:${spec.id}`)
  assert.equal(saving.props.opacity, 0.72)
  assert.match(saving.props.label, / Saving\.$/)
  await moving
  await settle()
  assert.deepEqual(p.mutations().at(-1).input.op.change, { kind: "move", id: spec.id, columnId: "todo", index: 1 })
  assert.equal(findByKey(p.render(), `card:${spec.id}`).props.opacity, 1, "saved: no longer dimmed")
  // The keyboard stays on the moved card (legacy board.tsx 233).
  assert.deepEqual(p.host.calls.filter((c) => c.service === "Layout" && /Focus$/.test(c.path)).map((c) => c.args), [[`card:${spec.id}`]])
  await fire(findByKey(p.render(), `card:${review.id}`), "onKey", { keyName: "alt+ArrowRight" })
  await settle()
  assert.deepEqual(p.mutations().at(-1).input.op.change, { kind: "move", id: review.id, columnId: "in_progress", index: 1 })
  assert.equal(p.host.toasts.at(-1).title, "Moved to In Progress")
  fire(findByKey(p.render(), `card:${spec.id}`), "onKey", { keyName: "Enter" })
  const tree = p.render()
  assert.equal(textOf(findByKey(tree, "detail-title")), "Write the spec")
  fire(findByKey(tree, "back"))
  assert.ok(findByKey(p.render(), "board-view"))
}))

test("panel: the card menu moves and deletes; delete asks a danger confirmation and offers Undo", () => withPanel({}, async (p) => {
  const { spec, review } = p.fx
  p.control.pick = () => "move:done"
  await fire(findByKey(p.render(), `menu:${spec.id}`))
  await settle()
  const menu = p.menus.at(-1)
  assert.equal(menu.anchorKey, `menu:${spec.id}`)
  assert.deepEqual(menu.items.map((item) => item.id || item.kind), ["open", "move-to", "separator", "up", "down", "separator", "start-session", "copy-id", "copy-goal", "separator", "delete"])
  assert.deepEqual(menu.items[1].children.map((item) => item.title), ["In Progress", "Review", "Done"])
  assert.deepEqual(menu.items.filter((item) => item.id === "up" || item.id === "down").map((item) => item.enabled), [false, true])
  assert.deepEqual(p.mutations().at(-1).input.op.change, { kind: "move", id: spec.id, columnId: "done", index: 1 })
  p.control.pick = () => "delete"
  p.control.confirm = false
  await fire(findByKey(p.render(), `menu:${review.id}`))
  await settle()
  assert.deepEqual(p.confirms.at(-1), {
    title: "Delete card?", body: "“Review the draft” will be removed with its comments, links and activity.", confirmLabel: "Delete", destructive: true,
  })
  const count = p.mutations().length
  assert.equal(count, 1, "a declined confirmation deletes nothing")
  p.control.confirm = true
  await fire(findByKey(p.render(), `menu:${review.id}`))
  await settle()
  assert.deepEqual(p.mutations().at(-1).input.op.change, { kind: "delete", id: review.id })
  assert.equal(p.host.toasts.at(-1).title, "Card deleted")
  assert.equal(findByKey(p.render(), `card:${review.id}`), undefined)
  p.host.toasts.at(-1).actions[0].run()
  await settle()
  assert.ok(findByKey(p.render(), `card:${review.id}`), "Undo brings the card back")
}))

test("panel: the column + opens the inline add form; Enter adds the card, Escape closes the form", () => withPanel({}, async (p) => {
  let tree = p.render()
  fire(findByKey(findByKey(tree, "column:all:review"), "add"))
  tree = p.render()
  const field = findByKey(tree, "add-title")
  assert.equal(field.props.label, "New card in Review")
  assert.equal(field.props.placeholder, "Task title...")
  assert.equal(field.props.editor.Focused(), true)
  field.props.editor.SetText("   ")
  await fire(field, "onSubmit")
  assert.equal(p.mutations().length, 0, "a blank title adds nothing")
  field.props.editor.SetText("Draft the release notes")
  await fire(field, "onSubmit")
  await settle()
  assert.deepEqual(p.mutations().at(-1).input.op.change, { kind: "create", input: { title: "Draft the release notes", columnId: "review" } })
  assert.equal(p.host.toasts.at(-1).title, "Card added")
  assert.equal(field.props.editor.Text(), "")
  tree = p.render()
  assert.deepEqual(cardTitles(findByKey(tree, "column:all:review")), ["Draft the release notes"])
  findByKey(tree, "add-title").props.editor.KeyPressed.Fire("Escape")
  assert.equal(findByKey(p.render(), "add-title"), undefined)
}))

test("panel: bulk edit selects drawn cards and applies a priority; Apply with no choice explains what is missing", () => withPanel({}, async (p) => {
  const { spec, review } = p.fx
  await setView(p, "bulk")
  let tree = p.render()
  assert.equal(findByKey(tree, `menu:${spec.id}`), undefined, "bulk mode hides the card menus")
  assert.equal(findByKey(tree, `drag:${spec.id}`).props.disabled, true)
  fire(findByKey(tree, `card:${spec.id}`))
  fire(findByKey(p.render(), `select:${review.id}`), "onChange", { checked: true })
  tree = p.render()
  assert.equal(textOf(findByKey(tree, "bulk-count")), "2 selected")
  assert.equal(findByKey(tree, "bulk-apply").props.disabled, false)
  await fire(findByKey(tree, "bulk-apply"))
  assert.deepEqual(p.host.toasts.at(-1), { variant: "error", title: "Choose a column, priority or assignee to apply", description: undefined })
  fire(findByKey(tree, "bulk-priority"), "onChange", { value: "medium" })
  findByKey(tree, "bulk-assignee").props.editor.SetText("  Bo  ")
  await fire(findByKey(p.render(), "bulk-apply"))
  await settle()
  assert.deepEqual(p.mutations().at(-1).input.op.change, { kind: "bulk", ids: [spec.id, review.id], priority: "medium", assignee: "Bo" })
  assert.equal(p.host.toasts.at(-1).title, "Updated 2 cards")
  tree = p.render()
  assert.equal(textOf(findByKey(tree, "bulk-count")), "0 selected")
  assert.equal(findByKey(tree, "bulk-priority").props.value, undefined)
}))

test("panel: the Filter menu and search narrow the board, and say so when nothing matches", () => withPanel({}, async (p) => {
  p.control.pick = () => "priority:critical"
  await fire(findByKey(p.render(), "filter"))
  await settle()
  const items = p.menus.at(-1).items
  assert.equal(p.menus.at(-1).anchorKey, "filter")
  assert.deepEqual(items.filter((item) => item.kind === "group").map((item) => item.title), ["Priority", "Type", "Assignee"])
  assert.deepEqual(items.filter((item) => /^assignee:/.test(item.id || "")).map((item) => item.title), ["Ana", "Unassigned"])
  assert.equal(items.find((item) => item.id === "clear").enabled, false)
  let tree = p.render()
  assert.equal(findByKey(tree, "filter").props.label, "Filter, 1 on")
  assert.equal(textOf(findByKey(tree, "filter-count")), "1")
  assert.deepEqual(cardTitles(tree), ["Ship it"])
  p.control.pick = () => "clear"
  await fire(findByKey(tree, "filter"))
  await settle()
  findByKey(p.render(), "search").props.editor.SetText("nothing like this")
  tree = p.render()
  assert.equal(textOf(findByKey(tree, "no-match")), "No cards match Clear the search or filters to see every card.")
  findByKey(tree, "search").props.editor.SetText("old")
  assert.deepEqual(cardTitles(p.render()), ["Old work"])
}))

test("board: empty columns distinguish shown from counted cards; a search matching only a subtask draws its parent", async () => {
  const env = fixedEnv()
  let b = core.createCard(core.emptyBoard(), { title: "Parent ticket", assignee: "ana" }, env).board
  const parent = b.cards[0].id
  b = core.createCard(b, { title: "Review subtask", parentId: parent, columnId: "review" }, env).board
  b = core.createCard(b, { title: "Ana card", assignee: "ana" }, env).board
  b = core.createCard(b, { title: "Ben card", assignee: "ben", columnId: "in_progress" }, env).board
  return withPanel({ board: b }, async (p) => {
    let tree = p.render()
    const col = (t, id) => findByKey(findByKey(t, "column:all:" + id), "column")
    const review = findByKey(tree, "column:all:review")
    assert.match(col(tree, "review").props.label, /0 top-level cards shown, 1 card counted in this column/)
    assert.equal(textOf(findByKey(review, "empty")), "No top-level cards here. Subtasks are listed under their parent cards.")
    const done = findByKey(tree, "column:all:done")
    assert.match(col(tree, "done").props.label, /0 top-level cards shown, 0 cards counted in this column/)
    assert.equal(textOf(findByKey(done, "empty")), "No cards shown here.")
    // Hiding subtasks makes the counted cards the drawn top-level cards.
    p.control.pick = () => "subtasks"
    await fire(findByKey(tree, "filter"))
    await settle()
    tree = p.render()
    const hidden = findByKey(tree, "column:all:review")
    assert.match(col(tree, "review").props.label, /0 top-level cards shown, 0 cards counted in this column/)
    assert.equal(textOf(findByKey(hidden, "empty")), "No cards shown here.")
    assert.equal(findAll(tree, (n) => /^subtask:/.test(n.key || "")).length, 0, "no subtask rows")
    // A search matching only a subtask still draws its top-level parent.
    p.control.pick = () => "subtasks"
    await fire(findByKey(tree, "filter"))
    await settle()
    findByKey(p.render(), "search").props.editor.SetText("Review subtask")
    tree = p.render()
    assert.ok(findByKey(tree, "card:" + parent), "the subtask's parent is drawn")
    assert.ok(col(tree, "review").props.label.includes("1 card counted"), "counts ignore filters")
    assert.equal(textOf(findByKey(findByKey(tree, "column:all:review"), "empty")), "No cards shown here.")
  })
})

test("panel: group-by and density are saved preferences in the legacy shape", () => withPanel({}, async (p) => {
  await setView(p, "lane:assignee")
  let tree = p.render()
  assert.deepEqual(findAll(tree, (n) => /^lane:/.test(n.key || "")).map((n) => n.key), ["lane:a:Ana", "lane:none"])
  await setView(p, "density")
  tree = p.render()
  assert.equal(p.menus.at(-1).items.find((i) => i.id === "density").checked, false, "it was off when the menu opened")
  assert.equal(findByKey(findByKey(tree, `card:${p.fx.spec.id}`), "meta"), undefined, "compact cards hide the metadata")
  const saved = JSON.parse(p.host.service("Store").__saved().prefs.json)
  assert.deepEqual(saved, { density: "compact", swimlane: "assignee", sortKey: "updated", sortDir: "desc", subtasks: true })
}))

test("panel: the list sorts by a header, edits a title in place, cancels with Escape, and sets a priority from its menu", () => withPanel({}, async (p) => {
  const { spec } = p.fx
  fire(findByKey(p.render(), "views"), "onChange", { value: "list" })
  let tree = p.render()
  const header = findByKey(tree, "list-header")
  assert.deepEqual(findAll(header, (n) => /^cell:/.test(n.key || "")).map((n) => textOf(n.children)), ["Title", "Column", "Priority", "Type", "Assignee", "Due", "Updated ↓"])
  fire(findByKey(header, "cell:title"))
  tree = p.render()
  assert.equal(textOf(findByKey(findByKey(tree, "list-header"), "cell:title").children), "Title ↑")
  const titles = findAll(findByKey(tree, "rows"), (n) => /^row:/.test(n.key || "")).map((n) => textOf(findByKey(n, "cell:title").children))
  assert.deepEqual(titles, ["Old work", "Review the draft", "Ship it", "Write the spec", "Write the spec - outline"])
  // Title: press to edit, Enter saves the trimmed text.
  fire(findByKey(findByKey(tree, `row:${spec.id}`), "cell:title"))
  tree = p.render()
  const edit = findByKey(findByKey(tree, `row:${spec.id}`), "edit")
  assert.equal(edit.props.editor.Text(), "Write the spec")
  edit.props.editor.SetText("  Write the full spec ")
  await fire(edit, "onSubmit")
  await settle()
  assert.deepEqual(p.mutations().at(-1).input.op.change, { kind: "update", id: spec.id, patch: { title: "Write the full spec" } })
  assert.equal(p.host.toasts.at(-1).title, "Saved")
  // Assignee: Escape cancels without saving.
  fire(findByKey(findByKey(p.render(), `row:${spec.id}`), "cell:assignee"))
  const assignee = findByKey(findByKey(p.render(), `row:${spec.id}`), "edit")
  assignee.props.editor.SetText("Zed")
  assignee.props.editor.KeyPressed.Fire("Escape")
  assert.equal(p.mutations().length, 1)
  assert.equal(findByKey(findByKey(p.render(), `row:${spec.id}`), "edit"), undefined)
  // Priority: the cell opens a menu anchored on itself.
  p.control.pick = () => "low"
  await fire(findByKey(p.render(), `priority:${spec.id}`))
  await settle()
  assert.equal(p.menus.at(-1).anchorKey, `priority:${spec.id}`)
  assert.equal(p.menus.at(-1).items.find((item) => item.checked).id, "high")
  assert.deepEqual(p.mutations().at(-1).input.op.change, { kind: "update", id: spec.id, patch: { priority: "low" } })
  // A row press opens the card.
  fire(findByKey(p.render(), `row:${spec.id}`))
  assert.equal(textOf(findByKey(p.render(), "detail-title")), "Write the full spec")
}))

test("panel: the timeline draws dated bars, says No dates otherwise, and marks today", () => withPanel({}, async (p) => {
  const { ship, review } = p.fx
  fire(findByKey(p.render(), "views"), "onChange", { value: "timeline" })
  const tree = p.render()
  const shipRow = findByKey(tree, `row:${ship.id}`)
  const bar = findByKey(shipRow, "bar")
  assert.equal(bar.props.label, "Ship it: 2026-12-15 to 2026-12-19")
  assert.equal(bar.props.w, 5 * 28 - 4)
  assert.equal(bar.props.border, "status-info")
  assert.equal(textOf(findByKey(findByKey(tree, `row:${review.id}`), "no-dates")), "No dates")
  assert.equal(findByKey(tree, "today").props.w, 1)
  assert.equal(textOf(findByKey(tree, "timeline-header")).split(" ")[0], "Card")
  fire(bar)
  assert.equal(textOf(findByKey(p.render(), "detail-title")), "Ship it")
}))

test("panel: another client's change arrives as a changed event and redraws the board", () => withPanel({}, async (p) => {
  const next = core.moveCard(p.server.board(), p.fx.old.id, "todo", 0, fixedEnv())
  p.server.replace(next)
  await settle()
  assert.deepEqual(p.server.calls.filter((c) => c.method !== "syncStatus").map((c) => c.method), ["read", "read"])
  assert.deepEqual(cardTitles(findByKey(p.render(), "column:all:todo")), ["Old work", "Write the spec", "Review the draft"])
}))

test("panel: a board the server refuses shows the reason and Try again", () => withPanel({ fail: { read: "the board is offline" } }, async (p) => {
  const tree = p.render()
  assert.equal(findByKey(tree, "error").props.role, "alert")
  assert.match(textOf(findByKey(tree, "message")), /^Board unavailable: the board is offline$/)
  await fire(findByKey(tree, "retry"))
  assert.equal(p.server.calls.filter((c) => c.method === "read").length, 2)
}))

test("panel: no chat or directory means No project yet, and nothing is read", async () => {
  const p = await openPanel()
  try {
    const tree = p.render({ sessionId: "", directory: "" })
    assert.match(textOf(tree), /No project yet/)
  } finally {
    p.host.dispose()
  }
})

test("panel: disposing the plugin stops every board's reads", () => withPanel({}, async (p) => {
  p.host.dispose()
  p.server.emit({ projectID: "proj-1", version: 99 })
  await settle()
  assert.deepEqual(p.server.calls.filter((c) => c.method !== "syncStatus").map((c) => c.method), ["read"])
}))

// ── K4 review follow-ups (ses_<redacted>) ────────────────────────────────────────────────

test("session: dispose cancels a catch-up read that is still running", async () => {
  const { board } = fixture()
  let release
  const calls = []
  const call = async (method, input, options) => {
    calls.push(options)
    if (options && options.timeout) return new Promise((resolve) => { release = resolve })
    return { projectID: "proj-1", doc: core.encodeBoard(board), version: 1 }
  }
  const timers = []
  const session = createBoardSession({
    sessionId: "ses_1", directory: "/work/app", call, actor: "tester",
    schedule: (seconds, run) => { const timer = { seconds, run, cancelled: false, cancel() { this.cancelled = true } }; timers.push(timer); return timer },
    toast: { show() {}, success() {}, error() {} },
  })
  await session.start()
  const running = timers[0].run()
  await settle()
  assert.equal(calls.at(-1).timeout, CATCH_UP_TIMEOUT_SECONDS, "the catch-up read is in flight")
  session.dispose()
  assert.equal(timers[0].cancelled, true, "the running task (and its pending request) is cancelled")
  release({ projectID: "proj-1", doc: core.encodeBoard(core.emptyBoard()), version: 9 })
  await running
  assert.equal(session.version(), 1, "a late answer after dispose is ignored")
  assert.equal(timers.length, 1, "no new catch-up is armed after dispose")
})

test("panel: the K1 accessibility roles are set on the board, list, timeline, columns, cards and subtasks", () => withPanel({}, async (p) => {
  let tree = p.render()
  assert.equal(findByKey(tree, "board-scroll").props.role, "region")
  assert.equal(findByKey(tree, "board-scroll").props.label, "Kanban board")
  assert.equal(findByKey(tree, `card:${p.fx.spec.id}`).props.role, "button")
  assert.equal(findByKey(findByKey(tree, "column:all:todo"), "column").props.role, "group")
  const subtasks = findByKey(tree, `subtasks:${p.fx.spec.id}`)
  assert.equal(findByKey(subtasks, "open").props.role, "list")
  assert.equal(findByKey(subtasks, `subtask:${p.fx.child.id}`).props.role, "listitem")
  fire(findByKey(tree, "views"), "onChange", { value: "list" })
  assert.equal(findByKey(p.render(), "list-view").props.role, "region")
  fire(findByKey(p.render(), "views"), "onChange", { value: "timeline" })
  assert.equal(findByKey(p.render(), "timeline-view").props.role, "region")
}))

test("panel: bulk selection drops a card the board stops drawing, and does not reselect it when it reappears", () => withPanel({}, async (p) => {
  const { spec, review } = p.fx
  await setView(p, "bulk")
  fire(findByKey(p.render(), `card:${spec.id}`))
  fire(findByKey(p.render(), `card:${review.id}`))
  assert.equal(textOf(findByKey(p.render(), "bulk-count")), "2 selected")
  const search = findByKey(p.render(), "search").props.editor
  search.SetText("spec")
  assert.equal(textOf(findByKey(p.render(), "bulk-count")), "1 selected")
  search.SetText("")
  const tree = p.render()
  assert.equal(textOf(findByKey(tree, "bulk-count")), "1 selected", "the hidden card was dropped, as in the legacy board")
  assert.equal(findByKey(tree, `select:${review.id}`).props.checked, false)
}))

test("panel: a drop between a card's own neighbours (its current place) commits nothing", () => withPanel({}, async (p) => {
  const { spec, review } = p.fx
  // Todo draws [spec, review]: dropping review after spec is review's current place.
  await fire(findByKey(p.render(), `drop:all:${spec.id}`), "onDrop", { data: review.id, placement: "after" })
  // Dropping spec before review is spec's current place too.
  await fire(findByKey(p.render(), `drop:all:${review.id}`), "onDrop", { data: spec.id, placement: "before" })
  await settle()
  assert.equal(p.mutations().length, 0)
  assert.equal(findByKey(p.render(), "indicator:0"), undefined)
}))

test("panel: disposal stops the reads of every chat's board, and the ninth chat drops the oldest board", () => withPanel({}, async (p) => {
  for (let i = 1; i <= 9; i++) {
    p.render({ sessionId: `ses_${i}`, directory: `/work/app${i}` })
    await settle()
  }
  const reads = () => p.server.calls.filter((c) => c.method === "read")
  const sessionsRead = new Set(reads().map((c) => c.input.sessionID))
  assert.ok(sessionsRead.has("ses_1") && sessionsRead.has("ses_9"), "each chat's board was read")
  // ses_fixture (from openPanel) and ses_1..ses_9 make ten boards; only the eight most recent stay.
  const before = reads().length
  p.server.emit({ projectID: "proj-1", version: 99 })
  await settle()
  const reread = reads().slice(before).map((c) => c.input.sessionID).sort()
  assert.deepEqual(reread, ["ses_2", "ses_3", "ses_4", "ses_5", "ses_6", "ses_7", "ses_8", "ses_9"],
    "the two oldest boards (ses_fixture, ses_1) were dropped and no longer react")
  p.host.dispose()
  const after = reads().length
  p.server.emit({ projectID: "proj-1", version: 100 })
  await settle()
  assert.equal(reads().length, after, "no board reads after dispose")
}))

// Owner report, 2026-12-21: on a narrow panel the board did not scroll. In Desktop 2.6.6 a ui.box that scrolls only
// vertically stretches its child to its own height, so its scroll range is zero. ui.col and a "col" frame measure it.
test("nothing that scrolls only vertically is a plain box", () => {
  for (const file of readdirSync(join(gui, "lib")).filter((name) => name.endsWith("-view.js"))) {
    const source = readFileSync(join(gui, "lib", file), "utf8")
    for (const [, kind, props] of source.matchAll(/ui\.(\w+)\(\{((?:[^{}]|\{[^{}]*\})*?scrollY: true[^{}]*)\}/g)) {
      if (/scrollX: true/.test(props)) continue
      assert.ok(kind === "col" || kind === "listbox" || (kind === "frame" && /direction: "col"/.test(props)), `${file}: ui.${kind} cannot scroll: ${props.trim().slice(0, 60)}`)
    }
  }
})
