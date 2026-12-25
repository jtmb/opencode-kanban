// Container-width breakpoints for the side panel. Kept free of JSX so the mapping is unit-testable
// with Bun's plain TypeScript loader.
/** Below this content width the All boards tab is just "All", so four tabs and the tools fit one row. */
export const PANEL_SHORT_TABS = 400
/** Below this content width New card is an icon and the toolbar's tools take a row under the tabs: together they no longer fit. */
export const PANEL_TIGHT = 340
/** Below this content width the search field folds into an icon. */
export const PANEL_STACK = 740
/** Below this content width the board switches from horizontal columns to a vertical stack. */
export const PANEL_BOARD_STACK = 560
/** The narrowest a horizontal board column may be. */
export const BOARD_COLUMN_MIN = 240
/** The gap between horizontal board columns. */
export const BOARD_COLUMN_GAP = 16

export type PanelMode = { tight: boolean; shortTabs: boolean; stackToolbar: boolean; stackBoard: boolean }

/**
 * The minimum width of a horizontal board: every column at its intended minimum plus the gaps. Used as a
 * definite `min-width` so a long card title cannot inflate a `1fr` track or the board's max-content width.
 */
export function boardMinWidth(columns: number): number {
  const count = Number.isFinite(columns) ? Math.max(0, Math.floor(columns)) : 0
  return count * BOARD_COLUMN_MIN + Math.max(0, count - 1) * BOARD_COLUMN_GAP
}

export function panelMode(width: number): PanelMode {
  const value = Number.isFinite(width) && width > 0 ? width : 0
  return {
    tight: value > 0 && value < PANEL_TIGHT,
    shortTabs: value > 0 && value < PANEL_SHORT_TABS,
    stackToolbar: value > 0 && value < PANEL_STACK,
    stackBoard: value > 0 && value < PANEL_BOARD_STACK,
  }
}
