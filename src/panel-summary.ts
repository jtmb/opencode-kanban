import type { Board } from "./model"

// Read-only projection. Never pass this document to write, undo, merge or export.
export function panelSummary(board: Board) {
  const totals = new Map<string, number>()
  for (const { cardId } of board.comments) totals.set(cardId, (totals.get(cardId) ?? 0) + 1)
  return {
    doc: JSON.stringify({ ...board, comments: [], activity: [] }),
    commentCounts: JSON.stringify([...totals]),
  }
}
