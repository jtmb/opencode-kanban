import { randomUUID } from "node:crypto"
import { Schema as S } from "effect"
import { BoardError } from "./board"
import { ISSUE_TYPES, PRIORITIES, type Board } from "./model"
import { chatLine, projectTool } from "./tools"
import type { ServerBoard } from "./server-board"
import { BoardConflict } from "./server-store"
import { permitsHookMove, type serverHooks } from "./hooks-server"
import { runsAsMain, withRunner, type Hook } from "./hooks-engine"
import type { BoardEvent } from "./hooks-events"
import { starters } from "./hooks-starters"
import { validDestination } from "./hooks-webhook"

export async function panelHooks(request: string, hooks: ReturnType<typeof serverHooks>, board: ServerBoard,
  project: string, authorize: (action: string) => Promise<void>, authorSession: string, deliveryCheck = false) {
  if (request.length > 20000) throw new BoardError("Hook request is too large.")
  const op = JSON.parse(request)
  await authorize("list")
  await authorize("get")
  await authorize("runs")
  const config = await hooks.settings()
  const list = [...config.hooks]
  if (op.kind === "defaults") {
    if (typeof op.enabled !== "boolean") throw new BoardError("Expected a boolean.")
    await authorize("enable")
    await hooks.setDefaults(op.enabled)
  } else if (op.kind !== "read") {
    if (op.revision !== config.revision) throw new BoardConflict()
    const index = list.findIndex(h => h.id === op.hookID)
    if (op.kind === "test") {
      await authorize("test")
      const hook = list[index]
      if (!hook || typeof op.cardID !== "string" || [op.from, op.to].some(v => v !== undefined && typeof v !== "string"))
        throw new BoardError("Choose a saved hook and a card.")
      const preview = await previewHook(hooks, config, hook, await board.get(project), op)
      return { result: JSON.stringify({ preview }) }
    }
    if (op.kind === "restore") {
      await authorize("create")
      for (const h of starters()) if (!list.some(item => item.id === h.id)) list.push(h)
    } else if (op.kind === "save" && op.hookID === undefined) {
      await authorize("create")
      list.push(validateHook(op.hook, randomUUID(), await board.get(project), authorSession))
    } else {
      const current = list[index]
      if (!current) throw new BoardError("Hook not found.")
      if (op.kind === "enable" && typeof op.enabled === "boolean") {
        await authorize("enable")
        list[index] = { ...current, enabled: op.enabled }
      } else if (op.kind === "runner") {
        await authorize("update")
        list[index] = withRunner(current, op.value)
      } else if (op.kind === "delete") {
        await authorize("delete")
        list.splice(index, 1)
      } else if (op.kind === "save" && !current.actions.some(a => a.type === "starter")) {
        await authorize("update")
        list[index] = validateHook(op.hook, current.id, await board.get(project), authorSession)
      } else throw new BoardError("Unsupported hook change.")
    }
    if (list.length > 100) throw new BoardError("This board supports up to 100 hooks.")
    // The starters cannot run without their permission; asking for them gives it.
    await hooks.configure(list, config.revision, op.kind === "restore" ? [...new Set([...config.grants, "starter" as const])] : config.grants)
  }
  const saved = await hooks.settings()
  return { result: JSON.stringify({ revision: saved.revision, hooks: saved.hooks, grants: saved.grants, defaults: await hooks.defaults(),
    gates: { "delivery-check": deliveryCheck, "reviewer-approval": await hooks.reviews() },
    runners: true, runs: (await hooks.runs()).slice(-30).reverse() }) }
}

