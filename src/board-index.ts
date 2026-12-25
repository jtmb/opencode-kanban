import type { Board } from "./model"
import { locationKey, type ProjectLocation } from "./location"

export interface BoardSummary extends ProjectLocation {
  open: number
  inProgress: number
  done: number
  updatedAt: string
}
export type BoardIndex = Record<string, BoardSummary>

export function summarizeBoard(location: ProjectLocation, board: Board, updatedAt: string): BoardSummary {
  const doneCols = new Set(board.columns.filter((column) => column.done).map((column) => column.id))
  const backlog = board.columns.find((column) => !column.done)?.id
  let done = 0, inProgress = 0
  for (const card of board.cards) {
    if (doneCols.has(card.columnId)) done++
    else if (card.columnId !== backlog) inProgress++
  }
  return { ...location, open: board.cards.length - done, inProgress, done, updatedAt }
}

export function decodeIndex(json: string | undefined): BoardIndex {
  try {
    const value: unknown = JSON.parse(json ?? "{}")
    if (!value || typeof value !== "object" || Array.isArray(value)) return {}
    return Object.fromEntries(Object.entries(value).filter(([key, entry]) =>
      entry && typeof entry.server === "string" && typeof entry.directory === "string" && key === locationKey(entry) &&
      typeof entry.updatedAt === "string" && [entry.open, entry.inProgress, entry.done].every((count) => Number.isInteger(count) && count >= 0),
    ))
  } catch {
    return {}
  }
}

export function indexBoard(index: BoardIndex, summary: BoardSummary): BoardIndex {
  const key = locationKey(summary)
  if (index[key]?.updatedAt > summary.updatedAt) return index
  return { ...index, [key]: summary }
}
