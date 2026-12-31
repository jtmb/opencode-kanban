import type { BoardEvent } from "./hooks-events"

/** "Tidy" is no agent: that hook opens one card for docs and memory maintenance (hooks-tidy.ts). */
export type StarterAgent = "Reviewer" | "Docs" | "Memories" | "Tidy"
/** The memory index is read into every chat; above this size it is cut off there. */
export const INDEX_LIMIT = 6000
export interface DeliveryContext {
  event: BoardEvent
  reviewColumn: string
  /** Stable delivery identity shared by all children reporting the same change. */
  delivery?: string
  changes: readonly ("behaviour" | "docs" | "decision")[]
  now: number
  hourlyLimit: number
  reservations: readonly { agent: string; delivery: string; time: number }[]
}

/** Pure preview. The dispatcher must check again and reserve under the board
 * queue before sending a prompt. Never derive limits from card content. */
export function starterDecision(agent: StarterAgent, input: DeliveryContext) {
  const { event, delivery, reservations, now, hourlyLimit } = input
  if (agent === "Reviewer") {
    if (event.type !== "card.moved" || event.to !== input.reviewColumn || event.from === event.to) return "irrelevant"
  } else {
    if (event.type !== "card.done" && event.type !== "epic.childrenDone") return "irrelevant"
    if (!input.changes.length) return "state only"
  }
  if (!delivery?.trim()) return "missing delivery"
  if (reservations.some(row => row.agent === agent && row.delivery === delivery)) return "duplicate"
  if (!Number.isSafeInteger(hourlyLimit) || hourlyLimit < 1 || !Number.isFinite(now) ||
    reservations.filter(row => row.time > now - 3_600_000).length >= hourlyLimit) return "hourly limit"
  return "dispatch"
}

/** When the rolling hour has room again, with `ahead` other starts waiting first. Undefined: the limit itself is invalid. */
export function limitLiftsAt(reservations: readonly { time: number }[], limit: number, now: number, ahead = 0) {
  if (!Number.isSafeInteger(limit) || limit < 1) return
  const times = reservations.map(row => row.time).filter(time => time > now - 3_600_000).sort((a, b) => a - b)
  const last = times[Math.min(times.length - 1, times.length - limit + ahead)]
  return last === undefined ? now : last + 3_600_000
}
