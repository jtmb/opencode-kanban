// Local notifications for assignments and mentions (Ingenium task_notifications, with `readAt` that works).
import type { Board, Card, Notification } from "./model"
import type { Env } from "./board"
import { parseMentions } from "./mentions"

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

/** Adds a notification unless the recipient already has an unread one of that kind for that card. */
export function notify(board: Board, recipient: string, cardId: string, kind: Notification["kind"], env: Env): Board {
  const who = recipient.trim()
  if (!who) return board
  if (board.notifications.some((n) => n.recipient === who && n.cardId === cardId && n.kind === kind && !n.readAt)) {
    return board
  }
  const next = clone(board)
  next.notifications.push({ id: env.id(), recipient: who, cardId, kind, at: env.now(), readAt: null })
  return next
}

/**
 * Notifications implied by a card change: a new assignee is told about the assignment, and every name
 * mentioned in the new text that was not mentioned before is told about the mention.
 */
export function notifyForChange(
  board: Board,
  before: Pick<Card, "assignee" | "description"> | undefined,
  after: Card,
  env: Env,
  extraText?: { before: string; after: string },
): Board {
  let next = board
  if (after.assignee && after.assignee !== before?.assignee) next = notify(next, after.assignee, after.id, "assigned", env)
  const old = new Set(parseMentions(`${before?.description ?? ""}\n${extraText?.before ?? ""}`))
  for (const name of parseMentions(`${after.description}\n${extraText?.after ?? ""}`)) {
    if (!old.has(name)) next = notify(next, name, after.id, "mentioned", env)
  }
  return next
}

/** Mentions in a new comment notify each mentioned name. */
export function notifyForComment(board: Board, cardId: string, body: string, env: Env): Board {
  let next = board
  for (const name of parseMentions(body)) next = notify(next, name, cardId, "mentioned", env)
  return next
}

export function markRead(board: Board, id: string, env: Env): Board {
  const next = clone(board)
  const n = next.notifications.find((item) => item.id === id)
  if (n && !n.readAt) n.readAt = env.now()
  return next
}

export function markAllRead(board: Board, env: Env, recipient?: string): Board {
  const next = clone(board)
  const now = env.now()
  for (const n of next.notifications) if (!n.readAt && (!recipient || n.recipient === recipient)) n.readAt = now
  return next
}

export function unread(board: Board, recipient?: string): Notification[] {
  return board.notifications.filter((n) => !n.readAt && (!recipient || n.recipient === recipient))
}

export function sortedNotifications(board: Board): Notification[] {
  return [...board.notifications].sort((a, b) => {
    if (!a.readAt !== !b.readAt) return a.readAt ? 1 : -1
    return a.at < b.at ? 1 : a.at > b.at ? -1 : 0
  })
}

export function describeNotification(board: Board, n: Notification): string {
  const title = board.cards.find((card) => card.id === n.cardId)?.title ?? "a card"
  if (n.kind === "hook") return `${title}: ${n.text || "Board reminder"}`
  return n.kind === "assigned" ? `${n.recipient} was assigned “${title}”` : `${n.recipient} was mentioned on “${title}”`
}
