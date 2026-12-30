// Pure board operations. Every mutation takes a board and returns a new one; nothing here touches the host.
// Semantics follow Ingenium `ingenium-core/lib/tools/tasks.ts` and the dashboard components (see docs/PORTING.md).
import {
  type Activity,
  type ActivityType,
  type Board,
  type Card,
  type Column,
  type Comment,
  type CustomFieldDef,
  type FieldType,
  type IssueType,
  type Link,
  type LinkType,
  type Priority,
  PRIORITY_LABEL,
  PRIORITY_WEIGHT,
  ISSUE_TYPE_LABEL,
  type SessionLink,
} from "./model"

export interface Env {
  now(): string
  id(): string
  actor: string
}

let counter = 0
export function defaultEnv(actor = "me"): Env {
  return {
    now: () => new Date().toISOString(),
    id: () => `${Date.now().toString(36)}-${(counter++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    actor,
  }
}

export class BoardError extends Error {}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

// ── Ranks ──────────────────────────────────────────────────────────────────────────────────────────

const DIGITS = "0123456789abcdefghijklmnopqrstuvwxyz"

/**
 * A string that sorts strictly between `a` and `b` (either may be missing for an open end).
 * Generated ranks never end in "0", so there is always room before them.
 */
export function rankBetween(a?: string, b?: string): string {
  const lo = a ?? ""
  let hi = b ?? ""
  if (hi && lo >= hi) throw new BoardError(`rank ${lo} is not below ${hi}`)
  let out = ""
  for (let i = 0; ; i++) {
    const da = i < lo.length ? DIGITS.indexOf(lo[i]!) : 0
    const db = hi ? (i < hi.length ? DIGITS.indexOf(hi[i]!) : 0) : DIGITS.length
    if (da === db) {
      out += DIGITS[da]
      continue
    }
    const mid = Math.floor((da + db) / 2)
    if (mid > da) return out + DIGITS[mid]
    out += DIGITS[da]
    hi = ""
  }
}

/** Evenly spaced fixed-width ranks for `count` items. */
export function spreadRanks(count: number): string[] {
  let width = 1
  while (DIGITS.length ** width <= count + 1) width++
  const space = DIGITS.length ** width
  return Array.from({ length: count }, (_, index) => {
    let value = Math.floor(((index + 1) * space) / (count + 1))
    let text = ""
    for (let w = 0; w < width; w++) {
      text = DIGITS[value % DIGITS.length] + text
      value = Math.floor(value / DIGITS.length)
    }
    return text.replace(/0+$/, "") || DIGITS[1]!
  })
}

export function compareCards(a: Card, b: Card): number {
  if (a.rank !== b.rank) {
    if (!a.rank) return 1
    if (!b.rank) return -1
    return a.rank < b.rank ? -1 : 1
  }
  return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0
}

export function columnCards(board: Board, columnId: string): Card[] {
  return board.cards.filter((card) => card.columnId === columnId).sort(compareCards)
}

/** Rewrites the ranks of one column evenly, keeping its order. */
export function rebalanceColumn(board: Board, columnId: string): Board {
  const next = clone(board)
  const ordered = columnCards(next, columnId)
  const ranks = spreadRanks(ordered.length)
  ordered.forEach((card, index) => {
    card.rank = ranks[index]!
  })
  return next
}

// ── Lookups ────────────────────────────────────────────────────────────────────────────────────────

export function findColumn(board: Board, id: string): Column | undefined {
  return board.columns.find((column) => column.id === id)
}

// Per-board lookup index. A panel draw asks about every card of a board (its counts, its parent chain), and a scan
// of the whole board per card made one draw of a 470-card, 4,235-comment board take 145 ms inside Desktop 2.6.4's
// script engine, and past its 250 ms "ran longer than 250ms without awaiting" limit on a busy machine (2026-12-19).
// One slot is kept, for the board last asked about. It is reused only while the board and its cards, comments and
// links arrays are the same objects with the same lengths, and `getCard` checks every hit against the array, so a
// card replaced in place is never returned stale. (A single slot, not a WeakMap: the window engine is not ES2015+.)
interface BoardIndex {
  board: Board
  cards: Card[]
  cardCount: number
  comments: readonly unknown[]
  commentCount: number
  links: readonly unknown[]
  linkCount: number
  position: Map<string, number>
}
let lastIndex: BoardIndex | undefined

function boardIndex(board: Board): BoardIndex {
  const hit = lastIndex
  if (hit && hit.board === board && hit.cards === board.cards && hit.cardCount === board.cards.length &&
    hit.comments === board.comments && hit.commentCount === board.comments.length &&
    hit.links === board.links && hit.linkCount === board.links.length) return hit
  const position = new Map<string, number>()
  board.cards.forEach((card, index) => {
    if (!position.has(card.id)) position.set(card.id, index)
  })
  lastIndex = {
    board, cards: board.cards, cardCount: board.cards.length, comments: board.comments, commentCount: board.comments.length,
    links: board.links, linkCount: board.links.length, position,
  }
  return lastIndex
}

export function getCard(board: Board, id: string): Card | undefined {
  const at = boardIndex(board).position.get(id)
  const card = at === undefined ? undefined : board.cards[at]
  if (card && card.id === id) return card
  return board.cards.find((item) => item.id === id)
}

function requireCard(board: Board, id: string): Card {
  const card = getCard(board, id)
  if (!card) throw new BoardError("That card is not in this project's board.")
  return card
}

export function isDoneColumn(board: Board, columnId: string) {
  return !!findColumn(board, columnId)?.done
}

/** Resolves a card from an id, an id prefix, an exact title, or a unique title substring. */
export function findCard(board: Board, query: string): Card | undefined {
  const q = query.trim()
  if (!q) return undefined
  const lower = q.toLowerCase()
  return (
    board.cards.find((card) => card.id === q) ??
    board.cards.find((card) => card.id.startsWith(q)) ??
    board.cards.find((card) => card.title.toLowerCase() === lower) ??
    (() => {
      const matches = board.cards.filter((card) => card.title.toLowerCase().includes(lower))
      return matches.length === 1 ? matches[0] : undefined
    })()
  )
}

// ── Activity ───────────────────────────────────────────────────────────────────────────────────────

function log(board: Board, env: Env, cardId: string, type: ActivityType, payload: Record<string, unknown> = {}) {
  const entry: Activity = { id: env.id(), cardId, actor: env.actor, type, payload, at: env.now() }
  board.activity.push(entry)
  // Keep the log bounded per board.
  if (board.activity.length > 2000) board.activity.splice(0, board.activity.length - 2000)
}

export function activityFor(board: Board, cardId: string): Activity[] {
  return board.activity.filter((entry) => entry.cardId === cardId).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
}

const FIELD_LABEL: Record<string, string> = {
  title: "title",
  description: "description",
  priority: "priority",
  issueType: "type",
  assignee: "assignee",
  parentId: "parent",
  startDate: "start date",
  dueDate: "due date",
  estimateMinutes: "estimate",
  spentMinutes: "time spent",
  remainingMinutes: "time remaining",
  customFields: "custom fields",
  completedAt: "completion",
}

export function describeActivity(board: Board, entry: Activity): string {
  const movedColumn = (snapshot: unknown, id: unknown) => {
    const columnId = typeof id === "string" ? id : undefined
    const columnName = typeof snapshot === "string" ? snapshot : columnId ? findColumn(board, columnId)?.name : undefined
    if (columnName && columnId) return `${columnName} (${columnId})`
    return columnName ?? columnId ?? "unknown column"
  }
  const p = entry.payload
  switch (entry.type) {
    case "created":
      return `${entry.actor} created the card`
    case "moved":
      return `${entry.actor} moved it from ${movedColumn(p.fromName, p.from)} to ${movedColumn(p.toName, p.to)}`
    case "edited":
      return `${entry.actor} edited ${Array.isArray(p.fields) ? p.fields.map((f) => FIELD_LABEL[String(f)] ?? String(f)).join(", ") : "the card"}`
    case "commented":
      return `${entry.actor} commented`
    case "linked":
      return `${entry.actor} linked ${String(p.type ?? "").replace("_", " ")} ${String(p.title ?? "")}`.trim()
    case "unlinked":
      return `${entry.actor} removed a link to ${String(p.title ?? "a card")}`
    case "session_started":
      return `${entry.actor} started a session: ${String(p.title ?? "")}`.trim()
  }
}

// ── Cards ──────────────────────────────────────────────────────────────────────────────────────────

export interface CardInput {
  title: string
  columnId?: string
  description?: string
  priority?: Priority
  issueType?: IssueType
  assignee?: string
  parentId?: string | null
  startDate?: string | null
  dueDate?: string | null
  estimateMinutes?: number | null
  customFields?: Record<string, unknown>
}

/**
 * A Done card never has open work under it. When card `id` is open, every Done card above it moves back to In Progress
 * (or to the open card's own column on a board without one). Called by every change that can put an open card under a
 * Done one, so the agent tools, the panel, bulk edits and hooks all follow it.
 */
function reopenAbove(board: Board, id: string, env: Env): Board {
  const card = requireCard(board, id)
  if (isDoneColumn(board, card.columnId)) return board
  const target = board.columns.find((column) => !column.done && column.id === "in_progress")
    ?? board.columns.find((column) => !column.done && column.name.trim().toLowerCase() === "in progress")
  let next = board
  for (const parent of ancestors(board, card)) {
    if (isDoneColumn(next, requireCard(next, parent.id).columnId)) next = moveCard(next, parent.id, target?.id ?? card.columnId, undefined, env)
  }
  return next
}

/** The cards a change to `id` took out of Done besides `id` itself. */
export function reopenedCards(before: Board, after: Board, id: string): string[] {
  return before.cards.filter((card) => {
    if (card.id === id || !isDoneColumn(before, card.columnId)) return false
    const now = getCard(after, card.id)
    return !!now && !isDoneColumn(after, now.columnId)
  }).map((card) => card.id)
}

export function createCard(board: Board, input: CardInput, env: Env): { board: Board; card: Card } {
  const title = input.title.trim()
  if (!title) throw new BoardError("A card needs a title.")
  const next = clone(board)
  const columnId = input.columnId && findColumn(next, input.columnId) ? input.columnId : next.columns[0]?.id
  if (!columnId) throw new BoardError("The board has no columns.")
  // Indexing, not `.at(-1)` (ES2022): the 2.6 GUI runs this file at the ES2019 library level.
  const inColumn = columnCards(next, columnId)
  const last = inColumn[inColumn.length - 1]
  const now = env.now()
  const card: Card = {
    id: env.id(),
    columnId,
    rank: rankBetween(last?.rank || undefined, undefined),
    title,
    description: input.description ?? "",
    priority: input.priority ?? "none",
    issueType: input.issueType ?? "task",
    assignee: (input.assignee ?? "").trim(),
    parentId: input.parentId ?? null,
    startDate: input.startDate ?? null,
    dueDate: input.dueDate ?? null,
    estimateMinutes: input.estimateMinutes ?? null,
    spentMinutes: 0,
    // Ingenium createTask writes the estimate into remaining as well.
    remainingMinutes: input.estimateMinutes ?? null,
    customFields: input.customFields ?? {},
    sessions: [],
    createdAt: now,
    updatedAt: now,
    completedAt: isDoneColumn(next, columnId) ? now : null,
  }
  if (card.parentId) assertParent(next, card.id, card.parentId)
  next.cards.push(card)
  log(next, env, card.id, "created", { column: columnId })
  return { board: card.parentId ? reopenAbove(next, card.id, env) : next, card }
}

export type CardPatch = Partial<Omit<Card, "id" | "createdAt" | "updatedAt" | "sessions" | "rank">>

const EDITABLE: readonly (keyof CardPatch)[] = [
  "title",
  "description",
  "priority",
  "issueType",
  "assignee",
  "parentId",
  "startDate",
  "dueDate",
  "estimateMinutes",
  "spentMinutes",
  "remainingMinutes",
  "customFields",
  "columnId",
  "completedAt",
]

export function updateCard(board: Board, id: string, patch: CardPatch, env: Env): Board {
  let next = clone(board)
  const card = requireCard(next, id)
  if (patch.title !== undefined && !patch.title.trim()) throw new BoardError("A card needs a title.")
  if (patch.parentId) assertParent(next, id, patch.parentId)
  for (const key of ["estimateMinutes", "spentMinutes", "remainingMinutes"] as const) {
    const value = patch[key]
    if (typeof value === "number" && (value < 0 || !Number.isFinite(value))) {
      throw new BoardError("Minutes must be zero or more.")
    }
  }
  const changed: string[] = []
  const { columnId, ...rest } = patch
  for (const key of EDITABLE) {
    if (key === "columnId" || !(key in rest)) continue
    const value = (rest as Record<string, unknown>)[key]
    if (JSON.stringify(value) === JSON.stringify((card as unknown as Record<string, unknown>)[key])) continue
    ;(card as unknown as Record<string, unknown>)[key] = key === "title" || key === "assignee" ? String(value).trim() : value
    changed.push(key)
  }
  if (changed.length) {
    card.updatedAt = env.now()
    log(next, env, id, "edited", { fields: changed })
  }
  if (columnId && columnId !== card.columnId) next = moveCard(next, id, columnId, undefined, env)
  return changed.includes("parentId") ? reopenAbove(next, id, env) : next
}

export function deleteCard(board: Board, id: string): Board {
  const next = clone(board)
  requireCard(next, id)
  next.cards = next.cards.filter((card) => card.id !== id)
  for (const card of next.cards) if (card.parentId === id) card.parentId = null
  next.comments = next.comments.filter((comment) => comment.cardId !== id)
  next.activity = next.activity.filter((entry) => entry.cardId !== id)
  next.links = next.links.filter((link) => link.cardId !== id && link.linkedId !== id)
  next.notifications = next.notifications.filter((n) => n.cardId !== id)
  return next
}

/**
 * Moves a card to `columnId` at `index` among that column's other cards (end when omitted).
 * Entering a done column stamps `completedAt`; leaving one clears it (Ingenium `moveTask`).
 */
export function moveCard(board: Board, id: string, columnId: string, index: number | undefined, env: Env): Board {
  let next = clone(board)
  const card = requireCard(next, id)
  if (!findColumn(next, columnId)) throw new BoardError("That column no longer exists.")
  const from = card.columnId
  const siblings = columnCards(next, columnId).filter((other) => other.id !== id)
  const at = index === undefined ? siblings.length : Math.max(0, Math.min(index, siblings.length))
  const prev = siblings[at - 1]
  const after = siblings[at]
  let rank: string
  try {
    rank = rankBetween(prev?.rank || undefined, after?.rank || undefined)
  } catch {
    next = rebalanceColumn(next, columnId)
    return moveCard(next, id, columnId, index, env)
  }
  const target = requireCard(next, id)
  if (from === columnId && target.rank === rank) return board
  target.rank = rank
  target.columnId = columnId
  if (from !== columnId) {
    const done = isDoneColumn(next, columnId)
    target.completedAt = done ? (target.completedAt ?? env.now()) : null
    target.updatedAt = env.now()
    const fromName = findColumn(next, from)?.name
    const toName = findColumn(next, columnId)?.name
    log(next, env, id, "moved", {
      from, to: columnId,
      ...(fromName !== undefined && { fromName }),
      ...(toName !== undefined && { toName }),
    })
  }
  void card
  return from !== columnId && target.parentId ? reopenAbove(next, id, env) : next
}

export function bulkMove(board: Board, ids: readonly string[], columnId: string, env: Env): Board {
  let next = board
  for (const id of ids) next = moveCard(next, id, columnId, undefined, env)
  return next
}

export function bulkSet(
  board: Board,
  ids: readonly string[],
  patch: { priority?: Priority; assignee?: string },
  env: Env,
): Board {
  let next = board
  for (const id of ids) next = updateCard(next, id, patch, env)
  return next
}

export function linkSession(board: Board, id: string, link: SessionLink, env: Env): Board {
  const next = clone(board)
  const card = requireCard(next, id)
  card.sessions.push(link)
  card.updatedAt = env.now()
  log(next, env, id, "session_started", { sessionID: link.sessionID, title: link.title })
  return next
}

/** The prompt a new session starts with: title, then description. */
export function sessionPrompt(card: Card): string {
  return card.description.trim() ? `${card.title}\n\n${card.description.trim()}` : card.title
}

// ── Search, filters, swimlanes ─────────────────────────────────────────────────────────────────────

export interface Filters {
  query?: string
  priorities?: readonly Priority[]
  types?: readonly IssueType[]
  assignees?: readonly string[]
}

/** Case-insensitive substring over title and description (Ingenium page.tsx). */
export function matchesQuery(card: Card, query: string) {
  const q = query.trim().toLowerCase()
  if (!q) return true
  return card.title.toLowerCase().includes(q) || card.description.toLowerCase().includes(q)
}

export function filterCards(cards: readonly Card[], filters: Filters): Card[] {
  return cards.filter(
    (card) =>
      matchesQuery(card, filters.query ?? "") &&
      (!filters.priorities?.length || filters.priorities.includes(card.priority)) &&
      (!filters.types?.length || filters.types.includes(card.issueType)) &&
      (!filters.assignees?.length || filters.assignees.includes(card.assignee || "")),
  )
}

export function assignees(board: Board): string[] {
  return [...new Set(board.cards.map((card) => card.assignee).filter(Boolean))].sort((a, b) => a.localeCompare(b))
}

export type Swimlane = "none" | "assignee" | "priority" | "type" | "epic"
export const SWIMLANE_LABEL: Record<Swimlane, string> = {
  none: "No swimlanes",
  assignee: "By assignee",
  priority: "By priority",
  type: "By type",
  epic: "By epic",
}

export interface Lane {
  key: string
  label: string
  cards: Card[]
}

/** The nearest epic at or above a card, following `parentId`. */
export function rootEpic(board: Board, card: Card): Card | undefined {
  const seen = new Set<string>()
  let current: Card | undefined = card
  while (current && !seen.has(current.id)) {
    if (current.issueType === "epic") return current
    seen.add(current.id)
    current = current.parentId ? getCard(board, current.parentId) : undefined
  }
  return undefined
}

/** Groups cards into lanes; the "none" groups (Unassigned, No priority, No epic) always come last. */
export function groupCards(board: Board, cards: readonly Card[], mode: Swimlane): Lane[] {
  if (mode === "none") return [{ key: "all", label: "", cards: [...cards] }]
  const lanes = new Map<string, Lane>()
  const add = (key: string, label: string, card: Card) => {
    const lane = lanes.get(key) ?? { key, label, cards: [] }
    lane.cards.push(card)
    lanes.set(key, lane)
  }
  for (const card of cards) {
    if (mode === "assignee") add(card.assignee ? `a:${card.assignee}` : "none", card.assignee || "Unassigned", card)
    if (mode === "priority") add(card.priority === "none" ? "none" : `p:${card.priority}`, PRIORITY_LABEL[card.priority], card)
    if (mode === "type") add(`t:${card.issueType}`, ISSUE_TYPE_LABEL[card.issueType], card)
    if (mode === "epic") {
      const epic = rootEpic(board, card)
      add(epic ? `e:${epic.id}` : "none", epic ? epic.title : "No epic", card)
    }
  }
  const order = (lane: Lane) => {
    if (lane.key === "none") return Number.MAX_SAFE_INTEGER
    if (mode === "priority") return 10 - PRIORITY_WEIGHT[lane.key.slice(2) as Priority]
    if (mode === "type") return ["epic", "story", "task", "subtask"].indexOf(lane.key.slice(2))
    return 0
  }
  return [...lanes.values()].sort((a, b) => order(a) - order(b) || a.label.localeCompare(b.label))
}

/**
 * The cards the board draws. Subtasks live inside their ticket, so only the topmost card of each tree is drawn;
 * a filter that matches a subtask draws its ticket. The epic swimlane lists every card under its epic instead.
 */
export function boardCards(board: Board, filters: Filters, mode: Swimlane): Card[] {
  const matches = filterCards(board.cards, filters)
  if (mode === "epic") return matches
  const top = new Set(matches.map((card) => {
    const chain = ancestors(board, card)
    return chain.length ? chain[chain.length - 1]!.id : card.id
  }))
  return board.cards.filter((card) => top.has(card.id))
}

export interface WipState {
  count: number
  limit: number | null
  over: boolean
}

/** WIP limits are advisory, as in Ingenium: a warning, never a block. */
export function wipState(board: Board, columnId: string, cards: readonly Card[] = board.cards): WipState {
  const limit = findColumn(board, columnId)?.wipLimit ?? null
  const count = cards.filter((card) => card.columnId === columnId).length
  return { count, limit, over: limit !== null && count > limit }
}

// ── Columns ────────────────────────────────────────────────────────────────────────────────────────

function slug(name: string) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "") || "column"
}

export function addColumn(board: Board, name: string, index?: number): Board {
  const trimmed = name.trim()
  if (!trimmed) throw new BoardError("A column needs a name.")
  const next = clone(board)
  let id = slug(trimmed)
  for (let n = 2; findColumn(next, id); n++) id = `${slug(trimmed)}_${n}`
  const column: Column = { id, name: trimmed, wipLimit: null, done: false }
  const at = index === undefined ? next.columns.length : Math.max(0, Math.min(index, next.columns.length))
  next.columns.splice(at, 0, column)
  return next
}

export function updateColumn(board: Board, id: string, patch: Partial<Omit<Column, "id">>, env: Env = defaultEnv("panel")): Board {
  let next = clone(board)
  const column = findColumn(next, id)
  if (!column) throw new BoardError("That column no longer exists.")
  if (patch.name !== undefined) {
    if (!patch.name.trim()) throw new BoardError("A column needs a name.")
    column.name = patch.name.trim()
  }
  if (patch.wipLimit !== undefined) {
    if (patch.wipLimit !== null && (!Number.isInteger(patch.wipLimit) || patch.wipLimit < 1)) {
      throw new BoardError("A WIP limit is a whole number of 1 or more.")
    }
    column.wipLimit = patch.wipLimit
  }
  const wasDone = !!column.done
  if (patch.done !== undefined) column.done = patch.done
  // Card my3vhgfz-d-ger1hn: switching a column's Done role reclassifies the cards already in it without moving them.
  // Into Done, they are completed now; out of Done, their completion date is cleared and any Done card above them
  // reopens (the same rule as every other way open work can appear under a Done card).
  if (patch.done !== undefined && wasDone !== !!patch.done) {
    const now = env.now()
    const cards = next.cards.filter((card) => card.columnId === id)
    for (const card of cards) {
      if (patch.done) {
        if (card.completedAt !== null) continue
        card.completedAt = now
      } else {
        if (card.completedAt === null) continue
        card.completedAt = null
      }
      card.updatedAt = now
      log(next, env, card.id, "edited", { fields: ["completedAt"] })
    }
    if (!patch.done) for (const card of cards) next = reopenAbove(next, card.id, env)
  }
  return next
}

export function moveColumn(board: Board, id: string, toIndex: number): Board {
  const next = clone(board)
  const from = next.columns.findIndex((column) => column.id === id)
  if (from < 0) throw new BoardError("That column no longer exists.")
  const [column] = next.columns.splice(from, 1)
  next.columns.splice(Math.max(0, Math.min(toIndex, next.columns.length)), 0, column!)
  return next
}

/** Deletes a column; its cards move to `targetId`, which must be another existing column. */
export function deleteColumn(board: Board, id: string, targetId: string, env: Env): Board {
  if (board.columns.length <= 1) throw new BoardError("A board needs at least one column.")
  if (id === targetId) throw new BoardError("Choose another column for its cards.")
  if (!findColumn(board, id)) throw new BoardError("That column no longer exists.")
  if (!findColumn(board, targetId)) throw new BoardError("Choose a column for its cards.")
  let next = board
  for (const card of columnCards(board, id)) next = moveCard(next, card.id, targetId, undefined, env)
  next = clone(next)
  next.columns = next.columns.filter((column) => column.id !== id)
  return next
}

// ── Custom fields ──────────────────────────────────────────────────────────────────────────────────

export const CHOICE_TYPES: readonly FieldType[] = ["single_select", "multi_select", "checkboxes", "radio"]

export function addFieldDef(board: Board, def: Omit<CustomFieldDef, "id">, env: Env): Board {
  const name = def.name.trim()
  if (!name) throw new BoardError("A field needs a name.")
  if (board.customFieldDefs.some((other) => other.name.toLowerCase() === name.toLowerCase())) {
    throw new BoardError("A field with that name exists.")
  }
  if (CHOICE_TYPES.includes(def.type) && !def.options?.filter(Boolean).length) {
    throw new BoardError("Add at least one option.")
  }
  if (def.formula && !parseFormula(def.formula)) throw new BoardError('A formula looks like "Start + 3 days".')
  const next = clone(board)
  next.customFieldDefs.push({
    id: env.id(),
    name,
    type: def.type,
    ...(def.options ? { options: def.options.map((o) => o.trim()).filter(Boolean) } : {}),
    ...(def.formula ? { formula: def.formula.trim() } : {}),
  })
  return next
}

export function updateFieldDef(board: Board, id: string, patch: Partial<Omit<CustomFieldDef, "id">>): Board {
  const next = clone(board)
  const def = next.customFieldDefs.find((d) => d.id === id)
  if (!def) throw new BoardError("That field no longer exists.")
  if (patch.name !== undefined) {
    if (!patch.name.trim()) throw new BoardError("A field needs a name.")
    def.name = patch.name.trim()
  }
  if (patch.type) def.type = patch.type
  if (patch.options) def.options = patch.options.map((o) => o.trim()).filter(Boolean)
  if (patch.formula !== undefined) {
    if (patch.formula && !parseFormula(patch.formula)) throw new BoardError('A formula looks like "Start + 3 days".')
    if (patch.formula) def.formula = patch.formula.trim()
    else delete def.formula
  }
  return next
}

/** Removes a definition and its value from every card. */
export function removeFieldDef(board: Board, id: string): Board {
  const next = clone(board)
  next.customFieldDefs = next.customFieldDefs.filter((d) => d.id !== id)
  for (const card of next.cards) delete card.customFields[id]
  return next
}

/** Returns an error message for a value, or undefined when it is acceptable (empty is always fine). */
export function validateField(def: CustomFieldDef, value: unknown): string | undefined {
  if (value === undefined || value === null || value === "" || (Array.isArray(value) && !value.length)) return undefined
  switch (def.type) {
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? undefined : "Enter a number."
    case "date":
      return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !isNaN(Date.parse(value))
        ? undefined
        : "Enter a date as YYYY-MM-DD."
    case "datetime":
      return typeof value === "string" && !isNaN(Date.parse(value)) ? undefined : "Enter a date and time."
    case "url":
      try {
        const url = new URL(String(value))
        return url.protocol === "http:" || url.protocol === "https:" ? undefined : "Enter an http or https URL."
      } catch {
        return "Enter an http or https URL."
      }
    case "single_select":
    case "radio":
      return def.options?.includes(String(value)) ? undefined : "Pick one of the options."
    case "multi_select":
    case "checkboxes":
      return Array.isArray(value) && value.every((v) => def.options?.includes(String(v)))
        ? undefined
        : "Pick from the options."
    default:
      return typeof value === "string" ? undefined : "Enter text."
  }
}

export function parseFormula(formula: string): { field: string; days: number } | undefined {
  const match = /^(.+?)\s*\+\s*(\d+)\s*days?$/i.exec(formula.trim())
  if (!match) return undefined
  return { field: match[1]!.trim(), days: parseInt(match[2]!, 10) }
}

/**
 * Ingenium's formula DSL: `"<field> + N days"` → an ISO date, or "" (no value) for an unknown formula or a missing or invalid input date.
 * `values` is keyed by field name; built-in `start` / `due` resolve to the card's dates.
 */
export function evaluateFormula(formula: string, values: Record<string, unknown>): string {
  const parsed = parseFormula(formula)
  if (!parsed) return ""
  const key = Object.keys(values).find((name) => name.toLowerCase() === parsed.field.toLowerCase())
  const base = key ? values[key] : undefined
  if (!base) return ""
  const date = new Date(String(base))
  if (isNaN(date.getTime())) return ""
  date.setUTCDate(date.getUTCDate() + parsed.days)
  return date.toISOString().split("T")[0]!
}

export function fieldValuesByName(board: Board, card: Card): Record<string, unknown> {
  const values: Record<string, unknown> = { start: card.startDate, due: card.dueDate }
  for (const def of board.customFieldDefs) {
    values[def.name] = def.formula ? evaluateFormula(def.formula, values) : card.customFields[def.id]
  }
  return values
}

// ── Comments and reactions ─────────────────────────────────────────────────────────────────────────

export function addComment(
  board: Board,
  cardId: string,
  body: string,
  env: Env,
  parentId: string | null = null,
  kind?: "delivery",
  sessionID?: string,
): { board: Board; comment: Comment } {
  if (!body.trim()) throw new BoardError("Write something first.")
  const next = clone(board)
  requireCard(next, cardId)
  if (parentId) {
    const parent = next.comments.find((c) => c.id === parentId)
    if (!parent || parent.cardId !== cardId) throw new BoardError("That comment no longer exists.")
    // Replies are one level deep, as in Ingenium.
    if (parent.parentId) parentId = parent.parentId
  }
  const comment: Comment = {
    id: env.id(),
    cardId,
    parentId,
    author: env.actor,
    body: body.trim(),
    ...(kind && { kind }),
    ...(sessionID && { sessionID }),
    reactions: {},
    createdAt: env.now(),
    editedAt: null,
  }
  next.comments.push(comment)
  log(next, env, cardId, "commented", { comment: comment.id })
  return { board: next, comment }
}

export function editComment(board: Board, id: string, body: string, env: Env): Board {
  if (!body.trim()) throw new BoardError("Write something first.")
  const next = clone(board)
  const comment = next.comments.find((c) => c.id === id)
  if (!comment) throw new BoardError("That comment no longer exists.")
  if (comment.body === body.trim()) return board
  comment.body = body.trim()
  comment.editedAt = env.now()
  return next
}

export function deleteComment(board: Board, id: string): Board {
  const next = clone(board)
  next.comments = next.comments.filter((c) => c.id !== id && c.parentId !== id)
  return next
}

export interface Thread {
  comment: Comment
  replies: Comment[]
}

export function threads(board: Board, cardId: string): Thread[] {
  const all = board.comments.filter((c) => c.cardId === cardId).sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))
  return all
    .filter((c) => !c.parentId)
    .map((comment) => ({ comment, replies: all.filter((c) => c.parentId === comment.id) }))
}

/** Adds the actor's reaction, or removes it when already there. */
export function toggleReaction(board: Board, commentId: string, glyph: string, actor: string): Board {
  const next = clone(board)
  const comment = next.comments.find((c) => c.id === commentId)
  if (!comment) throw new BoardError("That comment no longer exists.")
  const who = comment.reactions[glyph] ?? []
  comment.reactions[glyph] = who.includes(actor) ? who.filter((w) => w !== actor) : [...who, actor]
  if (!comment.reactions[glyph]!.length) delete comment.reactions[glyph]
  return next
}

// ── Links ──────────────────────────────────────────────────────────────────────────────────────────

export const INVERSE_LINK: Record<LinkType, LinkType> = { blocks: "blocked_by", blocked_by: "blocks", relates_to: "relates_to" }
export const LINK_LABEL: Record<LinkType, string> = { blocks: "Blocks", blocked_by: "Blocked by", relates_to: "Relates to" }

/** Stores both directions; rejects self links and duplicates. */
export function addLink(board: Board, cardId: string, linkedId: string, type: LinkType, env: Env): Board {
  if (cardId === linkedId) throw new BoardError("A card cannot link to itself.")
  const next = clone(board)
  requireCard(next, cardId)
  const other = requireCard(next, linkedId)
  if (next.links.some((l) => l.cardId === cardId && l.linkedId === linkedId && l.type === type)) {
    throw new BoardError("That link exists.")
  }
  const pair = env.id()
  const forward: Link = { id: env.id(), pair, cardId, linkedId, type }
  const back: Link = { id: env.id(), pair, cardId: linkedId, linkedId: cardId, type: INVERSE_LINK[type] }
  next.links.push(forward, back)
  log(next, env, cardId, "linked", { type, card: linkedId, title: other.title })
  log(next, env, linkedId, "linked", { type: INVERSE_LINK[type], card: cardId, title: requireCard(next, cardId).title })
  return next
}

export function removeLink(board: Board, linkId: string, env: Env): Board {
  const link = board.links.find((l) => l.id === linkId)
  if (!link) throw new BoardError("That link no longer exists.")
  const next = clone(board)
  next.links = next.links.filter((l) => l.pair !== link.pair)
  log(next, env, link.cardId, "unlinked", { card: link.linkedId, title: getCard(next, link.linkedId)?.title })
  log(next, env, link.linkedId, "unlinked", { card: link.cardId, title: getCard(next, link.cardId)?.title })
  return next
}

export function linksFor(board: Board, cardId: string): Link[] {
  return board.links.filter((l) => l.cardId === cardId)
}

// ── Hierarchy ──────────────────────────────────────────────────────────────────────────────────────

export function children(board: Board, id: string): Card[] {
  return board.cards.filter((card) => card.parentId === id).sort(compareCards)
}

/** A subtask's title without the topic its parent's title starts with: "Agent Office T7" under "Agent Office — all work" is "T7". */
export function shortTitle(title: string, parent: string): string {
  const topic = parent.split(/\s+[—–|-]\s+|:\s+/)[0]!.trim()
  if (topic.length < 3 || topic === parent.trim() || !title.toLowerCase().startsWith(topic.toLowerCase())) return title
  const rest = title.slice(topic.length)
  // A one-word topic must be set off by punctuation, so "Fix the login" under "Fix — auth" stays whole.
  if (!(/\s/.test(topic) ? /^(\s|:)/ : /^(\s+[—–|-]\s|:)/).test(rest)) return title
  const short = rest.replace(/^[\s—–|:-]+/, "")
  return short ? short[0]!.toUpperCase() + short.slice(1) : title
}

/** Rows of one part of a subtask tree, indented under their nearest ancestor in that part. `under` names a parent that is elsewhere. */
export function nestRows(board: Board, top: string, cards: readonly Card[]): { card: Card; depth: number; under?: string }[] {
  const depth = new Map<string, number>()
  return cards.map((card) => {
    const near = ancestors(board, card).find((parent) => depth.has(parent.id))
    const above = near && depth.get(near.id)
    const level = above === undefined ? 0 : above + 1
    depth.set(card.id, level)
    const under = card.parentId && card.parentId !== top && near?.id !== card.parentId ? getCard(board, card.parentId)?.title : undefined
    return { card, depth: level, ...(under && { under }) }
  })
}

/** Parent ID to direct children. Build it once when asking about many cards. */
export function childMap(board: Board): Map<string, Card[]> {
  const below = new Map<string, Card[]>()
  for (const card of board.cards) {
    if (!card.parentId) continue
    const list = below.get(card.parentId)
    if (list) list.push(card)
    else below.set(card.parentId, [card])
  }
  return below
}

/** Every card below `id`, each parent followed by its own children, with its depth (0 = direct child). */
export function descendants(board: Board, id: string, below = childMap(board)): { card: Card; depth: number }[] {
  const column = new Map(board.columns.map((item, index) => [item.id, index]))
  const seen = new Set([id])
  const walk = (parent: string, depth: number): { card: Card; depth: number }[] =>
    [...(below.get(parent) ?? [])]
      .sort((a, b) => (column.get(a.columnId) ?? 0) - (column.get(b.columnId) ?? 0) || compareCards(a, b))
      .flatMap((card) => {
        if (seen.has(card.id)) return []
        seen.add(card.id)
        return [{ card, depth }, ...walk(card.id, depth + 1)]
      })
  return walk(id, 0)
}

export function ancestors(board: Board, card: Card): Card[] {
  const out: Card[] = []
  const seen = new Set([card.id])
  let parent = card.parentId ? getCard(board, card.parentId) : undefined
  while (parent && !seen.has(parent.id)) {
    out.push(parent)
    seen.add(parent.id)
    parent = parent.parentId ? getCard(board, parent.parentId) : undefined
  }
  return out
}

/** Throws when making `parentId` the parent of `cardId` would create a cycle. */
export function assertParent(board: Board, cardId: string, parentId: string) {
  if (cardId === parentId) throw new BoardError("A card cannot be its own parent.")
  const parent = getCard(board, parentId)
  if (!parent) throw new BoardError("That parent card no longer exists.")
  if (ancestors(board, parent).some((card) => card.id === cardId)) {
    throw new BoardError("That would make the card its own ancestor.")
  }
}

/** Cards that may become the parent of `cardId`: not itself and not one of its descendants. */
export function parentCandidates(board: Board, cardId: string): Card[] {
  return board.cards.filter((card) => {
    if (card.id === cardId) return false
    try {
      assertParent(board, cardId, card.id)
      return true
    } catch {
      return false
    }
  })
}

// ── List view ──────────────────────────────────────────────────────────────────────────────────────

export type SortKey = "title" | "column" | "priority" | "type" | "assignee" | "due" | "updated"
export const SORT_LABEL: Record<SortKey, string> = {
  title: "Title",
  column: "Column",
  priority: "Priority",
  type: "Type",
  assignee: "Assignee",
  due: "Due",
  updated: "Updated",
}

/** Stable sort for the list view; empty values sort last in both directions. */
export function sortCards(board: Board, cards: readonly Card[], key: SortKey, dir: "asc" | "desc"): Card[] {
  const columnIndex = (card: Card) => board.columns.findIndex((column) => column.id === card.columnId)
  const value = (card: Card): string | number | null => {
    switch (key) {
      case "title":
        return card.title.toLowerCase()
      case "column":
        return columnIndex(card)
      case "priority":
        return card.priority === "none" ? null : PRIORITY_WEIGHT[card.priority]
      case "type":
        return ["epic", "story", "task", "subtask"].indexOf(card.issueType)
      case "assignee":
        return card.assignee ? card.assignee.toLowerCase() : null
      case "due":
        return card.dueDate
      case "updated":
        return card.updatedAt
    }
  }
  const sign = dir === "asc" ? 1 : -1
  return cards
    .map((card, index) => ({ card, index, v: value(card) }))
    .sort((a, b) => {
      if (a.v === null && b.v === null) return a.index - b.index
      if (a.v === null) return 1
      if (b.v === null) return -1
      if (a.v < b.v) return -sign
      if (a.v > b.v) return sign
      return a.index - b.index
    })
    .map((entry) => entry.card)
}

// ── Card presentation helpers (ported from BoardView.tsx) ─────────────────────────────────────────

export function initials(name?: string): string {
  if (!name || !name.trim()) return "?"
  return name
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => (word[0] ?? "").toUpperCase())
    .slice(0, 2)
    .join("")
}

/** Deterministic hue per name (Ingenium `hexColor`). */
export function avatarHue(seed: string): number {
  let hash = 0
  for (let i = 0; i < seed.length; i++) hash = seed.charCodeAt(i) + ((hash << 5) - hash)
  return Math.abs(hash) % 360
}

/** Overdue means the due date is before the start of today. */
export function isOverdue(date: string | null, today = new Date()): boolean {
  if (!date) return false
  // Match shortDate: a date-only card field is a calendar day, not a UTC instant.
  const due = new Date(/^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date}T00:00:00` : date)
  if (isNaN(due.getTime())) return false
  const start = new Date(today)
  start.setHours(0, 0, 0, 0)
  due.setHours(0, 0, 0, 0)
  return due < start
}