const str = S.String
const opt = S.optionalKey
const fields = { hookID: str }
const version = { revision: S.Int }
const definition = S.Struct({
  name: str, enabled: S.Boolean,
  trigger: S.Struct({
    type: S.Literals(["card.created", "card.moved", "card.done", "card.reopened", "card.assigned",
      "card.commented", "subtask.added", "epic.childrenDone", "card.due"]),
    from: opt(str), to: opt(str),
  }),
  conditions: S.Array(S.Union([
    S.Struct({ field: S.Literals(["type", "parent-type"]), value: S.Literals(ISSUE_TYPES) }),
    S.Struct({ field: S.Literal("priority"), value: S.Literals(PRIORITIES) }),
    S.Struct({ field: S.Literals(["label", "assignee", "column"]), value: str }),
    S.Struct({ field: S.Literal("has-parent"), value: S.Boolean }),
  ])),
  actions: S.Array(S.Union([
    S.Struct({ type: S.Literal("webhook"), url: str }),
    S.Struct({ type: S.Literal("run-agent"), agent: str, prompt: str, target: S.Literals(["new", "linked"]),
      runner: opt(S.Literals(["main", "subagent"])) }),
    S.Struct({ type: S.Literal("move"), column: str }),
    S.Struct({ type: S.Literal("comment"), body: str }),
    S.Struct({ type: S.Literal("create-subtask"), title: str }),
    S.Struct({ type: S.Literal("notify"), text: str }),
    S.Struct({ type: S.Literal("set-field"), field: S.Literal("priority"), value: S.Literals(PRIORITIES) }),
    S.Struct({ type: S.Literal("set-field"), field: S.Literals(["title", "description", "assignee"]), value: str }),
  ])),
})

export function validateHook(input: unknown, id: string, board: Board, authorSession?: string): Hook {
  const invalid = () => { throw new BoardError("Invalid hook. Check its name, trigger, conditions, actions and board columns.") }
  let rule: typeof definition.Type
  try {
    rule = S.decodeUnknownSync(definition)(input, { onExcessProperty: "error" })
  } catch { return invalid() }
  const { name, actions, trigger, conditions } = rule
  if (!name.trim() || name.length > 100 || actions.length < 1 || actions.length > 10 ||
    conditions.length > 16 || JSON.stringify(rule).length > 16000) return invalid()
  const column = (value: string) => board.columns.some(c => c.id === value)
  for (const value of [trigger.from, trigger.to]) {
    if (value !== undefined && (trigger.type !== "card.moved" || !column(value))) return invalid()
  }
  for (const c of conditions) {
    if (c.field === "column" && !column(c.value)) return invalid()
    if (c.field === "label" && !c.value.trim()) return invalid()
  }
  for (const a of actions) {
    if (a.type === "webhook" && !validDestination(a.url)) return invalid()
    if (a.type === "run-agent" && a.runner === "main" && /^reviewer$/i.test(a.agent.trim())) throw new BoardError("A Reviewer always runs as a subagent.")
    if (a.type === "run-agent" && (!authorSession || (!a.agent.trim() && !runsAsMain(a)) || a.agent !== a.agent.trim() ||
      a.agent.length > 100 || !a.prompt.trim() || a.prompt.length > 4000)) return invalid()
    if ((a.type === "move" && !column(a.column)) || (a.type === "comment" && !a.body.trim()) ||
      (a.type === "notify" && !a.text.trim()) || (a.type === "create-subtask" && !a.title.trim()) ||
      (a.type === "set-field" && a.field === "title" && !a.value.trim())) return invalid()
  }
  return { ...rule, id, name: name.trim(), actions: [...actions], conditions: [...conditions],
    ...(actions.some(a => a.type === "run-agent") && { authorSession }) }
}

async function previewHook(hooks: ReturnType<typeof serverHooks>, config: Awaited<ReturnType<typeof hooks.settings>>,
  hook: Hook, board: Board, input: { cardID: string; from?: string; to?: string }) {
  const [result] = await hooks.preview(hook, sample(hook, input.cardID, input.from, input.to))
  const missingGrants = [...new Set(hook.actions.filter(a => !config.grants.includes(a.type) ||
    (a.type === "webhook" && !config.destinations?.includes(a.url))).map(a => a.type))]
  const protectedMove = hook.actions.some(a => a.type === "move" && !permitsHookMove(board, a.column))
  const blockedActions = [...new Set<string>([...missingGrants, ...(protectedMove ? ["move"] : [])])]
  // Permission assertions can open prompts. A preview must never request a grant.
  const runtimeChecks = hook.actions.some(a => a.type === "run-agent" || a.type === "starter") ? ["kanban.run-agent"] : []
  return { status: result?.status ?? "skipped", reason: result ? result.reason : "transition",
    missingGrants, blockedActions, runtimeChecks,
    execution: result?.status !== "preview" ? "skipped" : blockedActions.length ? "blocked" : runtimeChecks.length ? "unchecked" : "preview" }
}

function sample(hook: Hook, cardId: string, from?: string, to?: string): BoardEvent {
  const { type } = hook.trigger
  switch (type) {
    case "card.moved": return { type, cardId, from: from ?? hook.trigger.from ?? "", to: to ?? hook.trigger.to ?? "" }
    case "card.commented": return { type, cardId, commentId: "preview" }
    case "card.due": return { type, cardId, dueDate: "preview" }
    case "subtask.added": return { type, cardId, parentId: "preview" }
    default: return { type, cardId }
  }
}

