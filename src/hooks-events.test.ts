import { expect, test } from "bun:test"
import { addComment, createCard, moveCard } from "./board"
import { emptyBoard } from "./model"
import { testEnv } from "./testkit"
import { boardEvents, dueEvents } from "./hooks-events"
import { applyPanelOp } from "./board-ops"
import { decodeBoard, encodeBoard, type Board } from "./model"

test("due date crossing is inclusive, survives reload and does not repeat after rescheduling back", () => {
  const env = testEnv()
  const { board, card } = createCard(emptyBoard(), { title: "Due", dueDate: "2026-12-20" }, env)
  const now = Date.parse("2026-12-20T00:00:00Z")
  expect(dueEvents(board, now - 1, []).events).toEqual([])
  const first = dueEvents(board, now, [])
  expect(first.events).toEqual([{ type: "card.due", cardId: card.id, dueDate: "2026-12-20" }])
  const saved = JSON.parse(JSON.stringify(first.seen))
  expect(dueEvents(board, now, saved).events).toEqual([])
  const changed = structuredClone(board)
  changed.cards[0]!.dueDate = "2026-12-19"
  const second = dueEvents(changed, now, saved)
  expect(second.events).toHaveLength(1)
  expect(dueEvents(board, now, second.seen).events).toEqual([])
  changed.cards[0]!.dueDate = "2026-02-30"
  expect(dueEvents(changed, now, []).events).toEqual([])
  expect(dueEvents(emptyBoard(), now, saved).seen).toEqual([])
})

test("a child completing an epic emits once; unrelated edits do not repeat it", () => {
  const env = testEnv()
  const epic = createCard(emptyBoard(), { title: "Release", issueType: "epic" }, env)
  const child = createCard(epic.board, { title: "Verify", parentId: epic.card.id }, env)
  const id = child.card.id
  expect(boardEvents(epic.board, child.board)).toEqual([
    { type: "card.created", cardId: id },
    { type: "subtask.added", cardId: id, parentId: epic.card.id },
  ])
  const done = moveCard(child.board, id, "done", undefined, env)
  expect(boardEvents(child.board, done)).toEqual([
    { type: "card.moved", cardId: id, from: "todo", to: "done" },
    { type: "card.done", cardId: id },
    { type: "epic.childrenDone", cardId: epic.card.id },
  ])
  const note = addComment(done, id, "Checked", env)
  expect(boardEvents(done, note.board)).toEqual([
    { type: "card.commented", cardId: id, commentId: note.comment.id },
  ])
  expect(boardEvents(note.board, done)).toEqual([])
  const reopened = moveCard(done, id, "review", undefined, env)
  expect(boardEvents(done, reopened).map(e => e.type)).toEqual(["card.moved", "card.reopened"])
})

test("assignment is distinct from movement; no completion with unfinished siblings", () => {
  const env = testEnv()
  const epic = createCard(emptyBoard(), { title: "Ship", issueType: "epic" }, env)
  const a = createCard(epic.board, { title: "A", parentId: epic.card.id }, env)
  const b = createCard(a.board, { title: "B", parentId: epic.card.id }, env)
  const next = moveCard(b.board, a.card.id, "done", undefined, env)
  expect(boardEvents(b.board, next).map(e => e.type)).toEqual(["card.moved", "card.done"])
  const assigned = structuredClone(next)
  assigned.cards.find(c => c.id === b.card.id)!.assignee = "Alex"
  expect(boardEvents(next, assigned)).toEqual([{ type: "card.assigned", cardId: b.card.id }])
  expect(boardEvents(assigned, assigned)).toEqual([])
})

// Card my3vhgfz-d-ger1hn: switching a column's Done role is a Done-boundary crossing, for the cards in it and for their
// finished ancestors, even though those cards do not move columns themselves.
test("turning a done column off reopens the cards in it and their finished ancestors, one event each", () => {
  const env = testEnv()
  let board: Board = applyPanelOp(emptyBoard(), { kind: "updateColumn", id: "review", patch: { done: true } }, env)
  const epic = createCard(board, { title: "Epic", issueType: "epic" }, env); board = epic.board
  const story = createCard(board, { title: "Story", parentId: epic.card.id }, env); board = story.board
  const task = createCard(board, { title: "Task", parentId: story.card.id }, env); board = task.board
  const other = createCard(board, { title: "Other", parentId: epic.card.id }, env); board = other.board
  board = moveCard(board, other.card.id, "done", undefined, env)
  board = moveCard(board, task.card.id, "review", undefined, env)
  board = moveCard(board, story.card.id, "done", undefined, env)
  board = moveCard(board, epic.card.id, "done", undefined, env)
  expect(boardEvents(board, board)).toEqual([])
  const next = applyPanelOp(board, { kind: "updateColumn", id: "review", patch: { done: false } }, env)
  const reloaded = decodeBoard(encodeBoard(next)).board
  const events = boardEvents(board, reloaded)
  expect(events.filter(e => e.type === "card.reopened").map(e => (e as { cardId: string }).cardId).sort()).toEqual([epic.card.id, story.card.id, task.card.id].sort())
  expect(events.filter(e => e.type === "card.moved").map(e => (e as { cardId: string }).cardId).sort()).toEqual([epic.card.id, story.card.id].sort())
  expect(events.some(e => (e as { cardId?: string }).cardId === other.card.id)).toBe(false)
  // Switching the same column on again completes exactly the cards in it.
  const back = applyPanelOp(reloaded, { kind: "updateColumn", id: "review", patch: { done: true } }, env)
  expect(boardEvents(reloaded, back).filter(e => e.type === "card.done").map(e => (e as { cardId: string }).cardId)).toEqual([task.card.id])
  expect(boardEvents(back, back)).toEqual([])
})