export interface PieGeometry {
  r: number
  circumference: number
  offset: number
  pct: number
  tone: "success" | "warning" | "danger"
  label: string
}

/** The card's small time pie (r 18): green, amber above 75 %, red at or over the estimate. */
export function timePie(estimated: number, spent: number): PieGeometry {
  const pct = estimated > 0 ? Math.min(spent / estimated, 1) : 0
  const r = 18
  const circumference = 2 * Math.PI * r
  return {
    r,
    circumference,
    offset: circumference * (1 - pct),
    pct,
    tone: pct >= 1 ? "danger" : pct > 0.75 ? "warning" : "success",
    label: String(Math.round(pct * 100)),
  }
}

/** The detail donut (r 36): spent over spent + remaining; "--" when both are zero. */
export function timeDonut(spent: number, remaining: number, estimate: number): PieGeometry & { over: boolean } {
  const total = spent + remaining
  const pct = total > 0 ? spent / total : 0
  const r = 36
  const circumference = 2 * Math.PI * r
  const over = estimate > 0 && spent > estimate
  return {
    r,
    circumference,
    offset: total > 0 ? circumference * (1 - pct) : circumference,
    pct,
    tone: over ? "danger" : remaining > 0 ? "success" : "warning",
    label: total > 0 ? String(Math.round(pct * 100)) : "--",
    over,
  }
}

