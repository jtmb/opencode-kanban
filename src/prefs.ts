// Saved board preferences (the global `prefs` store value, `{ json: "<text>" }`). Host-free, so the OpenCode 2.6 GUI
// runs the same decoder through gui-core.ts. store.ts re-exports everything here and keeps the effect schema.
import type { SortKey, Swimlane } from "./board"
import { locationKey, type ProjectLocation } from "./location"

export type View = "board" | "list" | "timeline"
/** A board the owner chose to reopen, keyed by `locationKey` of the project it was chosen from. */
export type BoardPins = Record<string, ProjectLocation>
export interface Prefs {
  density: "rich" | "compact"
  swimlane: Swimlane
  sortKey: SortKey
  sortDir: "asc" | "desc"
  /** List subtasks under their parent card on the board. */
  subtasks: boolean
  /** Opt-in remembered boards. A project without an entry keeps opening its own board. */
  pins?: BoardPins
}
export const DEFAULT_PREFS: Prefs = { density: "rich", swimlane: "none", sortKey: "updated", sortDir: "desc", subtasks: true }

/** Keeps only well-formed pins, so a hand-edited preference cannot name a broken location. */
function decodePins(value: unknown): BoardPins | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const pins: BoardPins = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!key || !entry || typeof entry !== "object" || Array.isArray(entry)) continue
    const { server, directory } = entry as { server?: unknown; directory?: unknown }
    if (typeof server !== "string" || !server || typeof directory !== "string" || !directory) continue
    pins[key] = { server, directory }
  }
  return Object.keys(pins).length ? pins : undefined
}

export function decodePrefs(json: string | undefined): Prefs {
  try {
    const value = JSON.parse(json || "{}") as Partial<Prefs>
    const pins = decodePins(value.pins)
    return {
      density: value.density === "compact" ? "compact" : "rich",
      swimlane: (["none", "assignee", "priority", "type", "epic"] as const).includes(value.swimlane as Swimlane)
        ? (value.swimlane as Swimlane)
        : "none",
      sortKey: (["title", "column", "priority", "type", "assignee", "due", "updated"] as const).includes(
        value.sortKey as SortKey,
      )
        ? (value.sortKey as SortKey)
        : DEFAULT_PREFS.sortKey,
      sortDir: value.sortDir === "asc" ? "asc" : "desc",
      subtasks: value.subtasks !== false,
      ...(pins ? { pins } : {}),
    }
  } catch {
    return { ...DEFAULT_PREFS }
  }
}

/** The board remembered for a project, if the owner pinned one. */
export function pinnedBoard(prefs: Prefs, source: ProjectLocation): ProjectLocation | undefined {
  return prefs.pins?.[locationKey(source)]
}

/** Sets or clears one project's remembered board and leaves every other project's entry alone. */
export function pinBoard(prefs: Prefs, source: ProjectLocation, target?: ProjectLocation): Prefs {
  const pins: BoardPins = { ...prefs.pins }
  const key = locationKey(source)
  if (target) pins[key] = { server: target.server, directory: target.directory }
  else delete pins[key]
  const next: Prefs = { ...prefs }
  if (Object.keys(pins).length) next.pins = pins
  else delete next.pins
  return next
}
