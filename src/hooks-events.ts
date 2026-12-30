import type { Board } from "./model"

export type BoardEvent =
  | { type: "card.due"; cardId: string; dueDate: string }
  | { type: "card.created" | "card.done" | "card.reopened" | "card.assigned" | "epic.childrenDone"; cardId: string }
  | { type: "card.moved"; cardId: string; from: string; to: string }
  | { type: "subtask.added"; cardId: string; parentId: string }
  | { type: "card.commented"; cardId: string; commentId: string }

type Occurrence = { cardId: string; dueDate: string }

/** Board dates are calendar days. Use the same UTC boundary on every host.
 * Commit seen and queued events together, never during a dry run. */
export function dueEvents(board: Board, now: number, previous: readonly Occurrence[]) {
  const ids = new Set(board.cards.map(c => c.id))
  const seen = previous.filter(row => ids.has(row.cardId))
  const keys = new Set(seen.map(row => JSON.stringify([row.cardId, row.dueDate])))
  const events: BoardEvent[] = []
  for (const { id: cardId, dueDate } of board.cards) {
    if (!dueDate || !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) continue
    const date = new Date(dueDate + "T00:00:00Z")
    if (!(date.getTime() <= now) || !date.toISOString().startsWith(dueDate)) continue
    const key = JSON.stringify([cardId, dueDate])
    if (keys.has(key)) continue
    keys.add(key)
    seen.push({ cardId, dueDate })
    events.push({ type: "card.due", cardId, dueDate })
  }
  return { events, seen }
}

function snapshot(board: Board) {
  const done = new Set(board.columns.filter(c => c.done).map(c => c.id))
  const cards = new Map(board.cards.map(c => [c.id, c]))
  const complete = new Map<string, boolean>()
  for (const c of board.cards) {
    if (!c.parentId || cards.get(c.parentId)?.issueType !== "epic") continue
    complete.set(c.parentId, complete.get(c.parentId) !== false && done.has(c.columnId))
  }
  return { cards, done, complete }
}

/** Compare committed snapshots. Timed due events are not mutation events. */
export function boardEvents(before: Board, after: Board): BoardEvent[] {
  const prev = snapshot(before)
  const next = snapshot(after)
  const events: BoardEvent[] = []
  for (const card of after.cards) {
    const cardId = card.id
    const old = prev.cards.get(cardId)
    if (!old) events.push({ type: "card.created", cardId })
    else {
      if (old.columnId !== card.columnId) {
        events.push({ type: "card.moved", cardId, from: old.columnId, to: card.columnId })
      }
      // The Done boundary is crossed either by moving a card or by reclassifying its column (card my3vhgfz-d-ger1hn).
      const done = next.done.has(card.columnId)
      if (prev.done.has(old.columnId) !== done) {
        events.push({ type: done ? "card.done" : "card.reopened", cardId })
      }
      if (old.assignee !== card.assignee) events.push({ type: "card.assigned", cardId })
    }
    if (card.parentId && card.parentId !== old?.parentId && next.cards.has(card.parentId)) {
      events.push({ type: "subtask.added", cardId, parentId: card.parentId })
    }
  }
  const seen = new Set(before.comments.map(c => c.id))
  for (const comment of after.comments) {
    if (!seen.has(comment.id) && next.cards.has(comment.cardId)) {
      events.push({ type: "card.commented", cardId: comment.cardId, commentId: comment.id })
    }
  }
  for (const [cardId, done] of next.complete) {
    if (done && !prev.complete.get(cardId)) events.push({ type: "epic.childrenDone", cardId })
  }
  return events
}
