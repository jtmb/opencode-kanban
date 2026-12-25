// Card 31 (owner 2026-12-17): export a board to a file and import it into this or another project or machine.
// Pure functions only: the panel saves and reads the file, and the server applies the result with the `import` op.
import { BOARD_VERSION, type Board, migrate } from "./model"

export const BOARD_FILE_FORMAT = "veyra-kanban-board"
export const BOARD_FILE_VERSION = 1
/** A board file larger than this is refused before it is parsed. */
export const BOARD_FILE_MAX_BYTES = 20 * 1024 * 1024

export type BoardFile = {
  format: typeof BOARD_FILE_FORMAT
  version: number
  exportedAt: string
  source: { label: string | null }
  board: Board
}

export type ImportMode = "merge" | "replace"

/** The file text for a board. Everything the board stores is included, so a round trip is lossless. */
export function exportBoard(board: Board, options: { label?: string | null; now?: Date } = {}): string {
  const file: BoardFile = {
    format: BOARD_FILE_FORMAT,
    version: BOARD_FILE_VERSION,
    exportedAt: (options.now ?? new Date()).toISOString(),
    source: { label: options.label ?? null },
    board,
  }
  return `${JSON.stringify(file, null, 1)}\n`
}

/** A file name such as `kanban-veyra-opencode-2026-12-17.json`. */
export function exportFileName(label: string | null | undefined, now = new Date()) {
  const slug = (label ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60)
  return `kanban-${slug || "board"}-${now.toISOString().slice(0, 10)}.json`
}

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"])

/**
 * The text's size in UTF-8 bytes, without TextEncoder: the 2.6 Psychoscript GUI runs this module in a sandbox with
 * no DOM or Node built-ins. A lone surrogate counts 3 bytes, as TextEncoder encodes it (U+FFFD).
 */
export function utf8ByteLength(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i++
      } else bytes += 3
    } else bytes += 3
  }
  return bytes
}

export type ParsedBoardFile = { ok: true; board: Board; exportedAt: string | null; label: string | null } | { ok: false; error: string }

/** Reads an untrusted board file. Never throws; the error says what is wrong in plain words. */
export function parseBoardFile(text: string): ParsedBoardFile {
  if (typeof text !== "string" || !text.trim()) return { ok: false, error: "The file is empty." }
  if (utf8ByteLength(text) > BOARD_FILE_MAX_BYTES) return { ok: false, error: `The file is larger than ${BOARD_FILE_MAX_BYTES / 1024 / 1024} MB.` }
  let value: unknown
  try {
    // Keys that could reach an object's prototype are dropped while parsing.
    value = JSON.parse(text, (key, item) => (UNSAFE_KEYS.has(key) ? undefined : item))
  } catch (error) {
    return { ok: false, error: `The file is not valid JSON (${(error as Error).message}).` }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, error: "The file is not a Kanban board export." }
  const file = value as Record<string, unknown>
  if (file.format !== BOARD_FILE_FORMAT) return { ok: false, error: "The file is not a Kanban board export (its format is not veyra-kanban-board)." }
  if (typeof file.version !== "number" || !Number.isInteger(file.version) || file.version < 1) return { ok: false, error: "The file has no valid format version." }
  if (file.version > BOARD_FILE_VERSION) return { ok: false, error: `The file was written by a newer Kanban (format ${file.version}); update the plugin to import it.` }
  const raw = file.board
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "The file has no board." }
  const boardVersion = (raw as { version?: unknown }).version
  if (typeof boardVersion === "number" && boardVersion > BOARD_VERSION) return { ok: false, error: `The board inside was written by a newer Kanban (board format ${boardVersion}).` }
  const board = migrate(raw)
  const source = file.source && typeof file.source === "object" ? (file.source as Record<string, unknown>) : {}
  return {
    ok: true,
    board,
    exportedAt: typeof file.exportedAt === "string" ? file.exportedAt : null,
    label: typeof source.label === "string" ? source.label : null,
  }
}

type Count = { add: number; existing: number }
export type ImportPreview = {
  columns: Count
  fields: Count
  cards: Count
  comments: Count
  links: Count
  activity: Count
  notifications: Count
  /** Cards on this board that a replace would remove. */
  replaceRemoves: number
}

const ids = <T extends { id: string }>(items: readonly T[]) => new Set(items.map((item) => item.id))
const count = <T extends { id: string }>(current: readonly T[], incoming: readonly T[]): Count => {
  const have = ids(current)
  const existing = incoming.filter((item) => have.has(item.id)).length
  return { add: incoming.length - existing, existing }
}

