// Timeline geometry (Ingenium TimelineView): UTC day maths, range and bars, epic → story grouping.
import type { Board, Card } from "./model"
import { compareCards } from "./board"
import { monthDay } from "./dates"

const DAY = 86_400_000

export function parseDay(value: string | null | undefined): Date | null {
  if (!value) return null
  // Bare ISO days otherwise parse at UTC midnight, yesterday west of UTC.
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00` : value)
  return isNaN(date.getTime()) ? null : date
}

/** Whole days from `a` to `b`, by calendar date, ignoring time of day and DST. */
export function daysBetween(a: Date, b: Date): number {
  const ua = Date.UTC(a.getFullYear(), a.getMonth(), a.getDate())
  const ub = Date.UTC(b.getFullYear(), b.getMonth(), b.getDate())
  return Math.floor((ub - ua) / DAY)
}

export interface Range {
  start: Date
  days: number
}

/** From today to the latest due date plus seven days (and never before the earliest start). */
export function timelineRange(cards: readonly Card[], today = new Date()): Range {
  const start = new Date(today)
  start.setHours(0, 0, 0, 0)
  let earliest = new Date(start)
  let latest = new Date(start)
  for (const card of cards) {
    const s = parseDay(card.startDate)
    const d = parseDay(card.dueDate)
    if (s && s < earliest) earliest = s
    if (d && d > latest) latest = d
    if (s && s > latest) latest = s
  }
  earliest.setHours(0, 0, 0, 0)
  const end = new Date(latest)
  end.setDate(end.getDate() + 7)
  return { start: earliest, days: daysBetween(earliest, end) + 1 }
}

export interface Bar {
  offset: number
  span: number
}

/** A card's bar in day columns, or undefined when it has neither a start nor a due date. */
export function timelineBar(card: Card, range: Range): Bar | undefined {
  const s = parseDay(card.startDate) ?? parseDay(card.dueDate)
  const e = parseDay(card.dueDate) ?? parseDay(card.startDate)
  if (!s || !e) return undefined
  const [from, to] = s <= e ? [s, e] : [e, s]
  const offset = Math.max(0, daysBetween(range.start, from))
  const last = Math.min(range.days - 1, daysBetween(range.start, to))
  return { offset, span: Math.max(1, last - offset + 1) }
}

export interface TimelineRow {
  card: Card
  indent: number
  kind: "epic" | "story" | "other"
}

/** Epics, each followed by its descendants, then every card with no epic. */
export function timelineRows(board: Board, cards: readonly Card[]): TimelineRow[] {
  const visible = new Set(cards.map((card) => card.id))
  const rows: TimelineRow[] = []
  const placed = new Set<string>()
  const walk = (parent: Card, depth: number) => {
    for (const child of board.cards.filter((card) => card.parentId === parent.id).sort(compareCards)) {
      if (placed.has(child.id)) continue
      placed.add(child.id)
      if (visible.has(child.id)) rows.push({ card: child, indent: depth, kind: "story" })
      walk(child, depth + 1)
    }
  }
  for (const epic of cards.filter((card) => card.issueType === "epic").sort(compareCards)) {
    if (placed.has(epic.id)) continue
    placed.add(epic.id)
    rows.push({ card: epic, indent: 0, kind: "epic" })
    walk(epic, 1)
  }
  for (const card of [...cards].sort(compareCards)) {
    if (!placed.has(card.id)) rows.push({ card, indent: 0, kind: "other" })
  }
  return rows
}

/** Day labels to show: the first of each month, Sundays, and the first day. */
export function dayLabels(range: Range): { index: number; label: string }[] {
  const out: { index: number; label: string }[] = []
  for (let i = 0; i < range.days; i++) {
    const date = new Date(range.start)
    date.setDate(date.getDate() + i)
    if (i === 0 || date.getDate() === 1 || date.getDay() === 0) {
      // monthDay, not toLocaleDateString: OpenCode 2.6.4's plugin runtime has no locale data (see dates.ts).
      out.push({ index: i, label: monthDay(date) })
    }
  }
  return out
}
