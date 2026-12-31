import { createCard, defaultEnv } from "./board"
import type { HookHost } from "./hooks-engine"
import type { BoardEvent } from "./hooks-events"
import { INDEX_LIMIT } from "./hooks-policy"
import type { StarterHost } from "./hooks-starters"
import type { Board } from "./model"
import { BoardConflict, read, write, type QueueEdit } from "./server-store"

/** What the maintenance card is called, on the board and in messages. */
export const MAINTENANCE = "Docs and memory maintenance"

/** The last maintenance: its card, how big the index was then, and the epic delivery that asked for it. */
interface Tidied { cardId: string; bytes: number; epic?: string }

/**
 * Opens one ordinary card for docs and memory maintenance, so the changes go through delivery_check and Review like any other.
 * Asked for when an epic finishes, or when the memory index is over its limit and grew by a tenth since the last maintenance.
 * Called under the project hook queue.
 */
export function tidyUp(store: Pick<HookHost, "get" | "set">, project: string, host: Pick<StarterHost, "indexBytes" | "sendMain">,
  enqueue: QueueEdit, changed: (version: number) => Promise<void>) {
  const key = `hookTidy:${project}`
  return async (seen: Board, event: BoardEvent): Promise<{ reason?: string; sessionID?: string }> => {
    const last = await store.get(key) as Tidied | undefined
    const bytes = await host.indexBytes?.() ?? 0
    const done = new Set(seen.columns.filter(c => c.done).map(c => c.id))
    if (last && event.cardId === last.cardId) {
      // What is left after maintenance is what this project needs; only new growth asks again.
      await store.set(key, { ...last, bytes })
      return { reason: "this is the maintenance card" }
    }
    const open = last && seen.cards.find(c => c.id === last.cardId)
    if (open && !done.has(open.columnId)) return { reason: "a maintenance card is already open" }
    const card = seen.cards.find(c => c.id === event.cardId)
    if (!card) return { reason: "missing card" }
    const epicDone = event.type === "epic.childrenDone"
    const targets = new Set(epicDone ? seen.cards.filter(c => c.parentId === card.id).map(c => c.id) : [card.id])
    // Only a chat of this server signs a delivery here, so a board shared between machines gets one card, not one from each.
    const deliveries = seen.comments.filter(c => targets.has(c.cardId) && c.kind === "delivery" && c.sessionID)
    if (!deliveries.length) return { reason: "nothing delivered from here" }
    const epic = epicDone ? `${card.id}:${deliveries.at(-1)!.id}` : undefined
    const large = bytes > INDEX_LIMIT && bytes > (last?.bytes ?? 0) * 1.1
    if (!large && (!epic || epic === last?.epic)) return { reason: "no maintenance needed" }

    const why = [
      ...(epic ? [`The epic "${card.title}" (${card.id}) is finished.`] : []),
      ...(large ? [`The memory index MEMORY.md is ${bytes} bytes. Chats read only its first ${INDEX_LIMIT}.`] : []),
    ].join(" ")
    const description = `${why}\n\n` +
      "Merge overlapping memory notes and documentation, and trim what is out of date. Remove or change only what the current code and the evidence support. " +
      "Use the project's reviewed memory helper for notes; do not edit them by hand. Keep every decision that still holds.\n\n" +
      (epic ? `Start with what this epic changed: ${[...targets].slice(0, 30).join(", ")}.\n\n` : "") +
      "Deliver this card like any other: delivery_check, a delivery comment, then Review."
    const env = defaultEnv("Kanban hooks")
    let cardId = ""
    for (let attempt = 1; ; attempt++) {
      const current = await read(store, project)
      if (!current || current.error) throw Error("Board unavailable")
      const made = createCard(current.board, { title: MAINTENANCE, description, priority: "low" }, env)
      cardId = made.card.id
      // Remembered first: after a crash the same event cannot open a second card.
      await store.set(key, { cardId, bytes, ...((epic ?? last?.epic) && { epic: epic ?? last?.epic }) })
      try {
        const saved = await write(store, project, made.board, current.version, undefined, undefined, enqueue)
        await changed(saved.version)
        break
      } catch (error) {
        if (error instanceof BoardConflict && attempt < 5) continue
        await store.set(key, last ?? null)
        throw error
      }
    }
    // The card is the request. The message only tells the chat that finished the work; without one the card waits in its column.
    const sources = [...new Set(deliveries.map(c => c.sessionID!))]
    const sessionID = await host.sendMain?.(sources,
      `The board opened card ${cardId}, "${MAINTENANCE}". Read it with kanban_get and do it in this chat after your current work.`,
      "Kanban: a docs and memory maintenance card", async () => {}).catch(() => undefined)
    return { sessionID }
  }
}