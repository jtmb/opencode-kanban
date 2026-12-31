import { defaultEnv } from "./board"
import { hookEngine, runsAsMain, type Hook, type HookHost, type Action } from "./hooks-engine"
import { boardEvents, dueEvents, type BoardEvent } from "./hooks-events"
import { scheduleDue, advanceAgent } from "./server-store"
import { sendWebhook, validDestination } from "./hooks-webhook"
import type { Board } from "./model"
import { acknowledgeHook, BoardConflict, read, saveHookSettings, write, type QueueEdit } from "./server-store"
import { randomUUID } from "node:crypto"
import { tidyUp } from "./hooks-tidy"
import type { GateID } from "./delivery-pass"
import { starters, retiredStarters, hiddenStarter, dispatchStarter, retainReservations, untouchedOldDefaults, type StarterHost, type Reservation } from "./hooks-starters"
import { collectVerdict } from "./hooks-verdict"
import { waitingReviews } from "./hooks-waiting"
import { GATHER_MS, gatheredReviews, reviewGroup } from "./hooks-gather"
import { agentDispatcher } from "./hooks-agent"

type Storage = Pick<HookHost, "get" | "set">
type Settings = { revision: number; hooks: Hook[]; grants: Action["type"][]; destinations?: string[] }
const key = Symbol.for("opencode-kanban.hook-queues.v1")
const shared = globalThis as typeof globalThis & { [key]?: Map<string, Promise<unknown>> }
/** Board hook settings are "hooks:<project>"; this one belongs to no board. */
const defaultsKey = "hookDefaults"
const queues = shared[key] ??= new Map<string, Promise<unknown>>()

export function permitsHookMove(board: Board | undefined, column: string) {
  const target = board?.columns.find(c => c.id === column)
  return !!target && !target.done && ![target.id, target.name].some(v => /^(review|done)$/i.test(v.trim()))
}

/** One decision of a gate that is always on (src/tools.ts). */
export type GateRun = { hookId: GateID; cardId: string; started: string; status: "passed" | "blocked"; reason?: string }

