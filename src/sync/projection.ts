import { createHash } from "node:crypto"
import { posix, win32 } from "node:path"
import { INVERSE_LINK } from "../board"
import type { Activity, Board, Card, Column, Comment, CustomFieldDef, Link } from "../model"

export type SharedCard = Omit<Card, "sessions">
export type SharedComment = Omit<Comment, "sessionID">
export type SharedBoard = Omit<Board, "cards" | "comments" | "notifications"> & {
  cards: SharedCard[]
  comments: SharedComment[]
}
export type EntityKind = "card" | "column" | "field" | "comment" | "link" | "activity"
export type Quarantine = { entity: EntityKind; id: string; reason: "suspected secret" | "excluded dependency" }
export const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0

/** Round-one local snapshots must never survive replay into shared activity. */
export function stripMoveNameSnapshots(activity: Activity): Activity {
  if (activity.type !== "moved" ||
      (!Object.hasOwn(activity.payload, "fromName") && !Object.hasOwn(activity.payload, "toName"))) return activity
  const payload = { ...activity.payload }
  delete payload.fromName
  delete payload.toName
  return { ...activity, payload }
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>
    return Object.fromEntries(Object.keys(object).sort(order).map((key) => [key, canonical(object[key])]))
  }
  return value
}
export const stableStringify = (value: unknown) => JSON.stringify(canonical(value))
export const equal = (a: unknown, b: unknown) => stableStringify(a) === stableStringify(b)
export const fingerprint = (value: unknown) => createHash("sha256").update(stableStringify(value)).digest("hex")

