import { describe, expect, test } from "bun:test"
import {
  BOARD_COLUMN_GAP,
  BOARD_COLUMN_MIN,
  PANEL_BOARD_STACK,
  PANEL_SHORT_TABS,
  PANEL_STACK,
  PANEL_TIGHT,
  boardMinWidth,
  panelMode,
} from "./responsive"

const mode = (stackToolbar: boolean, stackBoard: boolean, shortTabs = false, tight = false) => ({
  tight,
  shortTabs,
  stackToolbar,
  stackBoard,
})

describe("panel layout", () => {
  test("a ~400px side panel stacks everything, a ~790px panel keeps the wide layout", () => {
    expect(panelMode(400)).toEqual(mode(true, true))
    expect(panelMode(790)).toEqual(mode(false, false))
  })

  test("the breakpoints are container widths, with an unmeasured panel staying wide", () => {
    expect(panelMode(0)).toEqual(mode(false, false))
    expect(panelMode(-20)).toEqual(mode(false, false))
    expect(panelMode(Number.NaN)).toEqual(mode(false, false))
    expect(panelMode(PANEL_TIGHT - 1)).toEqual(mode(true, true, true, true))
    expect(panelMode(PANEL_TIGHT)).toEqual(mode(true, true, true))
    expect(panelMode(PANEL_SHORT_TABS - 1)).toEqual(mode(true, true, true))
    expect(panelMode(PANEL_SHORT_TABS)).toEqual(mode(true, true))
    expect(panelMode(PANEL_BOARD_STACK - 1)).toEqual(mode(true, true))
    expect(panelMode(PANEL_BOARD_STACK)).toEqual(mode(true, false))
    expect(panelMode(PANEL_STACK - 1)).toEqual(mode(true, false))
    expect(panelMode(PANEL_STACK)).toEqual(mode(false, false))
  })

  test("the wide board minimum is the intended column widths plus gaps, never max-content", () => {
    expect(boardMinWidth(0)).toBe(0)
    expect(boardMinWidth(1)).toBe(BOARD_COLUMN_MIN)
    expect(boardMinWidth(4)).toBe(4 * BOARD_COLUMN_MIN + 3 * BOARD_COLUMN_GAP)
    expect(boardMinWidth(4)).toBe(1008)
    expect(boardMinWidth(Number.NaN)).toBe(0)
    expect(boardMinWidth(-2)).toBe(0)
  })
})
