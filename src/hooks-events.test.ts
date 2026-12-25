import { expect, test } from "bun:test"
import { addComment, createCard, moveCard } from "./board"
import { emptyBoard } from "./model"
import { testEnv } from "./testkit"
import { boardEvents, dueEvents } from "./hooks-events"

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
