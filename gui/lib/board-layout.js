// Where every card is drawn on the board view: lanes, the cards of each lane and column in board order, and each
// card's position among them. The view draws from it; moves, drops and the card menu read it, so a hidden card is
// never counted (src/ui/board.tsx `lanes`, `laneCards` and `drawn`). Host-free.
const core = require("./core")

const cellKey = (laneKey, columnId) => `${laneKey}\n${columnId}`

function layoutBoard(board, filters, swimlane) {
  const visible = core.boardCards(board, filters, swimlane)
  const lanes = core.groupCards(board, visible, swimlane)
  const cells = new Map()
  const drawn = new Map()
  for (const lane of lanes) {
    for (const column of board.columns) {
      const cards = lane.cards.filter((card) => card.columnId === column.id).sort(core.compareCards)
      cells.set(cellKey(lane.key, column.id), cards)
      const ids = cards.map((card) => card.id)
      ids.forEach((id, index) => drawn.set(id, { ids, index, lane: lane.key, columnId: column.id }))
    }
  }
  return {
    visible,
    lanes,
    drawn,
    /** The cards drawn in one lane's column, in board order. */
    cardsIn: (laneKey, columnId) => cells.get(cellKey(laneKey, columnId)) || [],
  }
}

/**
 * Where a drop lands among the cell's other cards (the dragged card excluded): before or after the card it was
 * dropped on, or at the end for the column itself. Undefined when dropped on itself.
 */
function dropTarget(layout, cardId, laneKey, columnId, targetId, placement) {
  const others = layout.cardsIn(laneKey, columnId).map((card) => card.id).filter((id) => id !== cardId)
  if (!targetId || placement === "inside") return { lane: laneKey, columnId, index: others.length }
  if (targetId === cardId) return undefined
  const at = others.indexOf(targetId)
  if (at < 0) return { lane: laneKey, columnId, index: others.length }
  return { lane: laneKey, columnId, index: at + (placement === "after" ? 1 : 0) }
}

/** The `move` a drop commits, or undefined when the card would stay where it is (board.tsx `finish`). */
function dropMove(board, layout, cardId, target) {
  if (!target) return undefined
  const shown = layout.cardsIn(target.lane, target.columnId).map((card) => card.id)
  if (shown.indexOf(cardId) === target.index) return undefined
  const index = core.laneIndexToColumnIndex(board, cardId, target.columnId, shown, target.index)
  return core.resolveDrop(board, cardId, target.columnId, index)
}

module.exports = { dropMove, dropTarget, layoutBoard }
