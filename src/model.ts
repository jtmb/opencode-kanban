// The board document: one per project, stored as JSON in host plugin storage.
// Shapes follow Ingenium migration 020 and `ingenium-core/lib/schema.ts`, in camelCase.

export const BOARD_VERSION = 1

export type Priority = "critical" | "high" | "medium" | "low" | "none"
export type IssueType = "epic" | "story" | "task" | "subtask"
export type LinkType = "blocks" | "blocked_by" | "relates_to"
export type FieldType =
  | "text"
  | "paragraph"
  | "number"
  | "date"
  | "datetime"
  | "single_select"
  | "multi_select"
  | "checkboxes"
  | "radio"
  | "url"

export const PRIORITIES: readonly Priority[] = ["critical", "high", "medium", "low", "none"]
export const PRIORITY_WEIGHT: Record<Priority, number> = { critical: 4, high: 3, medium: 2, low: 1, none: 0 }
export const PRIORITY_LABEL: Record<Priority, string> = {
  critical: "Critical",
  high: "High",
  medium: "Medium",
  low: "Low",
  none: "No priority",
}
export const ISSUE_TYPES: readonly IssueType[] = ["epic", "story", "task", "subtask"]
export const ISSUE_TYPE_LABEL: Record<IssueType, string> = { epic: "Epic", story: "Story", task: "Task", subtask: "Subtask" }
export const FIELD_TYPES: readonly FieldType[] = [
  "text",
  "paragraph",
  "number",
  "date",
  "datetime",
  "single_select",
  "multi_select",
  "checkboxes",
  "radio",
  "url",
]
export const FIELD_TYPE_LABEL: Record<FieldType, string> = {
  text: "Text",
  paragraph: "Paragraph",
  number: "Number",
  date: "Date",
  datetime: "Date and time",
  single_select: "Single select",
  multi_select: "Multi select",
  checkboxes: "Checkboxes",
  radio: "Radio",
  url: "URL",
}
export const REACTIONS: readonly string[] = ["👍", "👀"]

export interface Column {
  id: string
  name: string
  wipLimit: number | null
  /** Cards entering this column get `completedAt`; leaving clears it. */
  done: boolean
}

export interface CustomFieldDef {
  id: string
  name: string
  type: FieldType
  options?: string[]
  /** `"<field name> + N days"`; a formula field is read-only and computed. */
  formula?: string
}

export interface SessionLink {
  sessionID: string
  server: string
  title: string
  createdAt: string
}

export interface Card {
  id: string
  columnId: string
  rank: string
  title: string
  description: string
  priority: Priority
  issueType: IssueType
  assignee: string
  parentId: string | null
  startDate: string | null
  dueDate: string | null
  estimateMinutes: number | null
  spentMinutes: number
  remainingMinutes: number | null
  customFields: Record<string, unknown>
  sessions: SessionLink[]
  createdAt: string
  updatedAt: string
  completedAt: string | null
}

export interface Comment {
  id: string
  cardId: string
  parentId: string | null
  author: string
  body: string
  kind?: "delivery"
  sessionID?: string
  /** reaction glyph → actors who reacted */
  reactions: Record<string, string[]>
  createdAt: string
  editedAt: string | null
}

export type ActivityType =
  | "created"
  | "moved"
  | "edited"
  | "commented"
  | "linked"
  | "unlinked"
  | "session_started"

export interface Activity {
  id: string
  cardId: string
  actor: string
  type: ActivityType
  payload: Record<string, unknown>
  at: string
}

export interface Link {
  id: string
  /** Both directions of one link share a pair id; removing one removes both. */
  pair: string
  cardId: string
  linkedId: string
  type: LinkType
}

export interface Notification {
  id: string
  recipient: string
  cardId: string
  kind: "assigned" | "mentioned" | "hook"
  text?: string
  at: string
  readAt: string | null
}

export interface Board {
  version: number
  columns: Column[]
  customFieldDefs: CustomFieldDef[]
  cards: Card[]
  comments: Comment[]
  activity: Activity[]
  links: Link[]
  notifications: Notification[]
}

/** Ingenium migration 020 defaults. */
export function defaultColumns(): Column[] {
  return [
    { id: "todo", name: "Todo", wipLimit: null, done: false },
    { id: "in_progress", name: "In Progress", wipLimit: 5, done: false },
    { id: "review", name: "Review", wipLimit: 3, done: false },
    { id: "done", name: "Done", wipLimit: null, done: true },
  ]
}

