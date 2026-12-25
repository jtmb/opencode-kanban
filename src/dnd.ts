// Pure helpers behind pointer drag and drop and keyboard moves.
import type { Board } from "./model"
import { columnCards } from "./board"

/** Pointer travel before a press becomes a drag (Ingenium PointerSensor distance 8). */
export const DRAG_THRESHOLD = 8

export function passedThreshold(start: { x: number; y: number }, now: { x: number; y: number }) {
  return Math.hypot(now.x - start.x, now.y - start.y) >= DRAG_THRESHOLD
}

/**
 * Where among a column's cards a pointer at `y` drops: before the first card whose vertical midpoint is
 * below the pointer. `rects` are the other cards' rectangles in column order (the dragged card excluded).
 */
export function dropIndex(rects: readonly { top: number; height: number }[], y: number): number {
  for (let i = 0; i < rects.length; i++) {
    const rect = rects[i]!
    if (y < rect.top + rect.height / 2) return i
  }
  return rects.length
}

export interface MoveArgs {
  cardId: string
  columnId: string
  index: number
}

/** The move a drop performs, or undefined when it would leave the card where it is. */
export function resolveDrop(board: Board, cardId: string, columnId: string, index: number): MoveArgs | undefined {
  const card = board.cards.find((c) => c.id === cardId)
  if (!card || !board.columns.some((c) => c.id === columnId)) return undefined
  if (card.columnId === columnId) {
    const current = columnCards(board, columnId).findIndex((c) => c.id === cardId)
    if (current === index) return undefined
  }
  return { cardId, columnId, index }
}

export type Direction = "up" | "down" | "left" | "right"

/**
 * Alt+Arrow moves: up / down within the column, left / right to the neighbouring column's end. `shown` is the
 * drawn cards of the card's column, so up / down step over cards the board hides.
 */
export function keyboardMove(
  board: Board,
  cardId: string,
  direction: Direction,
  shown?: readonly string[],
): MoveArgs | undefined {
  const card = board.cards.find((c) => c.id === cardId)
  if (!card) return undefined
  if (direction === "up" || direction === "down") {
    const ids = shown ?? columnCards(board, card.columnId).map((c) => c.id)
    const current = ids.indexOf(cardId)
    const next = direction === "up" ? current - 1 : current + 1
    if (current < 0 || next < 0 || next >= ids.length) return undefined
    return { cardId, columnId: card.columnId, index: laneIndexToColumnIndex(board, cardId, card.columnId, ids, next) }
  }
  const col = board.columns.findIndex((c) => c.id === card.columnId)
  const target = board.columns[direction === "left" ? col - 1 : col + 1]
  if (!target) return undefined
  return { cardId, columnId: target.id, index: columnCards(board, target.id).length }
}

/**
 * With swimlanes, a drop lands at `laneIndex` among the lane's cards in that column. Converts it to an index
 * among the whole column's cards (the dragged card excluded), so the move keeps every other lane's order.
 */
export function laneIndexToColumnIndex(
  board: Board,
  cardId: string,
  columnId: string,
  laneCardIds: readonly string[],
  laneIndex: number,
): number {
  const column = columnCards(board, columnId).filter((c) => c.id !== cardId)
  // One position lookup per lane card instead of rescanning the column for each.
  const position = new Map(column.map((card, index) => [card.id, index]))
  const lane = laneCardIds.filter((id) => id !== cardId && position.has(id))
  if (!lane.length) return column.length
  if (laneIndex < lane.length) return position.get(lane[laneIndex]!)!
  return position.get(lane[lane.length - 1]!)! + 1
}

/** Keyboard key → direction for Alt+Arrow. */
export function arrowDirection(key: string): Direction | undefined {
  return ({ ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" } as const)[key as "ArrowUp"]
}
