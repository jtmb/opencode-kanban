// `@mention` parsing and autocomplete helpers (Ingenium TaskDetail mention picker).

const MENTION = /(^|[^\w@])@([A-Za-z0-9][\w.-]*)/g

/** Unique mention names in a text, in order of first appearance. */
export function parseMentions(text: string): string[] {
  const out: string[] = []
  // An exec loop on a fresh copy, not `matchAll` (ES2020): the 2.6 GUI runs this file at the ES2019 library level.
  const pattern = new RegExp(MENTION.source, MENTION.flags)
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    const name = match[2]!.replace(/[.-]+$/, "")
    if (name && !out.includes(name)) out.push(name)
  }
  return out
}

/** The partial mention being typed at the caret, e.g. "rev" for "ask @rev|". */
export function mentionQuery(text: string, caret: number): { query: string; start: number } | undefined {
  const before = text.slice(0, caret)
  const match = /(^|[^\w@])@([\w.-]*)$/.exec(before)
  if (!match) return undefined
  return { query: match[2]!, start: caret - match[2]!.length - 1 }
}

/** Replaces the partial mention at the caret with `@name ` and returns the new text and caret. */
export function insertMention(text: string, caret: number, name: string): { text: string; caret: number } {
  const current = mentionQuery(text, caret)
  if (!current) return { text, caret }
  const insert = `@${name} `
  const next = text.slice(0, current.start) + insert + text.slice(caret)
  return { text: next, caret: current.start + insert.length }
}

/** Agents whose name starts with, then contains, the query; at most `limit`. */
export function mentionCandidates(agents: readonly string[], query: string, limit = 8): string[] {
  const q = query.toLowerCase()
  const starts = agents.filter((a) => a.toLowerCase().startsWith(q))
  const contains = agents.filter((a) => !a.toLowerCase().startsWith(q) && a.toLowerCase().includes(q))
  return [...starts, ...contains].slice(0, limit)
}