/** What an import would do, for the confirmation shown before anything is written. */
export function previewImport(current: Board, incoming: Board): ImportPreview {
  const kept = ids(incoming.cards)
  // "New" is what a merge really adds (review suggestion): items it drops, such as comments of absent cards, are not
  // promised. "Already here" counts file items whose ID this board has.
  const merged = applyImport(current, incoming, "merge")
  const real = <T extends { id: string }>(now: readonly T[], after: readonly T[], file: readonly T[]): Count =>
    ({ add: after.length - now.length, existing: count(now, file).existing })
  return {
    columns: real(current.columns, merged.columns, incoming.columns),
    fields: real(current.customFieldDefs, merged.customFieldDefs, incoming.customFieldDefs),
    cards: real(current.cards, merged.cards, incoming.cards),
    comments: real(current.comments, merged.comments, incoming.comments),
    links: real(current.links, merged.links, incoming.links),
    activity: real(current.activity, merged.activity, incoming.activity),
    notifications: real(current.notifications, merged.notifications, incoming.notifications),
    replaceRemoves: current.cards.filter((card) => !kept.has(card.id)).length,
  }
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

/**
 * The board after an import. `replace` makes this board an exact copy of the file. `merge` adds what is missing and
 * keeps everything already here: an item whose ID already exists is left as it is, a card whose column is missing
 * lands in the first column, and comments, links and activity of cards that do not exist are dropped.
 */
export function applyImport(current: Board, incoming: Board, mode: ImportMode): Board {
  if (mode === "replace") return clone(incoming)
  const next = clone(current)
  const add = <T extends { id: string }>(target: T[], items: readonly T[], keep: (item: T) => boolean = () => true) => {
    const have = ids(target)
    for (const item of items) if (!have.has(item.id) && keep(item)) { target.push(clone(item)); have.add(item.id) }
  }
  // A new column goes after the nearest column before it in the file that exists here, so the file's order holds.
  for (const [index, column] of incoming.columns.entries()) {
    if (next.columns.some((c) => c.id === column.id)) continue
    let at = 0
    for (let k = index - 1; k >= 0; k--) {
      const found = next.columns.findIndex((c) => c.id === incoming.columns[k]!.id)
      if (found >= 0) { at = found + 1; break }
    }
    next.columns.splice(at, 0, clone(column))
  }
  add(next.customFieldDefs, incoming.customFieldDefs)
  const columnIds = ids(next.columns)
  const fallback = next.columns[0]?.id ?? "todo"
  const before = ids(next.cards)
  add(next.cards, incoming.cards)
  for (const card of next.cards) if (!before.has(card.id) && !columnIds.has(card.columnId)) card.columnId = fallback
  const cardIds = ids(next.cards)
  // A parent that does not exist here becomes no parent, so an imported subtask is never orphaned.
  for (const card of next.cards) if (!before.has(card.id) && card.parentId && !cardIds.has(card.parentId)) card.parentId = null
  const onBoard = (item: { cardId: string }) => cardIds.has(item.cardId)
  add(next.comments, incoming.comments, onBoard)
  add(next.links, incoming.links, (link) => onBoard(link) && cardIds.has(link.linkedId))
  add(next.activity, incoming.activity, onBoard)
  add(next.notifications, incoming.notifications, onBoard)
  return next
}

export type SessionRemap = {
  /** Old session ID → its ID on the board's new server (a project move's chat ID map). */
  readonly sessionMap: Readonly<Record<string, string>>
  /** The window's server key for chats that moved, written on every remapped card link. */
  readonly server?: string
}

/**
 * A board whose chat references follow a project move (Swarm card 06.5): every card session link and comment author
 * whose session is in the map gets the session's new ID, and a remapped link gets the new server key. References to
 * chats that did not move are left as they are. Returns the counts, for the move's report.
 */
export function remapSessions(board: Board, remap: SessionRemap): { board: Board; links: number; comments: number } {
  const next = clone(board)
  const map = new Map(Object.entries(remap.sessionMap))
  let links = 0, comments = 0
  for (const card of next.cards) {
    for (const link of card.sessions) {
      const to = map.get(link.sessionID)
      if (to === undefined) continue
      link.sessionID = to
      if (remap.server !== undefined) link.server = remap.server
      links++
    }
  }
  for (const comment of next.comments) {
    const to = comment.sessionID === undefined ? undefined : map.get(comment.sessionID)
    if (to === undefined) continue
    comment.sessionID = to
    comments++
  }
  return { board: next, links, comments }
}

/** One line per kind for the confirmation dialog. */
export function previewText(preview: ImportPreview, mode: ImportMode): string {
  const line = (label: string, c: Count) => `${label}: ${c.add} new${c.existing ? `, ${c.existing} already here` : ""}`
  const rows = [
    line("Cards", preview.cards), line("Columns", preview.columns), line("Comments", preview.comments),
    line("Links", preview.links), line("Custom fields", preview.fields),
  ]
  return mode === "replace"
    ? [`Replace this board with the file's ${preview.cards.add + preview.cards.existing} cards.`,
       preview.replaceRemoves ? `${preview.replaceRemoves} ${preview.replaceRemoves === 1 ? "card on this board is" : "cards on this board are"} not in the file and will be removed.` : "No card on this board is removed.",
       "You can undo right after."].join("\n")
    : [...rows, "Items already here are kept as they are."].join("\n")
}