export function emptyBoard(): Board {
  return {
    version: BOARD_VERSION,
    columns: defaultColumns(),
    customFieldDefs: [],
    cards: [],
    comments: [],
    activity: [],
    links: [],
    notifications: [],
  }
}

const str = (value: unknown, fallback = "") => (typeof value === "string" ? value : fallback)
const strOrNull = (value: unknown) => (typeof value === "string" && value ? value : null)
const numOrNull = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null)
const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== "string") return value
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

/** Ingenium stored priority as an integer in the DB and a string in the client; accept both. */
export function normalizePriority(value: unknown): Priority {
  if (typeof value === "string" && (PRIORITIES as readonly string[]).includes(value)) return value as Priority
  if (typeof value === "number") {
    if (value >= 4) return "critical"
    if (value === 3) return "high"
    if (value === 2) return "medium"
    if (value === 1) return "low"
  }
  return "none"
}

function normalizeColumn(raw: unknown): Column | undefined {
  const value = obj(raw)
  const id = str(value.id)
  if (!id) return undefined
  const limit = value.wipLimit ?? value.wip_limit
  return {
    id,
    name: str(value.name, id),
    wipLimit: typeof limit === "number" && limit > 0 ? Math.floor(limit) : null,
    done: typeof value.done === "boolean" ? value.done : id === "done",
  }
}

function normalizeCard(raw: unknown, columns: Column[], preserveUnknownColumns: boolean): Card | undefined {
  const value = obj(raw)
  const id = str(value.id)
  if (!id) return undefined
  const columnId = str(value.columnId ?? value.column_id)
  const now = str(value.createdAt ?? value.created_at, new Date(0).toISOString())
  const type = str(value.issueType ?? value.issue_type, "task")
  return {
    id,
    columnId: preserveUnknownColumns || columns.some((column) => column.id === columnId) ? columnId : (columns[0]?.id ?? "todo"),
    rank: str(value.rank),
    title: str(value.title, "Untitled"),
    description: str(value.description),
    priority: normalizePriority(value.priority),
    issueType: (ISSUE_TYPES as readonly string[]).includes(type) ? (type as IssueType) : "task",
    assignee: str(value.assignee ?? value.assigned_to),
    parentId: strOrNull(value.parentId ?? value.parent_id),
    startDate: strOrNull(value.startDate ?? value.start_date),
    dueDate: strOrNull(value.dueDate ?? value.due_date),
    estimateMinutes: numOrNull(value.estimateMinutes ?? value.estimate_minutes),
    spentMinutes: numOrNull(value.spentMinutes ?? value.spent_minutes) ?? 0,
    remainingMinutes: numOrNull(value.remainingMinutes ?? value.remaining_minutes),
    customFields: obj(parseMaybeJson(value.customFields ?? value.custom_fields)),
    sessions: arr(value.sessions)
      .map((item) => obj(item))
      .filter((item) => typeof item.sessionID === "string")
      .map((item) => ({
        sessionID: str(item.sessionID),
        server: str(item.server),
        title: str(item.title),
        createdAt: str(item.createdAt),
      })),
    createdAt: now,
    updatedAt: str(value.updatedAt ?? value.updated_at, now),
    completedAt: strOrNull(value.completedAt ?? value.completed_at),
  }
}

/**
 * Upgrades any earlier or foreign shape to the current board. Accepts the Ingenium `board_config` row
 * (`columns` / `custom_field_defs` as JSON text, `wip_limit`) as well as older versions of this document.
 */