const SECRET = /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|\b(?:gh[pousr]_[a-z0-9]{30,}|github_pat_[a-z0-9_]{30,}|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[baprs]-[a-z0-9-]{10,}|sk-(?:proj-)?[a-z0-9_-]{20,}|AIza[a-z0-9_-]{35}|eyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+)\b|https?:\/\/[^/\s:@]+:[^/\s@]+@/i
const SESSION = /\bses_[a-z0-9_-]+\b/gi
const PRIVATE_KEY = /^(?:sessions?|sessionids?|sessionlinks?|server(?:id|url|route)?|(?:local)?deliveryproof(?:metadata)?|notifications?|unread(?:count|markers?)?|read(?:at|markers?)|prefs|preferences?|transcripts?|credentials?|tokens?)$/i
const windowsPath = (s: string) => /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(s)
const OMITTED = "[local path omitted]"
const URL = /(?<![\w/\\])[a-z][a-z\d+.-]*:\/\/[^\s`"'<>()[\]{}]+/gi
const DEVICE = /^[\\/]{2}[?.][\\/]/
const DEVICE_PATH = /(["'`])([\\/]{2}[?.][\\/][^\r\n"'`]*)\1|[\\/]{2}[?.][\\/][^\s`"'<>()[\]{}&?#]*/g
const PATH = /(?<![\w/\\])(?:(["'`])((?:[A-Za-z]:[\\/]|[\\/])[^\r\n"'`]*)\1|[\\/]{2}[^/\\\s`"'<>()[\]{}&?#]+[\\/][^\s`"'<>()[\]{}&?#]+|\/[^\s`"'<>()[\]{}&?#]*)|(?<![\w/])[A-Za-z]:[\\/][^\s`"'<>()[\]{}&?#]*/g
const MACHINE_ROOT = /^(?:[A-Za-z]:[\\/]|[\\/]{2}(?:[?.][\\/]|[^/\\\s]+[\\/][^/\\\s]+)|\/(?:mnt\/[A-Za-z](?:\/|$)|Users\/[^/]+|home\/[^/]+|root\/))/
const ESCAPES = /%(?:[0-7][\da-f]|(?:c[2-9a-f]|d[\da-f])%[89ab][\da-f]|e[\da-f](?:%[89ab][\da-f]){2}|f[0-4](?:%[89ab][\da-f]){3})/gi

// Scan a decoded view and track the exact original span of every decoded
// character. Unrelated routes, escapes and prose remain byte-for-byte intact.
function decodedView(text: string) {
  // Without a percent escape every scan offset is already an original
  // UTF-16 offset. Still run all path, URL and device checks below.
  if (!text.includes("%")) return { view: text, scan: text, spans: undefined }
  let view = text
  let spans = Array.from({ length: text.length }, (_, i) => ({ start: i, end: i + 1, depth: 0 }))
  for (let depth = 1; depth <= 4; depth++) {
    const next: typeof spans = []
    let at = 0
    const decoded = view.replace(ESCAPES, (raw, offset: number) => {
      let value: string
      try { value = decodeURIComponent(raw) } catch { return raw }
      for (; at < offset; at++) next.push(spans[at]!)
      at = offset + raw.length
      const span = { start: spans[offset]!.start, end: spans[at - 1]!.end, depth }
      for (let i = 0; i < value.length; i++) next.push(span)
      return value
    })
    if (decoded === view) break
    for (; at < spans.length; at++) next.push(spans[at]!)
    view = decoded
    spans = next
  }
  // Encoded spaces in a URL/path are part of its name, not prose delimiters.
  const scan = view.replace(/\s/g, (space, at: number) => spans[at]!.depth ? "\u0001" : space)
  return { view, scan, spans }
}

function rewritePath(candidate: string, checkout?: string) {
  if (DEVICE.test(candidate)) return OMITTED
  const windows = windowsPath(candidate) || /^\/mnt\/[a-z](?:\/|$)/i.test(candidate) && !!checkout && windowsPath(checkout)
  const adapt = (path: string) => windows
    ? path.replace(/^\/mnt\/([a-z])(?:\/|$)/i, "$1:/")
    : path
  const paths = windows ? win32 : posix
  if (checkout && paths.isAbsolute(adapt(checkout)) && paths.isAbsolute(adapt(candidate)) &&
      (windows ? windowsPath(adapt(candidate)) && windowsPath(adapt(checkout)) : !windowsPath(checkout))) {
    const root = paths.normalize(adapt(checkout))
    const absolute = paths.normalize(adapt(candidate))
    const relative = paths.relative(root, absolute)
    if (!paths.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${paths.sep}`)) {
      return relative.replace(/\\/g, "/") || "."
    }
  }
  return OMITTED
}

export function safeText(text: string, checkout?: string) {
  text = text.replace(SESSION, "[local session omitted]")
  // Every path or URL needs a separator, literal or percent-encoded.
  // Avoid allocating a span per character for plain descriptions.
  if (!/[\\/%]/.test(text)) return text
  const { view, scan, spans } = decodedView(text)
  let output = "", cursor = 0
  const replace = (start: number, end: number, replacement: string) => {
    output += text.slice(cursor, spans ? spans[start]!.start : start) + replacement
    cursor = spans ? spans[end - 1]!.end : end
  }
  const ordinaryPaths = (segment: string, offset: number, url = false, publicRoute = false) => {
    for (const match of segment.matchAll(PATH)) {
      const quoted = match[2] !== undefined
      let start = offset + match.index + Number(quoted)
      const length = (quoted ? match[2]! : match[0].replace(/[.,;!]+$/, "")).length
      if (!length) continue
      const end = start + length
      let path = view.slice(start, end)
      // A nested URL's scheme separator isn't a Windows network path.
      const nested = path.startsWith("//") && /(?:^|[?&=#])[a-z][a-z\d+.-]+:$/i.test(segment.slice(0, match.index))
      // On a public URL route a literal machine-looking path (for example, a
      // first segment such as home, Users or mnt) is a web route, not this
      // computer. An escaped segment, a device prefix or a query/fragment can
      // still hide a machine path.
      if (publicRoute && !nested && MACHINE_ROOT.test(path) && !spans?.[start]?.depth) continue
      let relative = nested ? OMITTED : rewritePath(path, checkout)
      if (nested || !MACHINE_ROOT.test(path) && relative === OMITTED) {
        // A URL route can itself carry an escaped absolute path. Scan rooted
        // suffixes that started with an encoded byte, not normal route segments.
        if (!spans) continue
        let found = false
        for (let i = nested ? 2 : 1; i < path.length; i++) {
          if (!spans[start + i]!.depth || !/[\\/A-Za-z]/.test(path[i]!)) continue
          const candidate = path.slice(i)
          if (!MACHINE_ROOT.test(candidate)) continue
          path = candidate
          start += i
          relative = rewritePath(path, checkout)
          found = true
          break
        }
        if (!found) continue
      }
      let replacement = relative
      if (url && relative !== OMITTED) {
        const depth = spans ? spans.slice(start, end).reduce((max, span) => Math.max(max, span.depth), 1) : 1
        replacement = relative.split("/").map((part) => {
          for (let i = 0; i < depth; i++) part = encodeURIComponent(part)
          return part
        }).join("/")
      }
      replace(start, end, (url && start === offset && path.startsWith("/") ? "/" : "") + replacement)
    }
  }
  const paths = (segment: string, offset: number, url = false, publicRoute = false) => {
    // Check device prefixes before the normal path scan can consume their
    // separators and treat '?' as a URL query delimiter.
    let at = 0
    for (const match of segment.matchAll(DEVICE_PATH)) {
      ordinaryPaths(segment.slice(at, match.index), offset + at, url, publicRoute)
      const quoted = match[2] !== undefined
      const start = match.index + Number(quoted)
      const length = (quoted ? match[2]! : match[0].replace(/[.,;!]+$/, "")).length
      replace(offset + start, offset + start + length, OMITTED)
      at = match.index + match[0].length
    }
    ordinaryPaths(segment.slice(at), offset + at, url, publicRoute)
  }
  // A literal '?' or '#' (not a percent-encoded one) starts the query or fragment.
  const delimiter = (from: number, to: number) => {
    for (let i = from; i < to; i++) {
      const char = view[i]
      if (char !== "?" && char !== "#") continue
      if (!spans) return i
      const span = spans[i]!
      if (span.end - span.start === 1 && text[span.start] === char) return i
    }
    return -1
  }
  let at = 0
  for (const match of scan.matchAll(URL)) {
    paths(scan.slice(at, match.index), at)
    const end = match.index + match[0].length
    const prefix = /^[a-z][a-z\d+.-]*:\/\/[^/\\?#]*/i.exec(match[0])![0]
    if (/^file:/i.test(prefix)) {
      const host = prefix.slice("file://".length)
      const tail = view.slice(match.index + prefix.length, end)
      const local = host && host.toLowerCase() !== "localhost" ? `//${host}${tail}` : tail.replace(/^\/([a-z]:[\\/])/i, "$1")
      replace(match.index, end, rewritePath(local, checkout))
    } else {
      // Leave the literal path of a public route intact; scrub escaped paths,
      // device prefixes and the query/fragment, where a machine path can hide.
      const body = match.index + prefix.length
      const split = delimiter(body, end)
      paths(scan.slice(body, split < 0 ? end : split), body, true, true)
      if (split >= 0) paths(scan.slice(split, end), split, true)
    }
    at = end
  }
  paths(scan.slice(at), at)
  return output + text.slice(cursor)
}

/** Screen only allowlisted data; local metadata cannot quarantine a shared entry. */
export class SuspectedSecret extends Error {}
const privateKey = (key: string) => PRIVATE_KEY.test(key.replace(/[^a-z0-9]/gi, ""))

/** Parsed JSON only. Check the same keys and strings as cleanValue without
 * constructing and serializing two complete boards just to compare them. */
export function isCleanJson(value: unknown): boolean {
  if (typeof value === "string") return cleanValue(value) === value
  if (Array.isArray(value)) return value.every(isCleanJson)
  if (value && typeof value === "object") {
    return Object.entries(value).every(([key, item]) =>
      !privateKey(key) && cleanValue(key) === key && isCleanJson(item))
  }
  return true
}

export function cleanValue(value: unknown, checkout?: string, onRewrite?: () => void): unknown {
  if (typeof value === "string") {
    if (SECRET.test(value)) throw new SuspectedSecret("Suspected secret.")
    const safe = safeText(value, checkout)
    if (safe !== value) onRewrite?.()
    return safe
  }
  if (Array.isArray(value)) return value.map((item) => cleanValue(item, checkout, onRewrite))
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !privateKey(key))
      .map(([key, val]) => [cleanValue(key, checkout, onRewrite), cleanValue(val, checkout, onRewrite)]))
  }
  return value
}

export const cardFields = ["title", "description", "priority", "issueType", "assignee", "parentId", "startDate",
  "dueDate", "estimateMinutes", "spentMinutes", "remainingMinutes", "createdAt"] as const satisfies readonly (keyof SharedCard)[]
const card = (c: Card | SharedCard): SharedCard => ({
  id: c.id, columnId: c.columnId, rank: c.rank, title: c.title, description: c.description,
  priority: c.priority, issueType: c.issueType, assignee: c.assignee, parentId: c.parentId,
  startDate: c.startDate, dueDate: c.dueDate, estimateMinutes: c.estimateMinutes, spentMinutes: c.spentMinutes,
  remainingMinutes: c.remainingMinutes, customFields: c.customFields, createdAt: c.createdAt,
  updatedAt: c.updatedAt, completedAt: c.completedAt,
})
export const comment = (c: Comment | SharedComment): SharedComment => ({
  id: c.id, cardId: c.cardId, parentId: c.parentId, author: c.author, body: c.body,
  ...(c.kind === "delivery" && { kind: c.kind }),
  reactions: Object.fromEntries(Object.entries(c.reactions).map(([glyph, people]) => [glyph, [...new Set(people)].sort(order)])),
  createdAt: c.createdAt, editedAt: c.editedAt,
})

const activityFields = new Set<string>([...cardFields, "customFields", "columnId", "completedAt"])
function activity(a: Activity): Activity | undefined {
  const p = a.payload
  const string = (key: string) => typeof p[key] === "string" ? p[key] : undefined
  let payload: Activity["payload"]
  switch (a.type) {
    case "created": payload = { column: string("column") }; break
    case "moved": payload = {
      ...(string("from") !== undefined && { from: string("from") }),
      ...(string("to") !== undefined && { to: string("to") }),
    }; break
    case "edited": payload = { fields: Array.isArray(p.fields) ? p.fields.filter((f) => typeof f === "string" && activityFields.has(f)) : [] }; break
    case "commented": payload = { comment: string("comment") }; break
    case "linked": case "unlinked": payload = { type: string("type"), card: string("card"), title: string("title") }; break
    default: return undefined
  }
  return { id: a.id, cardId: a.cardId, actor: a.actor, type: a.type, payload, at: a.at }
}

export function projectBoard(board: Board | SharedBoard, checkout?: string) {
  const quarantined: Quarantine[] = []
  let rewrittenTexts = 0
  const hidden = new Set<string>()
  const quarantine = (entity: EntityKind, id: string, reason: Quarantine["reason"]) => {
    const digest = fingerprint(id)
    if (hidden.has(`${entity}:${digest}`)) return
    hidden.add(`${entity}:${digest}`)
    quarantined.push({ entity, id: digest, reason })
  }
  const collect = <T extends { id: string }>(entity: EntityKind, entries: (T | undefined)[], sorted = true): T[] => {
    const result: T[] = []
    for (const entry of entries) {
      if (!entry) continue
      try {
        const safe = cleanValue(entry, checkout, () => { rewrittenTexts++ }) as T
        // Never rewrite identifiers or put their original text in quarantine metadata.
        if (safe.id !== entry.id) throw new SuspectedSecret()
        result.push(safe)
      } catch (error) {
        if (!(error instanceof SuspectedSecret)) throw error
        quarantine(entity, entry.id, "suspected secret")
      }
    }
    return sorted ? result.sort((a, b) => order(a.id, b.id)) : result
  }
  const columns = collect("column", board.columns.map(({ id, name, wipLimit, done }): Column => ({ id, name, wipLimit, done })), false)
  const customFieldDefs = collect("field", board.customFieldDefs.map(({ id, name, type, options, formula }): CustomFieldDef => ({ id, name, type, options, formula })))
  let cards = collect("card", board.cards.map(card))
  let comments = collect("comment", board.comments.map(comment))
  const blocked = (entity: EntityKind, id: string) => hidden.size > 0 && hidden.has(`${entity}:${fingerprint(id)}`)
  const filter = <T extends { id: string }>(entity: EntityKind, entries: T[], keep: (entry: T) => boolean) =>
    entries.filter((entry) => {
      if (keep(entry)) return true
      quarantine(entity, entry.id, "excluded dependency")
      return false
    })
  const columnIds = new Set(columns.map(({ id }) => id))
  const fieldIds = new Set(customFieldDefs.map(({ id }) => id))
  const originalCards = new Map(cards.map((c) => [c.id, c]))
  const cycles = new Set<string>()
  for (const { id } of cards) {
    const chain = new Set<string>()
    let next: string | null = id
    while (next && !chain.has(next)) {
      chain.add(next)
      next = originalCards.get(next)?.parentId ?? null
    }
    if (next) cycles.add(id)
  }
  do {
    const count = cards.length
    const present = new Set(cards.map(({ id }) => id))
    cards = filter("card", cards, (c) => columnIds.has(c.columnId) && !cycles.has(c.id) &&
      (!c.parentId || present.has(c.parentId)) && Object.keys(c.customFields).every((id) => fieldIds.has(id)))
    if (cards.length === count) break
  } while (true)
  const cardIds = new Set(cards.map(({ id }) => id))
  const threadRoots = new Map(comments.filter((c) => !c.parentId).map((c) => [c.id, c]))
  comments = filter("comment", comments, (c) => cardIds.has(c.cardId) && (!c.parentId || threadRoots.get(c.parentId)?.cardId === c.cardId))
  const linkEntries = collect("link", board.links.map(({ id, pair, cardId, linkedId, type }): Link => ({ id, pair, cardId, linkedId, type })))
  const pairs = new Map<string, Link[]>()
  for (const link of linkEntries) pairs.set(link.pair, [...pairs.get(link.pair) ?? [], link])
  const validPairs = new Set<string>()
  for (const [pair, [a, b, ...rest]] of pairs) {
    if (a && b && !rest.length && a.id !== b.id && a.cardId !== a.linkedId && cardIds.has(a.cardId) && cardIds.has(a.linkedId) &&
        a.cardId === b.linkedId && a.linkedId === b.cardId && INVERSE_LINK[a.type] === b.type) validPairs.add(pair)
  }
  const links = filter("link", linkEntries, (l) => validPairs.has(l.pair))
  const entries = filter("activity", collect("activity", board.activity.map(activity)),
    (a) => !blocked("card", a.cardId) &&
      !(typeof a.payload.comment === "string" && blocked("comment", a.payload.comment)) &&
      !(typeof a.payload.card === "string" && blocked("card", a.payload.card)))
  const shared: SharedBoard = { version: board.version, columns, customFieldDefs, cards, comments, links, activity: entries }
  return {
    board: shared, fingerprint: fingerprint(shared), rewrittenTexts,
    quarantined: quarantined.sort((a, b) => order(`${a.entity}:${a.id}`, `${b.entity}:${b.id}`)),
  }
}
