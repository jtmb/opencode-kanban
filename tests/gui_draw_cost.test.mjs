// The board panel's draw must not scan the whole board once per card.
// Desktop 2.6.4 stops a window script that runs 250 ms without awaiting ("Stopped drawing: The program ran longer
// than 250ms without awaiting", seen live on this repository's 470-card, 4,235-comment board, 2026-12-19). Each
// drawn card counted its comments, links and subtasks with a pass over the whole board (core.counts), so one draw cost
// cards x comments; off-screen in the 2.6.4 engine that draw took 145 ms, and 51 ms once the counts were taken in one
// pass per draw (core.countsMap).
// This test draws the same 300 cards with no comments and with 15,000 comments, interleaved, and requires the two
// to cost about the same: with a per-card scan the commented board costs many times more.
// Run: node --test tests/gui_draw_cost.test.mjs   (bun test runs it too)
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)
const { createHost } = require("./psychoscript-host.cjs")
const gui = join(dirname(fileURLToPath(import.meta.url)), "..", "gui")
const core = require(join(gui, "lib", "core.js"))
const settle = async (rounds = 20) => { for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve)) }

function boards() {
  const base = JSON.parse(core.encodeBoard(core.emptyBoard()))
  const columns = base.columns.map((column) => column.id)
  let epic
  for (let i = 0; i < 300; i++) {
    const id = `c-${i}`
    if (i % 30 === 0) epic = id
    base.cards.push({
      id, title: `Card ${i}`, description: "", columnId: columns[i % columns.length], rank: `a${String(i).padStart(4, "0")}`,
      priority: "medium", issueType: i % 30 === 0 ? "epic" : "task", parentId: i % 30 === 0 || i % 2 ? null : epic,
      assignee: null, labels: [], dueDate: null, startDate: null, estimateMinutes: null, sessions: [],
      createdAt: "2026-12-10T10:00:00.000Z", updatedAt: "2026-12-10T10:00:00.000Z", completedAt: null,
    })
  }
  const plain = core.encodeBoard(core.decodeBoard(JSON.stringify(base)).board)
  const busy = JSON.parse(plain)
  for (let i = 0; i < 15000; i++) {
    busy.comments.push({ id: `cm-${i}`, cardId: `c-${i % 300}`, parentId: null, author: "me", body: "note", reactions: {}, createdAt: "2026-12-10T10:00:00.000Z", editedAt: null })
  }
  const decodedBusy = core.decodeBoard(JSON.stringify(busy))
  assert.equal(decodedBusy.error, undefined, "the commented fixture decodes")
  assert.equal(decodedBusy.board.comments.length, 15000)
  return { plain, busy: JSON.stringify(busy) }
}

async function panelFor(doc) {
  const answer = (output) => ({ ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) })
  const Server = {
    OnEvent: () => ({ Connect() {} }),
    async RpcAsync(rpcId, method) {
      if (rpcId !== "opencode-kanban.server") return { ok: false, status: 404, json: null }
      if (method === "read") return answer({ projectID: "proj-1", doc, version: 1 })
      return { ok: false, status: 400, json: { _tag: "RpcError", type: "board_error", message: "offline" }, text: "" }
    },
  }
  const host = createHost({ root: gui, library: "es2019", options: { user: "tester" }, services: { Server } })
  await host.startWindow()
  const panel = host.find("AddPanel", "main")
  const props = { sessionId: "ses_fixture", directory: "/work/app", active: true, placement: "side", width: 900, height: 800 }
  host.render(panel, props)
  await settle()
  let width = 900
  // A changed width defeats the panel's memo, as any redraw does.
  const draw = () => { const t0 = performance.now(); host.render(panel, { ...props, width: ++width }); return performance.now() - t0 }
  return { host, draw }
}

test("a board's draw costs about the same with 15,000 comments as with none (no per-card scan of the board)", async () => {
  const { plain, busy } = boards()
  const a = await panelFor(plain)
  const b = await panelFor(busy)
  try {
    for (let i = 0; i < 3; i++) { a.draw(); b.draw() } // warm up both
    const quiet = []
    const loud = []
    for (let i = 0; i < 9; i++) { quiet.push(a.draw()); loud.push(b.draw()) }
    const median = (list) => [...list].sort((x, y) => x - y)[Math.floor(list.length / 2)]
    const ratio = median(loud) / median(quiet)
    assert.ok(ratio < 2.5, `the commented board drew ${ratio.toFixed(1)}x slower (${median(loud).toFixed(1)} ms vs ${median(quiet).toFixed(1)} ms)`)
  } finally {
    a.host.dispose()
    b.host.dispose()
  }
})

test("core.countsMap gives every card the same counts as core.counts", () => {
  const env = { now: () => "2026-12-10T10:00:00.000Z", id: (() => { let n = 0; return () => `x${++n}` })(), actor: "t" }
  let board = core.emptyBoard()
  const add = (input) => { const r = core.createCard(board, input, env); board = r.board; return r.card }
  const parent = add({ title: "Parent", columnId: "todo" })
  add({ title: "Open child", columnId: "todo", parentId: parent.id })
  add({ title: "Done child", columnId: "done", parentId: parent.id })
  const other = add({ title: "Other", columnId: "in_progress" })
  board = core.addComment(board, parent.id, "hello", env).board
  board = core.addComment(board, parent.id, "again", env).board
  const tallies = core.countsMap(board)
  for (const card of board.cards) assert.deepEqual(core.counts(board, card.id, tallies), core.counts(board, card.id), card.title)
  assert.deepEqual(core.counts(board, parent.id, tallies), { comments: board.comments.filter((c) => c.cardId === parent.id).length, links: 0, children: 2, childrenDone: 1 })
  assert.deepEqual(core.counts(board, other.id, tallies), { comments: 0, links: 0, children: 0, childrenDone: 0 })
})
