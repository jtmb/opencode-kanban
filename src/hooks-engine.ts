import { addComment, BoardError, createCard, moveCard, updateCard, type Env } from "./board"
import { boardEvents, type BoardEvent } from "./hooks-events"
import type { Board, Card, Priority } from "./model"
import type { HookWork } from "./server-store"

type Condition =
  | { field: "type" | "column" | "priority" | "assignee" | "label" | "parent-type"; value: string }
  | { field: "has-parent"; value: boolean }
/** Who does a hook's agent work. Absent: the main agent for the default Docs and Memories hooks (owner, 2026-12-30), a subagent for an added one. */
export type Runner = "main" | "subagent"
export type Action =
  | { type: "webhook"; url: string }
  | { type: "run-agent"; agent: string; prompt: string; target: "new" | "linked"; runner?: Runner }
  | { type: "starter"; agent: import("./hooks-policy").StarterAgent; runner?: Runner }
  | { type: "move"; column: string }
  | { type: "set-field"; field: "assignee" | "title" | "description"; value: string }
  | { type: "set-field"; field: "priority"; value: Priority }
  | { type: "comment"; body: string }
  | { type: "create-subtask"; title: string }
  | { type: "notify"; text: string }
export interface Hook {
  id: string
  authorSession?: string
  name?: string
  enabled: boolean
  trigger: { type: BoardEvent["type"]; from?: string; to?: string; includeEpicCompletion?: boolean }
  conditions: Condition[]
  actions: Action[]
}
/** A Reviewer checks somebody else's work, so it is never the main agent. Docs and memory maintenance only opens a card: no choice either. */
export const canRunAsMain = (a: Action): a is Extract<Action, { type: "run-agent" | "starter" }> =>
  (a.type === "run-agent" || (a.type === "starter" && a.agent !== "Tidy")) && !/^reviewer$/i.test(a.agent.trim())
export const runsAsMain = (a: Action) => canRunAsMain(a) && (a.runner ?? (a.type === "starter" ? "main" : "subagent")) === "main"

/** The hook with all its agent work done by the main agent, or by subagents. */
export function withRunner(hook: Hook, runner: unknown): Hook {
  if (runner !== "main" && runner !== "subagent") throw new BoardError("Expected main or subagent.")
  if (!hook.actions.some(canRunAsMain)) throw new BoardError("This hook has no agent work the main agent can do. A Reviewer is always a subagent.")
  if (runner === "subagent" && hook.actions.some(a => canRunAsMain(a) && !a.agent.trim())) throw new BoardError("Edit this hook and choose its agent first.")
  return { ...hook, actions: hook.actions.map(a => canRunAsMain(a) ? { ...a, runner } : a) }
}
export interface HookHost {
  env: Env
  read(): Promise<Board>
  /** Compare against the original revision and enforce normal board gates before writing. */
  commit(before: Board, after: Board, chain: readonly string[], work?: HookWork): Promise<void>
  allow(action: Action, card: Card, hookId: string): Promise<boolean>
  webhook?(url: string, work: HookWork): Promise<string>
  dispatch?(action: Extract<Action, { type: "run-agent" }>, card: Card, hook: Hook, work: HookWork): Promise<{ sessionID?: string; reason?: string }>
  starter?(agent: import("./hooks-policy").StarterAgent, board: Board, event: BoardEvent): Promise<{ reason?: string; sessionID?: string; failed?: boolean }>
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}
interface Run {
  tokens?: number
  sessionID?: string
  workId?: string
  hookId: string
  cardId: string
  event: BoardEvent["type"]
  started: string
  durationMs: number
  status: "preview" | "success" | "failed" | "skipped" | "running"
  reason?: string
}

/**
 * A card's label values (card my3vjuvm-f-l5yn1t). Labels are ordinary custom fields named "Labels" or "Label", which the
 * board editor saves under the field's generated ID: multi-select or checkboxes give a list, single-select or radio a
 * string. The legacy `customFields.labels` key (a list, or a single string) still counts. Other multi-select fields are
 * not labels, even when one of their values has the same text.
 */
export function labelValues(card: Card, board: Board): string[] {
  const out: string[] = []
  const add = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const item of value) if (typeof item === "string") out.push(item)
    } else if (typeof value === "string") out.push(value)
  }
  for (const def of board.customFieldDefs) {
    if (def.formula) continue
    const name = def.name.trim().toLowerCase()
    if (name === "labels" || name === "label") add(card.customFields[def.id])
  }
  add(card.customFields.labels)
  return out
}

function matches(filter: Condition, card: Card, board: Board) {
  switch (filter.field) {
    case "type": return card.issueType === filter.value
    case "column": return card.columnId === filter.value
    case "priority": return card.priority === filter.value
    case "assignee": return card.assignee === filter.value
    case "has-parent": return (card.parentId !== null) === filter.value
    case "parent-type": return board.cards.find(c => c.id === card.parentId)?.issueType === filter.value
    case "label": return labelValues(card, board).includes(filter.value)
    default: return false
  }
}

function mutate(board: Board, id: string, action: Exclude<Action, { type: "starter" | "run-agent" | "webhook" }>, env: Env): Board {
  switch (action.type) {
    case "notify": {
      const recipient = board.cards.find(c => c.id === id)?.assignee.trim() || "Board"
      return { ...board, notifications: [...board.notifications, {
        id: env.id(), cardId: id, kind: "hook", text: action.text, recipient, at: env.now(), readAt: null,
      }] }
    }
    case "move": return moveCard(board, id, action.column, undefined, env)
    case "comment": return addComment(board, id, action.body, env).board
    case "create-subtask": return createCard(board, { title: action.title, parentId: id, issueType: "subtask" }, env).board
    case "set-field": {
      switch (action.field) {
        case "priority": return updateCard(board, id, { priority: action.value }, env)
        case "assignee": case "title": case "description":
          return updateCard(board, id, { [action.field]: action.value }, env)
      }
    }
  }
  throw new Error("Unsupported action")
}

