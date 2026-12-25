/**
 * bench-board-codec.mjs — measure the board codec and projection at realistic sizes.
 *
 * Usage: npx --yes bun scripts/bench-board-codec.mjs [realBoardJsonFile]
 *
 * Prints, for 100 and 500 cards (20 comments per card) and optionally a real
 * saved board, the serialized size and the median encode/decode/projection
 * time over five runs. Read-only; no host and no network.
 */
import { readFileSync } from "node:fs"
import { emptyBoard } from "../src/model.ts"
import { encodeBoard, decodeBoard } from "../src/model.ts"
import { projectBoard } from "../src/sync/projection.ts"
import { boardCards } from "../src/board.ts"

const now = "2026-12-10T00:00:00.000Z"
function boardOf(cards) {
  const board = emptyBoard()
  for (let i = 0; i < cards; i++) {
    const id = `card-${i}`
    board.cards.push({
      id, title: `Card ${i} with a representative title`, description: "A representative description. ".repeat(8),
      columnId: board.columns[i % board.columns.length].id, assignee: "someone", priority: "medium", issueType: "task",
      dueDate: null, estimateMinutes: 30, rank: String(i).padStart(4, "0"), parentId: null,
      createdAt: now, updatedAt: now, completedAt: null, sessions: [], customFields: {},
    })
    for (let c = 0; c < 20; c++) {
      board.comments.push({ id: `comment-${i}-${c}`, cardId: id, author: "Author", kind: "comment",
        body: `Evidence line ${c}: a measured result that belongs on the card.`.repeat(2), createdAt: now, updatedAt: now,
        parentId: null, reactions: {} })
    }
  }
  board.activity = Array.from({ length: Math.min(cards * 7, 2000) }, (_, i) => ({
    id: `activity-${i}`, cardId: `card-${i % cards}`, type: "updated", actor: "Author", payload: {},
    at: new Date(Date.parse(now) + i).toISOString(),
  }))
  return board
}

function median(samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}
function time(fn, runs = 5) {
  const samples = []
  for (let i = 0; i < runs; i++) {
    const start = performance.now()
    fn()
    samples.push(performance.now() - start)
  }
  return Math.round(median(samples) * 100) / 100
}

const out = { generatedAt: new Date().toISOString(), sizes: [] }
for (const cards of [100, 500]) {
  const board = boardOf(cards)
  const doc = encodeBoard(board)
  out.sizes.push({
    cards, comments: board.comments.length, activity: board.activity.length,
    bytes: Buffer.byteLength(doc),
    encodeMs: time(() => encodeBoard(board)),
    decodeMs: time(() => { const d = decodeBoard(doc); if (d.error) throw new Error(d.error) }),
    projectMs: time(() => projectBoard(board, undefined)),
    // The board view-model the panel mounts (cards, groups, swimlanes), not pixels.
    viewModelMs: time(() => boardCards(board, {}, "assignee")),
  })
}
if (process.argv[2]) {
  const doc = readFileSync(process.argv[2], "utf8")
  const start = performance.now()
  const decoded = decodeBoard(doc)
  const decodeMs = performance.now() - start
  if ("error" in decoded) out.real = { error: decoded.error }
  else out.real = {
    bytes: Buffer.byteLength(doc), cards: decoded.board.cards.length, comments: decoded.board.comments.length,
    activity: decoded.board.activity.length, decodeMs: Math.round(decodeMs * 100) / 100,
    encodeMs: time(() => encodeBoard(decoded.board)),
    projectMs: time(() => projectBoard(decoded.board, undefined)),
    viewModelMs: time(() => boardCards(decoded.board, {}, "assignee")),
  }
}
console.log(JSON.stringify(out, null, 2))
