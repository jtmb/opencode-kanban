// Quick find (Ingenium SpotlightSearch): ranking and highlight segments.
import type { Card } from "./model"

export function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** Ranks cards: title prefix, then title word start, then title contains, then description contains. */
export function quickFind(cards: readonly Card[], query: string, limit = 20): Card[] {
  const q = query.trim().toLowerCase()
  if (!q) return []
  const word = new RegExp(`(^|\\W)${escapeRegExp(q)}`, "i")
  const score = (card: Card) => {
    const title = card.title.toLowerCase()
    if (title.startsWith(q)) return 0
    if (word.test(card.title)) return 1
    if (title.includes(q)) return 2
    if (card.description.toLowerCase().includes(q)) return 3
    return -1
  }
  return cards
    .map((card, index) => ({ card, index, s: score(card) }))
    .filter((entry) => entry.s >= 0)
    .sort((a, b) => a.s - b.s || a.index - b.index)
    .slice(0, limit)
    .map((entry) => entry.card)
}

export interface Segment {
  text: string
  match: boolean
}

/** Splits text into matched and unmatched parts; the query is matched literally, case-insensitively. */
export function highlight(text: string, query: string): Segment[] {
  const q = query.trim()
  if (!q) return [{ text, match: false }]
  const parts = text.split(new RegExp(`(${escapeRegExp(q)})`, "ig"))
  return parts.filter((part) => part !== "").map((part) => ({ text: part, match: part.toLowerCase() === q.toLowerCase() }))
}

/** A whole-code-point radius around the first literal highlight. */
export function excerpt(text: string, query: string, radius = 40): string {
  const flat = text.replace(/\s+/g, " ").trim()
  const match = new RegExp(escapeRegExp(query.trim()), "i").exec(flat)
  let start = match?.index ?? 0
  let end = start + (match?.[0].length ?? 0)
  for (let n = 0; n < radius && start > 0; n++) {
    start--
    if (start > 0 && flat.codePointAt(start - 1)! > 0xffff) start--
  }
  const after = match ? radius : radius * 2
  for (let n = 0; n < after && end < flat.length; n++) {
    end += flat.codePointAt(end)! > 0xffff ? 2 : 1
  }
  if (!match) return flat.slice(0, end)
  return `${start > 0 ? "…" : ""}${flat.slice(start, end).trim()}${end < flat.length ? "…" : ""}`
}