export function migrate(input: unknown, { preserveUnknownColumns = false } = {}): Board {
  const value = obj(input)
  const rawColumns = arr(parseMaybeJson(value.columns))
  // Ingenium sorted by `order` when it was present; the 020 default JSON has none, so keep listed order.
  const columns = rawColumns
    .map((raw, index) => ({ column: normalizeColumn(raw), order: numOrNull(obj(raw).order) ?? index }))
    .filter((entry): entry is { column: Column; order: number } => !!entry.column)
    .sort((a, b) => a.order - b.order)
    .map((entry) => entry.column)
    .filter((column, index, all) => all.findIndex((other) => other.id === column.id) === index)
  const finalColumns = columns.length ? columns : defaultColumns()
  const defs = arr(parseMaybeJson(value.customFieldDefs ?? value.custom_field_defs))
    .map((raw, index) => {
      const def = obj(raw)
      const type = str(def.type, "text")
      const name = str(def.name)
      if (!name) return undefined
      return {
        id: str(def.id, `field-${index + 1}`),
        name,
        type: (FIELD_TYPES as readonly string[]).includes(type) ? (type as FieldType) : "text",
        ...(Array.isArray(def.options) ? { options: def.options.filter((o): o is string => typeof o === "string") } : {}),
        ...(typeof def.formula === "string" && def.formula ? { formula: def.formula } : {}),
      } satisfies CustomFieldDef
    })
    .filter((def): def is CustomFieldDef => !!def)
  const cards = arr(value.cards ?? value.tasks)
    .map((card) => normalizeCard(card, finalColumns, preserveUnknownColumns))
    .filter((card): card is Card => !!card)
  const board: Board = {
    version: BOARD_VERSION,
    columns: finalColumns,
    customFieldDefs: defs,
    cards,
    comments: arr(value.comments)
      .map((raw) => {
        const c = obj(raw)
        if (!str(c.id) || !str(c.cardId ?? c.task_id)) return undefined
        const reactions: Record<string, string[]> = {}
        for (const [glyph, who] of Object.entries(obj(parseMaybeJson(c.reactions)))) {
          if (Array.isArray(who)) reactions[glyph] = who.filter((w): w is string => typeof w === "string")
          else if (typeof who === "number") reactions[glyph] = Array.from({ length: who }, (_, i) => `imported-${i + 1}`)
        }
        return {
          id: str(c.id),
          cardId: str(c.cardId ?? c.task_id),
          parentId: strOrNull(c.parentId ?? c.parent_comment_id),
          author: str(c.author, "Anonymous"),
          body: str(c.body),
          ...(c.kind === "delivery" ? { kind: "delivery" as const } : {}),
          ...(typeof c.sessionID === "string" ? { sessionID: c.sessionID } : {}),
          reactions,
          createdAt: str(c.createdAt ?? c.created_at),
          editedAt: strOrNull(c.editedAt ?? c.edited_at),
        } satisfies Comment
      })
      .filter((c): c is Comment => !!c),
    activity: arr(value.activity)
      .map((raw) => obj(raw))
      .filter((a) => str(a.id) && str(a.cardId))
      .map((a) => ({
        id: str(a.id),
        cardId: str(a.cardId),
        actor: str(a.actor, "System"),
        type: str(a.type, "edited") as ActivityType,
        payload: obj(a.payload),
        at: str(a.at),
      })),
    links: arr(value.links)
      .map((raw) => obj(raw))
      .filter((l) => str(l.id) && str(l.cardId) && str(l.linkedId))
      .map((l) => ({
        id: str(l.id),
        pair: str(l.pair, str(l.id)),
        cardId: str(l.cardId),
        linkedId: str(l.linkedId),
        type: (["blocks", "blocked_by", "relates_to"].includes(str(l.type)) ? str(l.type) : "relates_to") as LinkType,
      })),
    notifications: arr(value.notifications)
      .map((raw) => obj(raw))
      .filter((n) => str(n.id) && str(n.cardId) && str(n.recipient))
      .map((n) => ({
        id: str(n.id),
        recipient: str(n.recipient),
        cardId: str(n.cardId),
        kind: (n.kind === "hook" ? "hook" : n.kind === "mentioned" ? "mentioned" : "assigned") as Notification["kind"],
        ...(n.kind === "hook" && { text: str(n.text) }),
        at: str(n.at),
        readAt: strOrNull(n.readAt),
      })),
  }
  return board
}

export type Decoded = { board: Board; error?: string }

/** Decodes the stored JSON text. An empty store is a fresh board; unreadable text is reported, never repaired. */
export function decodeBoard(raw: string | undefined, options?: Parameters<typeof migrate>[1]): Decoded {
  if (!raw || !raw.trim()) return { board: emptyBoard() }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return { board: emptyBoard(), error: `The saved board is not valid JSON (${(error as Error).message}).` }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { board: emptyBoard(), error: "The saved board is not a board document." }
  }
  const version = (parsed as { version?: unknown }).version
  if (typeof version === "number" && version > BOARD_VERSION) {
    return {
      board: emptyBoard(),
      error: `The saved board was written by a newer version (format ${version}); update the plugin to open it.`,
    }
  }
  return { board: migrate(parsed, options) }
}

export function encodeBoard(board: Board): string {
  return JSON.stringify(board)
}
