import { describe, expect, test } from "bun:test"
import { createCard, moveCard } from "./board"
import { arrowDirection, dropIndex, keyboardMove, laneIndexToColumnIndex, passedThreshold, resolveDrop } from "./dnd"
import { emptyBoard, type Board } from "./model"
import { testEnv } from "./testkit"

function board3() {
  const env = testEnv()
  let board: Board = emptyBoard()
  const ids: string[] = []
  for (const title of ["A", "B", "C"]) {
    const r = createCard(board, { title }, env)
    board = r.board
    ids.push(r.card.id)
  }
  return { board, ids, env }
}

describe("drag and drop", () => {
  test("a press becomes a drag after 8px of travel", () => {
    expect(passedThreshold({ x: 0, y: 0 }, { x: 5, y: 5 })).toBe(false)
    expect(passedThreshold({ x: 0, y: 0 }, { x: 6, y: 6 })).toBe(true)
  })
  test("drop index follows card midpoints", () => {
    const rects = [{ top: 0, height: 40 }, { top: 48, height: 40 }]
    expect(dropIndex(rects, 5)).toBe(0)
    expect(dropIndex(rects, 30)).toBe(1)
    expect(dropIndex(rects, 80)).toBe(2)
    expect(dropIndex([], 10)).toBe(0)
  })
  test("a drop onto another column becomes move arguments", () => {
    const { board, ids } = board3()
    expect(resolveDrop(board, ids[0]!, "review", 0)).toEqual({ cardId: ids[0]!, columnId: "review", index: 0 })
  })
  test("dropping a card back where it was is not a move", () => {
    const { board, ids } = board3()
    expect(resolveDrop(board, ids[1]!, "todo", 1)).toBeUndefined()
    expect(resolveDrop(board, ids[1]!, "todo", 0)).toBeDefined()
  })
  test("a drop into an unknown column is ignored", () => {
    const { board, ids } = board3()
    expect(resolveDrop(board, ids[0]!, "nope", 0)).toBeUndefined()
  })
  test("applying a resolved drop reorders the column", () => {
    const { board, ids, env } = board3()
    const args = resolveDrop(board, ids[2]!, "todo", 0)!
    const next = moveCard(board, args.cardId, args.columnId, args.index, env)
    expect(next.cards.filter((c) => c.columnId === "todo").sort((a, b) => (a.rank < b.rank ? -1 : 1)).map((c) => c.title)).toEqual(["C", "A", "B"])
  })
})

describe("swimlane drops", () => {
  test("a lane index maps to the right whole-column index", () => {
    const { board, ids } = board3()
    // lane holds A and C; B is in another lane
    const lane = [ids[0]!, ids[2]!]
    expect(laneIndexToColumnIndex(board, "new", "todo", lane, 0)).toBe(0)
    expect(laneIndexToColumnIndex(board, "new", "todo", lane, 1)).toBe(2)
    expect(laneIndexToColumnIndex(board, "new", "todo", lane, 2)).toBe(3)
    expect(laneIndexToColumnIndex(board, "new", "review", [], 0)).toBe(0)
  })
  test("interleaved lane cards map to their full-column positions", () => {
    const { board, ids } = board3()
    // The lane order differs from the column order: B is drawn between A and C.
    const lane = [ids[1]!, ids[0]!, ids[2]!]
    expect(laneIndexToColumnIndex(board, "new", "todo", lane, 0)).toBe(1)
    expect(laneIndexToColumnIndex(board, "new", "todo", lane, 1)).toBe(0)
    expect(laneIndexToColumnIndex(board, "new", "todo", lane, 2)).toBe(2)
    // Past the end lands after the lane's last card in the column.
    expect(laneIndexToColumnIndex(board, "new", "todo", lane, 3)).toBe(3)
  })
  test("the dragged card and lane cards missing from the column are skipped", () => {
    const { board, ids } = board3()
    // The lane lists the dragged card and a card the column does not hold.
    const lane = [ids[1]!, "hidden", ids[0]!, ids[2]!]
    expect(laneIndexToColumnIndex(board, ids[1]!, "todo", lane, 0)).toBe(0)
    expect(laneIndexToColumnIndex(board, ids[1]!, "todo", lane, 1)).toBe(1)
    expect(laneIndexToColumnIndex(board, ids[1]!, "todo", lane, 2)).toBe(2)
  })
})

describe("keyboard moves", () => {
  test("Alt+Arrow keys map to directions", () => {
    expect(arrowDirection("ArrowLeft")).toBe("left")
    expect(arrowDirection("Enter")).toBeUndefined()
  })
  test("up and down stay in the column and stop at its ends", () => {
    const { board, ids } = board3()
    expect(keyboardMove(board, ids[1]!, "up")).toEqual({ cardId: ids[1]!, columnId: "todo", index: 0 })
    expect(keyboardMove(board, ids[1]!, "down")).toEqual({ cardId: ids[1]!, columnId: "todo", index: 2 })
    expect(keyboardMove(board, ids[0]!, "up")).toBeUndefined()
    expect(keyboardMove(board, ids[2]!, "down")).toBeUndefined()
  })
  test("up and down step over cards the board does not draw", () => {
    const { board, ids } = board3()
    const shown = [ids[0]!, ids[2]!]
    expect(keyboardMove(board, ids[2]!, "up", shown)).toEqual({ cardId: ids[2]!, columnId: "todo", index: 0 })
    expect(keyboardMove(board, ids[0]!, "down", shown)).toEqual({ cardId: ids[0]!, columnId: "todo", index: 2 })
    expect(keyboardMove(board, ids[0]!, "up", shown)).toBeUndefined()
    expect(keyboardMove(board, ids[2]!, "down", shown)).toBeUndefined()
  })
  test("left and right go to the neighbouring column's end", () => {
    const { board, ids } = board3()
    expect(keyboardMove(board, ids[0]!, "right")).toEqual({ cardId: ids[0]!, columnId: "in_progress", index: 0 })
    expect(keyboardMove(board, ids[0]!, "left")).toBeUndefined()
  })
})