export function hookTools(host: Parameters<typeof projectTool>[0], project: string, board: ServerBoard,
  hooks: ReturnType<typeof serverHooks>) {
  const tool = projectTool(host)
  async function settings(id: string) {
    if (id !== project) throw new BoardError("Open this board in its owning project.")
    return hooks.settings()
  }
  function find(list: Hook[], id: string) {
    const hook = list.find(h => h.id === id)
    if (!hook) throw new BoardError("Hook not found.")
    return hook
  }
  async function change(projectID: string, revision: number, kind: "create" | "update" | "enable" | "delete",
    id: string, input?: unknown, authorSession?: string) {
    const config = await settings(projectID)
    if (config.revision !== revision) throw new BoardConflict()
    const list = [...config.hooks]
    const prior = kind === "create" ? undefined : find(list, id)
    if (kind === "delete") list.splice(list.indexOf(prior!), 1)
    else if (kind === "enable") {
      const { enabled, runner } = input as { enabled: boolean; runner?: string }
      const rule = { ...prior!, enabled }
      list[list.indexOf(prior!)] = runner === undefined ? rule : withRunner(rule, runner)
    } else {
      if (prior?.actions.some(a => a.type === "starter")) throw new BoardError("Disable or remove a starter instead.")
      const rule = validateHook(input, id, await board.get(project), authorSession)
      if (prior) list[list.indexOf(prior)] = rule
      else list.push(rule)
    }
    if (list.length > 100) throw new BoardError("This board already has 100 hooks.")
    await hooks.configure(list, revision, config.grants)
    return { hookID: id, revision: revision + 1 }
  }
  return [
    tool("hooks_list", {}, "List board hooks and their shared configuration revision.", async (_, i) => {
      const config = await settings(i.projectID)
      return { revision: config.revision, hooks: config.hooks.map(h => ({ id: h.id, name: h.name ?? h.id, enabled: h.enabled, trigger: h.trigger })) }
    }),
    tool("hooks_get", { ...chatLine, ...fields }, "Read one board hook by ID.", async ({ hookID }, i) => {
      const config = await settings(i.projectID)
      return { revision: config.revision, hook: find(config.hooks, hookID) }
    }),
    tool("hooks_create", { ...chatLine, ...version, hook: definition }, "Create a board hook at the listed revision. Does not grant action permissions.",
      (p, i) => change(i.projectID, p.revision, "create", randomUUID(), p.hook, i.sessionID)),
    tool("hooks_update", { ...chatLine, ...fields, ...version, hook: definition }, "Replace a custom hook at the listed revision.",
      (p, i) => change(i.projectID, p.revision, "update", p.hookID, p.hook, i.sessionID)),
    tool("hooks_enable", { ...chatLine, ...fields, ...version, enabled: S.Boolean, runner: opt(S.Literals(["main", "subagent"])) },
      "Enable or disable a hook, default or custom. runner chooses who does its agent work: the main agent in the card's chat, or a subagent. A Reviewer is always a subagent.",
      (p, i) => change(i.projectID, p.revision, "enable", p.hookID, { enabled: p.enabled, runner: p.runner })),
    tool("hooks_delete", { ...chatLine, ...fields, ...version }, "Remove a hook, including a starter, until explicitly restored.",
      (p, i) => change(i.projectID, p.revision, "delete", p.hookID)),
    tool("hooks_test", { ...chatLine, ...fields, cardID: str, from: opt(str), to: opt(str) }, "Preview a hook against a card without performing actions.",
      async (p, i) => {
        const config = await settings(i.projectID)
        const hook = find(config.hooks, p.hookID)
        return previewHook(hooks, config, hook, await board.get(i.projectID), p)
      }),
    tool("hooks_runs", { ...chatLine, hookID: opt(str), limit: opt(S.Int) }, "Read up to 200 recorded runs, newest first, without dispatching.",
      async ({ hookID, limit = 30 }, i) => {
        await settings(i.projectID)
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new BoardError("Limit must be 1 to 200.")
        return { runs: (await hooks.runs()).filter(r => hookID === undefined || r.hookId === hookID).slice(-limit).reverse() }
      }),
  ] as const
}