export function serverHooks(store: Storage, project: string, changed: (version: number) => Promise<void>, agents?: StarterHost,
  send: Parameters<typeof sendWebhook>[4] = (url, init) => fetch(url, init)) {
  const settingsKey = `hooks:${project}`
  // Multiple location instances may share a project. Do not take the board
  // writer lock here: each action separately checks its source revision.
  async function serial<T>(task: () => Promise<T>) {
    const result = (queues.get(project) ?? Promise.resolve()).catch(() => {}).then(task)
    queues.set(project, result)
    try { return await result } finally {
      if (queues.get(project) === result) queues.delete(project)
    }
  }
  /** One choice for every board on this server. On until the owner turns it off (owner, 2026-12-29). */
  const defaults = async () => await store.get(defaultsKey) !== false
  async function settings(): Promise<Settings> {
    let raw = await store.get(settingsKey) as Settings | undefined
    // Nobody chose this board's hooks yet. Revision 0 marks that; the first change or board edit saves them.
    if (raw == null) return await defaults() ? { revision: 0, hooks: starters(), grants: ["starter"] } : { revision: 0, hooks: [], grants: [] }
    if (!Number.isSafeInteger(raw.revision) || !Array.isArray(raw.hooks) || !Array.isArray(raw.grants)) {
      throw Error("Unreadable hook settings")
    }
    // Saved by itself while Docs and Memories were still on by default: the board follows today's defaults.
    if (!raw.destinations && untouchedOldDefaults(raw.revision, raw.hooks)) return { ...raw, hooks: starters(), grants: ["starter"] }
    raw = { ...raw, hooks: raw.hooks.filter(h => !hiddenStarter(h)) }
    // "Add default hooks" used to add the starters without their permission, so none could ever run.
    // Only the owner's permission page writes destinations: without them nobody turned this off.
    if (!raw.destinations && !raw.grants.includes("starter") && raw.hooks.some(h => h.actions.some(a => a.type === "starter"))) {
      return { ...raw, grants: [...raw.grants, "starter"] }
    }
    return raw
  }
  const revisions = new WeakMap<Board, number>()
  function enqueue(id: string): QueueEdit | undefined {
    if (id !== project) return undefined
    return async (existing, before, after) => {
      let config = await settings()
      if (config.revision === 0 && config.hooks.length) {
        // A queued job names a saved revision, so turning the default off later cannot strand it.
        config = { ...config, revision: 1 }
        await store.set(settingsKey, config)
      }
      const queue = [...existing]
      if (!config.hooks.length) return queue
      const events = boardEvents(before, after)
      const completing = new Set(events.filter(e => e.type === "epic.childrenDone").map(e => e.cardId))
      for (const event of events) {
        for (const hook of config.hooks) {
          if (!hook.enabled) continue
          if (hook.trigger.type !== event.type && !(hook.trigger.includeEpicCompletion && event.type === "epic.childrenDone")) continue
          if (hook.trigger.includeEpicCompletion && event.type === "card.done" &&
            completing.has(after.cards.find(c => c.id === event.cardId)?.parentId ?? "")) continue
          if (queue.length >= 2000) throw Error("Hook queue full; drain pending work before editing.")
          queue.push({ id: randomUUID(), revision: config.revision, hookId: hook.id, event, chain: [], cursor: 0 })
        }
      }
      return queue
    }
  }
  const waiting = waitingReviews(store, project, enqueue(project)!, changed)
  const gathered = gatheredReviews(store, project)
  const tidy = agents && tidyUp(store, project, agents, enqueue(project)!, changed)
  const engine = hookEngine({
    get: k => store.get(k), set: (k, v) => store.set(k, v),
    env: defaultEnv("Kanban hooks"),
    dispatch: agents && agentDispatcher(store, project, agents),
    async webhook(url, work) {
      const approved = (await settings()).destinations
      if (!Array.isArray(approved) || !approved.includes(url)) return "not approved"
      // Only the head can dispatch. Keep one durable receipt per board,
      // replacing it only when the queue reaches a different action.
      const key = `hookWebhook:${project}`
      const id = `${work.id}:${work.cursor}`
      const prior = await store.get(key) as { id: string; outcome: string } | undefined
      let outcome = prior?.outcome
      if (prior?.id !== id) {
        await store.set(key, { id, outcome: "unconfirmed" })
        outcome = await sendWebhook(url, approved, work.event, id, send)
        await store.set(key, { id, outcome })
      }
      if (outcome === "sent") await advanceAgent(store, project, work)
      return outcome ?? "unconfirmed"
    },
    async read() {
      const current = await read(store, project)
      if (!current || current.error) throw Error("Board unavailable")
      revisions.set(current.board, current.version)
      return current.board
    },
    async allow(action, _card, id) {
      const config = await settings()
      if (!config.grants.includes(action.type) || !config.hooks.some(h => h.id === id && h.enabled)) return false
      if (action.type === "starter") return !!agents && [...starters(), ...retiredStarters()].some(h =>
        h.id === id && h.actions.some(a => a.type === "starter" && a.agent === action.agent))
      if (action.type === "move") {
        // A hook cannot supply the mover's delivery evidence or a reviewer verdict.
        return permitsHookMove((await read(store, project))?.board, action.column)
      }
      return true
    },
    async commit(before, after, chain, work) {
      const version = revisions.get(before)
      if (version === undefined) throw new BoardConflict()
      if (!work) throw new BoardConflict()
      const saved = await write(store, project, after, version, undefined, undefined, async (queue, old, next) => {
        const head = queue[0]
        if (!head || head.id !== work.id || head.cursor !== work.cursor) throw new BoardConflict()
        const children = await enqueue(project)!([], old, next)
        if (queue.length + children.length > 2000) throw Error("Hook queue full")
        return [{ ...head, cursor: head.cursor + 1 }, ...queue.slice(1),
          ...children.map(child => ({ ...child, chain: [...chain] }))]
      })
      if (saved.version !== version) await changed(saved.version)
    },
    starter: agents && (async (agent, board, event) => {
      if (agent === "Tidy") return tidy!(board, event)
      const main = (await settings()).hooks.flatMap(h =>
        h.enabled ? h.actions.flatMap(a => a.type === "starter" && a.agent !== "Tidy" && runsAsMain(a) ? [a.agent] : []) : [])
      if (agent !== "Reviewer") return dispatchStarter(store, project, agents, agent, board, event, main.includes(agent) ? main : [])
      return review(agents, board, event)
    }),
  }, project)
  /** Cards of one epic or story that enter Review together share one Reviewer. A card on its own starts at once. */
  async function review(host: StarterHost, board: Board, event: BoardEvent) {
    const now = Date.now()
    const from = "from" in event ? event.from : ""
    const group = reviewGroup(board, event.cardId)
    let ids = [event.cardId]
    if (group && board.cards.find(c => c.id === event.cardId)?.columnId === "review") {
      const held = (await waiting.list()).filter(r => reviewGroup(board, r.cardId) === group)
      const rows = await gathered.ready(board, group, now)
      if (!held.some(r => r.cardId === event.cardId && r.until <= now) && !rows.some(r => r.cardId === event.cardId)) {
        const wait = host.gatherMs ?? GATHER_MS
        await gathered.add({ cardId: event.cardId, from, until: now + wait })
        // Sooner than the minute scan, which finds it after a restart.
        setTimeout(() => { serial(() => startGathered(Date.now())).catch(() => console.warn("[kanban] Shared review deferred")) }, wait + 50).unref?.()
        return { reason: "waits for the other cards of its story, for one review together" }
      }
      ids = [...new Set([event.cardId, ...rows.map(r => r.cardId), ...held.map(r => r.cardId)])]
    }
    let result: Awaited<ReturnType<typeof dispatchStarter>> = {}
    for (const [index, id] of ids.entries()) {
      result = await dispatchStarter(store, project, host, "Reviewer", board, { ...event, cardId: id } as BoardEvent, [], ids.slice(index + 1))
      if (result.reason === "hourly limit") {
        let at: string | undefined
        for (const card of ids.slice(index)) at = await waiting.hold(board, card, from, host.hourlyLimit) ?? at
        await gathered.drop(ids)
        return at ? { reason: `hourly limit; starts by itself at about ${at}` } : result
      }
      const covered = result.cards ?? (result.refused ? ids.slice(index) : [id])
      for (const card of covered) {
        const told = await waiting.settle(card, result)
        if (!(told && result.refused)) await waiting.refusal(board, card, result)
      }
      await gathered.drop(covered)
      // This card needs no review (reviewed before, or nothing delivered): the next one may.
      if (result.sessionID || result.failed || result.refused) break
    }
    return result
  }
  /** Starts the shared reviews nobody has joined for a while, through the queue like any other run. */
  async function startGathered(now: number) {
    for (const row of await gathered.list()) {
      const current = await read(store, project)
      if (!current || current.error) return
      const { hooks, grants, revision } = await settings()
      const group = reviewGroup(current.board, row.cardId)
      if (current.board.cards.find(c => c.id === row.cardId)?.columnId !== "review" ||
        !hooks.some(h => h.id === "review-gate" && h.enabled) || !grants.includes("starter")) {
        await gathered.drop([row.cardId])
        continue
      }
      // Its parent is gone: a card on its own needs no wait.
      const due = group ? (await gathered.ready(current.board, group, now)).some(r => r.cardId === row.cardId) : true
      if (!due || !(await gathered.list()).some(r => r.cardId === row.cardId)) continue
      await scheduleDue(store, project, (_, seen) => ({ seen, jobs: [{ id: randomUUID(), revision, hookId: "review-gate", chain: [], cursor: 0,
        event: { type: "card.moved", cardId: row.cardId, from: row.from, to: "review" } }] }))
      await drain()
      // Still here means the run ended before the gate, so trying again each minute would not help.
      await gathered.drop([row.cardId])
    }
  }
  // Lazy recovery: an RPC rejected by the project identity guard must not
  // cause even a history read. Run inside the project queue, never mid-action.
  let recovered = false
  let reviewOffset = 0
  async function recoverOnce() {
    if (recovered) return
    const rows = await engine.history()
    const pending = new Set((await read(store, project))?.hookQueue?.map(item => item.id))
    if (rows.some(r => r.status === "running" && (!r.workId || !pending.has(r.workId)))) {
      await store.set(`hookRuns:${project}`, rows.map(r => r.status === "running" && (!r.workId || !pending.has(r.workId))
        ? { ...r, status: "failed", reason: "Interrupted; inspect the board before retrying." } : r))
    }
    recovered = true
  }
  async function drain() {
    let processed = false
    for (;;) {
      const head = (await read(store, project))?.hookQueue?.[0]
      if (!head) return processed
      await recoverOnce()
      const config = await settings()
      const hook = config.hooks.find(h => h.id === head.hookId)
      if (!hook || config.revision !== head.revision) throw Error("Pending hook revision unavailable")
      await engine.run([hook], head.event, false, structuredClone(head))
      await acknowledgeHook(store, project, head.id)
      processed = true
    }
  }
  /** Starts the reviews the hourly limit stopped, through the queue like any other run: same checks, same history. */
  async function startWaiting(now: number) {
    // First drop what no longer waits, so the reviews behind it can move up.
    for (const row of await waiting.list()) {
      const current = await read(store, project)
      if (!current || current.error) return
      const { hooks, grants } = await settings()
      if (current.board.cards.find(c => c.id === row.cardId)?.columnId !== "review") {
        await waiting.finish(row, "The waiting review did not start: the card was no longer in Review.")
      } else if (!hooks.some(h => h.id === "review-gate" && h.enabled) || !grants.includes("starter")) {
        await waiting.finish(row, "The waiting review did not start: the Review gate hook is off.")
      }
    }
    if (agents) await waiting.moveUp(agents.hourlyLimit, now)
    for (const row of await waiting.list()) {
      if (row.until > now) continue
      const { revision } = await settings()
      let queued = false
      await scheduleDue(store, project, (_, seen) => {
        queued = true
        return { seen, jobs: [{ id: randomUUID(), revision, hookId: "review-gate", chain: [], cursor: 0,
          event: { type: "card.moved", cardId: row.cardId, from: row.from, to: "review" } }] }
      })
      await drain()
      // Still due means the run ended before the gate itself, so trying again each minute would not help.
      const left = queued && (await waiting.list()).find(r => r.commentId === row.commentId && r.until <= now)
      if (left) await waiting.settle(row.cardId, { reason: (await engine.history()).at(-1)?.reason })
    }
  }
  return {
    enqueue,
    tick: (now: number) => serial(async () => {
      // Persistent sync can queue while this project's own location is closed.
      const current = await read(store, project)
      if (current?.hookQueue?.length) await drain()
      else if (current && !current.error && agents) {
        const key = `hookReservations:${project}`
        const rows = (await store.get(key) ?? []) as Reservation[]
        const kept = retainReservations(rows, current.board, now)
        if (kept.length !== rows.length) await store.set(key, kept)
      }
      if (agents) await startWaiting(now)
      if (agents) await startGathered(now)
      // The host may have finished while this location was unloaded. Never resend.
      const context = agents?.reviewContext
      if (context) {
        const rows = (await store.get(`hookReservations:${project}`) ?? []) as Reservation[]
        const pending = rows.filter(r => r.agent === "Reviewer" && r.review && !r.review.outcome)
        const count = Math.min(4, pending.length)
        for (let i = 0; i < count; i++) {
          const id = pending[(reviewOffset + i) % pending.length]!.review!.sessionID
          await collectVerdict(store, project, id, () => context(id), enqueue(project)!, changed)
            .catch(() => { console.warn("[kanban] Reviewer recovery deferred") })
        }
        reviewOffset = pending.length ? (reviewOffset + count) % pending.length : 0
      }
      const config = await settings()
      const rules = config.hooks.filter(h => h.enabled && h.trigger.type === "card.due")
      if (!rules.length) return
      const pending = await scheduleDue(store, project, (board, previous) => {
        const { events, seen } = dueEvents(board, now, previous)
        // Keep a card's matching rules together; overflow waits for the next tick.
        const batch = events.slice(0, Math.floor(2000 / rules.length))
        return {
          seen: seen.slice(0, seen.length - events.length + batch.length),
          jobs: batch.flatMap(event => rules.map(h => ({
            id: randomUUID(), revision: config.revision, hookId: h.id, event, chain: [], cursor: 0,
          }))),
        }
      })
      if (pending) await drain()
    }),
    reviewerIdle(sessionID: string, context: Parameters<typeof collectVerdict>[3]) {
      return serial(async () => {
        await collectVerdict(store, project, sessionID, context, enqueue(project)!, changed)
        // Cards that arrived during this review can have theirs now.
        if (agents) await startGathered(Date.now())
      })
    },
    history: () => serial(async () => { await recoverOnce(); await drain(); return engine.history() }),
    /** Whether a review starts when a card enters Review here. Only then can the board ask for its verdict. */
    async reviews() {
      const { hooks, grants } = await settings()
      return !!agents && grants.includes("starter") && hooks.some(h => h.id === "review-gate" && h.enabled)
    },
    /** What the board's own gates decided, beside the hooks' runs. */
    gate: (row: GateRun) => serial(async () => {
      await store.set(`hookRuns:${project}`, [...await engine.history(), { ...row, event: "card.moved", durationMs: 0 }].slice(-200))
    }),
    // Management reads must never drain the queue or start a session.
    runs: engine.history,
    preview: (hook: Hook, event: Parameters<typeof engine.run>[1]) => engine.run([hook], event, true),
    settings,
    defaults,
    setDefaults: (enabled: boolean) => serial(() => store.set(defaultsKey, enabled)),
    permissions(expected: number, grants: Settings["grants"], destinations: string[], owner: () => Promise<boolean>) {
      return serial(async () => {
        if (!await owner()) throw Error("Only the project owner can change hook permissions.")
        const config = await settings()
        if (config.revision !== expected) throw new BoardConflict()
        const allowed = ["starter", "move", "set-field", "create-subtask", "comment", "notify", "run-agent", "webhook"]
        if (!Array.isArray(grants) || grants.length > allowed.length || !grants.every(g => allowed.includes(g)) ||
          !Array.isArray(destinations) || destinations.length > 16 ||
          !destinations.every(url => typeof url === "string" && validDestination(url))) throw Error("Invalid grants or HTTPS destination.")
        await saveHookSettings(store, project, () => store.set(settingsKey, {
          ...config, revision: expected + 1, grants: [...new Set(grants)], destinations: [...new Set(destinations)],
        }))
      })
    },
    // Trusted server entry only. Never pass grants from an agent tool.
    configure(hooks: Hook[], expected: number, grants: Settings["grants"]) {
      return serial(async () => {
        const current = await settings()
        if (current.revision !== expected) throw new BoardConflict()
        await saveHookSettings(store, project, () => store.set(settingsKey, { ...current, revision: expected + 1, hooks, grants }))
      })
    },
    committed(id: string) {
      if (id !== project) return Promise.resolve(false)
      return serial(drain)
    },
  }
}
