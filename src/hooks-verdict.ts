import { addComment, defaultEnv } from "./board"
import { deliveryKey, type Reservation } from "./hooks-starters"
import { read, write, type QueueEdit } from "./server-store"
import type { HookHost } from "./hooks-engine"

type Message = {
  tokens?: { input: number; output: number }
  type: string; id?: string; agent?: string; finish?: string; error?: unknown
  time?: { created?: unknown; completed?: unknown }; content?: readonly { type: string; text?: string }[]
}

/** The finished reply to this prompt, or nothing while it is not one. */
function reply(messages: readonly Message[], prompt: string) {
  const users = messages.filter(m => m.type === "user")
  // OpenCode 2.6.6 closes a finished turn with an "idle" entry after the reply.
  const last = messages.filter(m => m.type !== "idle").at(-1)
  if (users.length !== 1 || users[0]?.id !== prompt || last?.type !== "assistant" ||
      last.agent !== "Reviewer" || last.error || last.finish !== "stop" || last.time?.completed == null) return
  return last.content?.filter(p => p.type === "text").map(p => p.text).join("").trim()
}

/** The part of a shared review that is about one card. Two sections for the same card are ambiguous. */
function section(text: string, cardID: string) {
  const parts = text.split(/^[#*\s]*CARD[: ]+/m).slice(1).filter(part => part.split(/\r?\n/)[0]!.replace(/[`*\s]+/g, "") === cardID)
  return parts.length === 1 ? parts[0]!.slice(parts[0]!.indexOf("\n") + 1).trim() : undefined
}

function verdict(text: string | undefined) {
  if (!text || text.length > 16000) return
  const [first, ...rest] = text.split(/\r?\n/)
  if (first !== "ACCEPT" && first !== "CHANGES REQUESTED") return
  // The shipped Reviewer also ends with its verdict. Repeating it is fine; a different one makes the reply ambiguous.
  const later = rest.map(line => line.trim()).filter(Boolean)
  const repeats = later.filter(line => /^(ACCEPT|CHANGES REQUESTED)$/i.test(line))
  if (repeats.length === later.length || repeats.some(line => line.toUpperCase() !== first)) return
  return text
}

/** Called under the project hook queue. Never derive the reply target from model text. */
export async function collectVerdict(store: Pick<HookHost, "get" | "set">, project: string, sessionID: string,
  context: () => Promise<readonly Message[]>, enqueue: QueueEdit, changed: (version: number) => Promise<void>) {
  const key = `hookReservations:${project}`
  const rows = structuredClone((await store.get(key) ?? []) as Reservation[])
  const mine = rows.filter(r => r.agent === "Reviewer" && r.review?.sessionID === sessionID && !r.review.outcome)
  if (!mine.length) return
  const messages = await context()
  const text = reply(messages, mine[0]!.review!.messageID)
  if (!text) return
  const current = await read(store, project)
  if (!current || current.error) return
  let { board } = current
  let settled = false
  for (const row of mine) {
    const review = row.review!
    const body = verdict(review.together ? section(text, review.cardID) : text)
    // A shared review that left this card out has finished, so nothing more will come. Say so instead of waiting for ever.
    const missing = review.together && !body
    if (!body && !missing) continue
    settled = true
    const card = board.cards.find(c => c.id === review.cardID)
    const delivery = board.comments.filter(c => c.cardId === review.cardID && c.kind === "delivery").at(-1)
    if (!card || card.columnId !== "review" || !delivery || deliveryKey(delivery) !== row.delivery) {
      review.outcome = "stale"
      continue
    }
    const said = body ?? "The shared review ended without a clear verdict for this card. Deliver it again to have it reviewed."
    const author = body ? "Reviewer" : "Kanban hooks"
    // Already there: the previous board write succeeded but its receipt may have been lost.
    if (!board.comments.some(c => c.cardId === card.id && c.parentId === delivery.id && c.sessionID === sessionID && c.author === author && c.body === said)) {
      board = addComment(board, card.id, said, defaultEnv(author), delivery.id, undefined, sessionID).board
    }
    review.outcome = body ? "posted" : "missing"
  }
  if (!settled) return
  if (board !== current.board) {
    const saved = await write(store, project, board, current.version, undefined, undefined, enqueue)
    await changed(saved.version)
  }  // Usage belongs to the verified response, not the prompt submission.
  const replies = messages.filter(m => m.type === "assistant")
  if (replies.every(m => m.tokens && [m.tokens.input, m.tokens.output].every(n => Number.isSafeInteger(n) && n >= 0))) {
    const tokens = replies.reduce((sum, m) => sum + m.tokens!.input + m.tokens!.output, 0)
    const historyKey = `hookRuns:${project}`
    const history = await store.get(historyKey)
    if (Array.isArray(history) && Number.isSafeInteger(tokens)) {
      const index = history.findIndex(r => r.hookId === "review-gate" && r.sessionID === sessionID)
      if (index >= 0) await store.set(historyKey, history.map((r, i) => i === index ? { ...r, tokens } : r))
    }
  }
  await store.set(key, rows)
}