/**
 * The card as a preview of this event must judge it. A committed card.moved hook runs after the move and sees the card
 * in its destination column; previewing against the card still in the source column predicted the opposite match
 * (card my3vjx2f-h-qlolx2). Nothing is changed on the board.
 */
function previewCard(board: Board, card: Card, event: BoardEvent): Card {
  if (event.type === "card.moved" && event.to && board.columns.some(column => column.id === event.to)) {
    return { ...card, columnId: event.to }
  }
  return card
}

/** Keep one engine per board. Never hold a board writer lock while dispatching. */
export function hookEngine(host: HookHost, project: string) {
  const key = `hookRuns:${project}`
  let tail = Promise.resolve()
  async function history(): Promise<Run[]> {
    const rows = await host.get(key)
    if (rows == null) return []
    if (!Array.isArray(rows)) throw new Error("Unreadable hook history")
    return rows.slice(-200)
  }
  async function execute(hooks: Hook[], initial: BoardEvent, preview: boolean, work?: HookWork) {
    const runs: Run[] = []
    const saved = preview ? [] : await history()
    const queue: { event: BoardEvent; chain: string[] }[] = [{ event: initial, chain: work?.chain ?? [] }]
    for (const { event, chain } of queue) {
      for (const hook of hooks) {
        const { trigger } = hook
        if (trigger.type !== event.type && !(trigger.includeEpicCompletion && event.type === "epic.childrenDone")) continue
        if (event.type === "card.moved" && ((trigger.from != null && trigger.from !== event.from) ||
          (trigger.to != null && trigger.to !== event.to))) continue
        const prior = work && saved.find(r => r.workId === work.id)
        if (prior && prior.status !== "running") continue
        const board = await host.read()
        const card = board.cards.find(c => c.id === event.cardId)
        const seen = preview && card ? previewCard(board, card, event) : card
        const reason = !hook.enabled ? "disabled" : chain.includes(hook.id) ? "cycle" :
          chain.length >= 3 ? "depth" : !card ? "missing card" :
          !prior && !hook.conditions.every(c => matches(c, seen!, board)) ? "condition" : undefined
        const run: Run = prior ?? { ...(work && { workId: work.id }), hookId: hook.id, event: event.type, cardId: event.cardId,
          started: host.env.now(), durationMs: 0, status: reason ? "skipped" : preview ? "preview" : "running", reason }
        runs.push(run)
        if (preview) continue
        if (prior && reason) { run.status = "skipped"; run.reason = reason }
        if (!prior) saved.push(run)
        if (saved.length > 200) saved.shift()
        // A storage outage must stop execution before the first side effect.
        await host.set(key, structuredClone(saved))
        if (reason) continue
        const path = [...chain, hook.id]
        const env = { ...host.env, actor: `hook:${hook.id}` }
        try {
          for (const action of hook.actions.slice(work?.cursor ?? 0)) {
            const current = await host.read()
            const target = current.cards.find(c => c.id === event.cardId)
            if (target && event.type === "card.due" && target.dueDate !== event.dueDate) {
              run.reason = "due date changed"
              break
            }
            if (!target || !await host.allow(action, target, hook.id)) {
              run.reason = target ? "permission denied" : "missing card"
              break
            }
            if (action.type === "webhook") {
              if (!work || !host.webhook) throw new BoardError("Webhook unavailable")
              const outcome = await host.webhook(action.url, work)
              if (outcome !== "sent") {
                run.reason = `Webhook ${outcome}`
                break
              }
              work.cursor++
            } else if (action.type === "run-agent") {
              if (!work || !host.dispatch) throw new BoardError("Agent unavailable")
              const result = await host.dispatch(action, target, hook, work)
              if (!result.sessionID) {
                run.reason = result.reason ?? "Agent dispatch failed"
                break
              }
              run.sessionID = result.sessionID
              work.cursor++
            } else if (action.type === "starter") {
              if (!host.starter) throw new BoardError("Agent unavailable")
              const result = await host.starter(action.agent, current, event)
              if (result.reason) {
                run.reason = result.reason
                run.status = result.failed || result.reason === "permission denied" ? "failed" : "skipped"
                break
              }
              run.sessionID = result.sessionID
            } else {
              const next = mutate(current, target.id, action, env)
              await host.commit(current, next, path, work)
              if (work) work.cursor++
              else for (const child of boardEvents(current, next)) queue.push({ event: child, chain: path })
            }
          }
          if (run.status === "running") run.status = run.reason ? "failed" : "success"
        } catch (error) {
          // Storage can fail before or after a commit. Only the durable cursor
          // knows which action is next. Do not acknowledge an ambiguous run.
          if (work && !(error instanceof BoardError)) throw error
          run.status = "failed"
          run.reason = "Action failed; check permissions and the current board revision."
        }
        run.durationMs = Math.max(0, Date.parse(host.env.now()) - Date.parse(run.started))
        await host.set(key, structuredClone(saved))
      }
    }
    return runs
  }
  return {
    history,
    run(hooks: Hook[], event: BoardEvent, preview = false, pending?: HookWork) {
      const work = tail.then(() => execute(hooks, event, preview, pending))
      tail = work.then(() => {}, () => {})
      return work
    },
  }
}