export interface CardCounts { comments: number; links: number; children: number; childrenDone: number }

/** Every card's `counts` in one pass over the board. Build it once per draw when asking about many cards. */
export function countsMap(board: Board): Map<string, CardCounts> {
  const tallies = new Map<string, CardCounts>()
  const of = (id: string) => {
    let entry = tallies.get(id)
    if (!entry) tallies.set(id, entry = { comments: 0, links: 0, children: 0, childrenDone: 0 })
    return entry
  }
  for (const comment of board.comments) of(comment.cardId).comments++
  for (const link of board.links) of(link.cardId).links++
  const done = new Set(board.columns.filter((column) => isDoneColumn(board, column.id)).map((column) => column.id))
  for (const card of board.cards) {
    if (!card.parentId) continue
    const parent = of(card.parentId)
    parent.children++
    if (done.has(card.columnId)) parent.childrenDone++
  }
  return tallies
}

export function counts(board: Board, cardId: string, tallies?: Map<string, CardCounts>) {
  if (tallies) return { ...(tallies.get(cardId) ?? { comments: 0, links: 0, children: 0, childrenDone: 0 }) }
  return {
    comments: board.comments.filter((c) => c.cardId === cardId).length,
    links: board.links.filter((l) => l.cardId === cardId).length,
    children: board.cards.filter((card) => card.parentId === cardId).length,
    childrenDone: board.cards.filter((card) => card.parentId === cardId && isDoneColumn(board, card.columnId)).length,
  }
}
