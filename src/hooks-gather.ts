import type { HookHost } from "./hooks-engine"
import type { Reservation } from "./hooks-starters"
import type { Board } from "./model"

/** A card of an epic or story that entered Review and waits for the cards moved with it. */
export type GatheredReview = { cardId: string; from: string; until: number }

/** Cards moved one after another arrive this close together. Every further card starts the wait again. */
export const GATHER_MS = 30_000
/** A review that never answered must not hold up the rest of its story for longer than this. */
const ANSWER_MS = 15 * 60_000

/** The epic or story a card is reviewed with: its parent, or the card itself when it has subtasks. */
export function reviewGroup(board: Board, cardId: string) {
  const card = board.cards.find(c => c.id === cardId)
  return card?.parentId ?? (board.cards.some(c => c.parentId === cardId) ? cardId : undefined)
}

/**
 * Cards of one epic or story that enter Review together get one Reviewer (owner, 2026-12-31): five subtasks used to start five.
 * Stored, so a restart loses none. Called under the project hook queue.
 */
export function gatheredReviews(store: Pick<HookHost, "get" | "set">, project: string) {
  const key = `hookGather:${project}`
  const list = async () => (await store.get(key) ?? []) as GatheredReview[]
  return {
    list,
    async add(row: GatheredReview) { await store.set(key, [...(await list()).filter(r => r.cardId !== row.cardId), row]) },
    async drop(ids: readonly string[]) {
      const rows = await list()
      const kept = rows.filter(r => !ids.includes(r.cardId))
      if (kept.length !== rows.length) await store.set(key, kept)
    },
    /** The rows of this group, once nobody has joined for a while and no review of the same group is still running. */
    async ready(board: Board, group: string, now: number) {
      const rows = (await list()).filter(r => reviewGroup(board, r.cardId) === group)
      const reservations = (await store.get(`hookReservations:${project}`) ?? []) as Reservation[]
      const running = reservations.some(r => r.agent === "Reviewer" && r.review && !r.review.outcome &&
        r.time > now - ANSWER_MS && reviewGroup(board, r.review.cardID) === group)
      return !running && rows.every(r => r.until <= now) ? rows : []
    },
  }
}
