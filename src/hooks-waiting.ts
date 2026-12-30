import { addComment, defaultEnv, editComment } from "./board"
import type { HookHost } from "./hooks-engine"
import { limitLiftsAt } from "./hooks-policy"
import type { Reservation } from "./hooks-starters"
import type { Board } from "./model"
import { BoardConflict, read, write, type QueueEdit } from "./server-store"

/** A review the hourly limit stopped. The scanner starts it once `until` has passed. */
export type WaitingReview = { cardId: string; from: string; delivery: string; commentId: string; until: number }

const clock = (time: number) => `${new Date(Math.ceil(time / 60000) * 60000).toISOString().slice(0, 16).replace("T", " ")} UTC`

/** One piece of advice, and the right one: after an unconfirmed prompt a second try could mean two reviews. */
function failure(reason = "unknown reason") {
  if (reason.startsWith("Dispatch unconfirmed")) {
    return "The waiting review may have started: OpenCode did not confirm it. If no verdict appears here, check the Reviewer chat before you try again."
  }
  const why = reason.startsWith("Reviewer prompt not sent") ? "the Reviewer could not be reached" : reason.replace(/\.+$/, "")
  return `The waiting review did not start: ${why}. Move the card out of Review and back to try again.`
}

/** Called under the project hook queue. Each review keeps one note on its card, edited as things change. */
export function waitingReviews(store: Pick<HookHost, "get" | "set">, project: string, enqueue: QueueEdit,
  changed: (version: number) => Promise<void>) {
  const key = `hookWaiting:${project}`
  const list = async () => (await store.get(key) ?? []) as WaitingReview[]
  const env = defaultEnv("Kanban hooks")

  async function note(row: WaitingReview, body: string, create = false) {
    for (let attempt = 1; ; attempt++) {
      const current = await read(store, project)
      if (!current || current.error) throw Error("Board unavailable")
      const { board } = current
      const exists = board.comments.some(c => c.id === row.commentId)
      if (!exists && !(create && board.cards.some(c => c.id === row.cardId))) return
      const parent = board.comments.some(c => c.id === row.delivery) ? row.delivery : null
      const next = exists ? editComment(board, row.commentId, body, env)
        : addComment(board, row.cardId, body, { ...env, id: () => row.commentId }, parent).board
      if (next === board) return
      try {
        const saved = await write(store, project, next, current.version, undefined, undefined, enqueue)
        return await changed(saved.version)
      } catch (error) {
        // Somebody edited the board in between: read it again.
        if (!(error instanceof BoardConflict) || attempt === 5) throw error
      }
    }
  }
  async function finish(row: WaitingReview, body: string) {
    await note(row, body)
    await store.set(key, (await list()).filter(r => r.commentId !== row.commentId))
  }
  const waitingText = (limit: number, until: number) => `Review waiting. This board has started ${limit} agents in the last hour, which is its limit. ` +
    `The review starts by itself at about ${clock(until)} if the card is still in Review. Nobody needs to move the card.`
  const lifts = async (limit: number, now: number, ahead: number) =>
    limitLiftsAt((await store.get(`hookReservations:${project}`) ?? []) as Reservation[], limit, now, ahead)
  return {
    list,
    finish,
    /** Remembers the review and says so on the card. Returns when it starts, or undefined when no wait can help. */
    async hold(board: Board, cardId: string, from: string, limit: number) {
      const delivery = board.comments.filter(c => c.cardId === cardId && c.kind === "delivery").at(-1)
      if (!delivery) return
      let rows = await list()
      const old = rows.find(r => r.cardId === cardId)
      if (old && old.delivery !== delivery.id) {
        await finish(old, "This review did not start: a newer delivery replaced this one.")
        rows = await list()
      }
      const index = rows.findIndex(r => r.cardId === cardId)
      const until = await lifts(limit, Date.now(), index < 0 ? rows.length : index)
      if (until === undefined) return
      const row = { cardId, from, delivery: delivery.id, commentId: rows[index]?.commentId ?? env.id(), until }
      // The record comes first: after a crash the same job writes the same note, never a second one.
      await store.set(key, index < 0 ? [...rows, row] : rows.map(r => r.cardId === cardId ? row : r))
      await note(row, waitingText(limit, until), true)
      return clock(until)
    },
    /** A review that no longer waits leaves its place to the ones behind it, so they start earlier. Never later: a run that finds no room does that. */
    async moveUp(limit: number, now: number) {
      const rows = await list()
      for (const [index, row] of rows.entries()) {
        const until = await lifts(limit, now, index)
        if (until === undefined || until >= row.until) continue
        const moved = { ...row, until }
        await store.set(key, (await list()).map(r => r.commentId === row.commentId ? moved : r))
        // Due now: the start itself edits the note.
        if (until > now) await note(moved, waitingText(limit, until))
      }
    },
    /** The Subagents settings refused this review: say so on the card, once per delivery, and correct it when it does start. */
    async refusal(board: Board, cardId: string, result: { sessionID?: string; reason?: string; refused?: boolean }) {
      const delivery = board.comments.filter(c => c.cardId === cardId && c.kind === "delivery").at(-1)
      if (!delivery || !(result.refused || result.sessionID)) return
      const row = { cardId, from: "", delivery: delivery.id, commentId: `${delivery.id}-refused`, until: 0 }
      await note(row, result.refused
        ? `The review did not start. ${result.reason} Change that under Subagents in the chat, or in Settings, Subagent defaults, then move the card out of Review and back.`
        : `The review was refused by the Subagents settings at first and started at ${clock(Date.now())}.`, !!result.refused)
    },
    /** The gate reached another outcome for this card, so nothing waits any more. */
    async settle(cardId: string, result: { sessionID?: string; reason?: string }) {
      const row = (await list()).find(r => r.cardId === cardId)
      if (row) await finish(row, result.sessionID ? `The review waited for the hourly limit and started at ${clock(Date.now())}.`
        : result.reason === "duplicate" ? "This delivery's review had already started, so it was not started again."
        : failure(result.reason))
      return !!row
    },
  }
}
