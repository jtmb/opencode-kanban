// Start an OpenCode session from a card (replaces Ingenium "Dispatch as Job").
import { batch, createEffect, createMemo, createSignal, onCleanup, Show, untrack } from "solid-js"
import { sessionPrompt } from "../board"
import { cardGoal, GOAL_LIMIT } from "../goal-text"
import type { Card } from "../model"
import { locationKey, type ProjectLocation } from "../store"
import { useSwarm } from "../swarm-contract"
import type { Controller } from "./controller"
import { errorText } from "./controller"
import { fieldStyle, font, muted, faint } from "./theme"

export interface StartResult {
  sessionID?: string
  draft?: boolean
  /** The chat opened, but the host refused its goal. */
  goalError?: string
}

export interface SessionChoice {
  agent?: string
  model?: { providerID: string; id: string }
  /** Sent through the host's `/goal` instead of as a plain prompt. */
  goal?: string
}
interface Option<T> {
  value: string
  label: string
  pick?: T
}
const DEFAULT = "default"
const dataOf = (result: any): any[] => {
  const list = Array.isArray(result) ? result : result?.data
  if (!Array.isArray(list)) throw new Error("The server returned no list.")
  return list
}

type ModelPick = NonNullable<SessionChoice["model"]>
// Desktop Select puts values into a quoted CSS selector, so IDs are encoded.
const agentOptions = (list: any[]): Option<string>[] => list
  .filter((a) => a?.id && !a.hidden && a.mode !== "subagent")
  .map((a) => ({ value: encodeURIComponent(`agent:${a.id}`), label: String(a.name ?? a.id), pick: String(a.id) }))
// The chat's model picker lists these providers first, in this order, then the others by name.
// Copied from Desktop 2.4.3 (app/src/providers/catalog/order.ts); plugins cannot import it.
const PROVIDER_ORDER = [
  "opencode-go", "opencode", "openai", "anthropic", "claude-agent", "github-copilot", "google", "openrouter", "vercel",
]
const providerRank = (id: string) => {
  const index = PROVIDER_ORDER.indexOf(id)
  return index < 0 ? PROVIDER_ORDER.length : index
}
interface ModelOption extends Option<ModelPick> {
  group: string
  description: string
}
/** Models in the order of the chat's picker: provider groups, then model name. */
export function modelOptions(list: any[], providers: any[]): ModelOption[] {
  const names = new Map(providers.filter((p) => p?.id).map((p) => [String(p.id), String(p.name ?? p.id)]))
  const group = (id: string) => names.get(id) ?? id
  return list
    .filter((m) => m?.id && m.providerID && m.enabled !== false)
    .map((m) => {
      const pick = { providerID: String(m.providerID), id: String(m.id) }
      return {
        value: encodeURIComponent(`model:${pick.providerID}/${pick.id}`),
        label: String(m.name ?? m.id).replace("(latest)", "").trim(),
        group: group(pick.providerID),
        // Search matches this line, so a provider name or a model ID finds the model, as in the chat.
        description: `${group(pick.providerID)} · ${pick.id}`,
        pick,
      }
    })
    .sort((a, b) => providerRank(a.pick.providerID) - providerRank(b.pick.providerID) ||
      a.group.localeCompare(b.group) || a.pick.providerID.localeCompare(b.pick.providerID) || a.label.localeCompare(b.label))
}

/** Creates a session in the board's project directory, sends the prompt, links it to the card and opens it. */
export async function startSession(c: Controller, card: Card, prompt: string, target?: ProjectLocation, choice: SessionChoice = {}): Promise<StartResult> {
  const source = c.location()
  const owningSession = c.sessionID()
  const location = target ?? source
  if (!location || !source || !owningSession || !c.ready() || c.error()) throw new Error("This board is not ready.")
  const server = c.ctx.servers.get(location.server)
  if (!server || server.connected === false || server.compatible === false) throw new Error("That OpenCode server is not connected or compatible.")
  const create = server.client?.session?.create
  if (typeof create !== "function") {
    if (choice.goal) throw new Error("This server cannot start a chat with a goal. Turn off Start with goal.")
    // No way to create and link a session: open a draft for the user to send. It cannot be linked.
    c.ctx.layout.draft({ server: location.server, directory: location.directory, prompt })
    return { draft: true }
  }
  const session = await server.client.session.create({
    title: card.title,
    location: { directory: location.directory },
    ...(choice.agent && { agent: choice.agent }),
    ...(choice.model && { model: choice.model }),
  })
  const sessionID = (session?.id ?? session?.data?.id) as string | undefined
  if (!sessionID) throw new Error("The server did not return a session.")
  let goalError: unknown
  if (choice.goal) {
    // The chat exists by now: link and open it even when its goal fails, then report the failure.
    try {
      await server.client.session.command({ sessionID, name: "goal", text: choice.goal })
    } catch (error) {
      goalError = error ?? new Error("unknown error")
    }
  } else await server.client.session.prompt({ sessionID, text: prompt })
  const now = new Date().toISOString()
  const link = { sessionID, server: location.server, title: card.title, createdAt: now }
  // Never write a link to another board if the user switched projects during dispatch.
  const linked = c.sessionID() === owningSession && locationKey(c.location() ?? location) === locationKey(source) &&
    await c.commit({ kind: "linkSession", id: card.id, link }, { quiet: true })
  c.ctx.tabs.open({ server: location.server, id: sessionID }, { focus: true })
  const refused = goalError === undefined ? undefined : goalError instanceof Error ? goalError.message : errorText(goalError)
  if (!linked) {
    throw new Error(`The chat opened, but the original card could no longer be linked.${refused === undefined ? "" : ` Its goal was not set either: ${refused}`}`)
  }
  return { sessionID, ...(refused !== undefined && { goalError: refused }) }
}

export function openLinkedChat(c: Controller, server: string, id: string) {
  c.ctx.tabs.open({ server, id }, { focus: true })
}

/** Confirm dialog with an editable prompt, so nothing is sent without review. */
export function openStartSessionDialog(c: Controller, card: Card) {
  const source = c.location()
  c.ctx.dialogs.open((dialog: { close(): void }) => {
    const swarm = useSwarm(c.ctx)
    const [node, setNode] = createSignal(source?.server ?? "sidecar")
    const [directory, setDirectory] = createSignal(source?.directory ?? "")
    const [prompt, setPrompt] = createSignal(sessionPrompt(card))
    const [busy, setBusy] = createSignal(false)
    const [error, setError] = createSignal<string>()
    const [agents, setAgents] = createSignal<Option<string>[]>([])
    const [models, setModels] = createSignal<ModelOption[]>([])
    const [agent, setAgent] = createSignal(DEFAULT)
    const [model, setModel] = createSignal(DEFAULT)
    const [goalOn, setGoalOn] = createSignal(false)
    const [goalReady, setGoalReady] = createSignal(false)
    // Another node may not hold this board, so a goal there could not move the card.
    const goalHere = () => node() === source?.server
    const withGoal = () => goalOn() && goalReady() && goalHere()
    const [pending, setPending] = createSignal(0)
    const [failed, setFailed] = createSignal(false)
    createEffect(() => {
      const active = swarm()
      const id = node()
      if (!source) return
      setDirectory(id === source.server ? source.directory : "")
      if (active && id !== source.server) {
        void active.match(id, source).then(({ best }) => {
          if (node() === id && swarm() === active && !directory() && best?.node === id) setDirectory(best.worktree)
        }).catch(() => { /* the user can still pick a project */ })
      }
    })
    // A draft cannot carry an agent or model, so it offers neither.
    const canChoose = createMemo(() => typeof c.ctx.servers.get(node())?.client?.session?.create === "function")
    // The picks belong to one project. A reload for the same project keeps picks that still exist.
    let loadedFor: string | undefined
    createEffect(() => {
      const server = node()
      const location = { directory: directory() }
      const available = canChoose()
      let live = true
      onCleanup(() => { live = false })
      batch(() => {
        const key = locationKey({ server, directory: location.directory })
        if (key !== loadedFor) {
          loadedFor = key
          setAgents([])
          setModels([])
          setAgent(DEFAULT)
          setModel(DEFAULT)
          setGoalOn(false)
        }
        setGoalReady(false)
        setFailed(false)
        setPending(0)
      })
      if (!location.directory || !available) return
      const client = untrack(() => c.ctx.servers.get(server)?.client)
      const load = (call: () => unknown, apply: (list: any[]) => void) => {
        setPending((n) => n + 1)
        // Switching nodes can run this before the directory follows, so ask only if the target still stands.
        void Promise.resolve().then(async () => {
          if (!live) return
          const list = dataOf(await call())
          if (live) apply(list)
        }).catch(() => { if (live) setFailed(true) }).finally(() => { if (live) setPending((n) => n - 1) })
      }
      // Without the host's goal command the option is simply not offered.
      void Promise.resolve().then(async () => {
        if (!live || typeof client?.session?.command !== "function") return
        const commands = dataOf(await client.command.list({ location }))
        if (live) setGoalReady(commands.some((command) => command?.name === "goal"))
      }).catch(() => { /* not offered */ })
      load(() => client.agent.list({ location }), (list) => {
        const next = agentOptions(list)
        batch(() => {
          setAgents(next)
          if (!next.some((option) => option.value === agent())) setAgent(DEFAULT)
        })
      })
      load(async () => {
        // Provider names only label the groups; without them the IDs do.
        const names = Promise.resolve().then(() => client.provider.list({ location })).then(dataOf).catch(() => [])
        const models = dataOf(await client.model.list({ location, types: ["chat"] }))
        return modelOptions(models, await names)
      }, (next) => {
        batch(() => {
          setModels(next)
          if (!next.some((option) => option.value === model())) setModel(DEFAULT)
        })
      })
    })
    const pickModel = async () => {
      const picked = await Promise.resolve().then(() => c.ctx.dialogs.select({
        title: "Model",
        placeholder: "Search models",
        current: model(),
        options: [
          { title: "Default model", value: DEFAULT },
          ...models().map(({ label, value, group, description }) => ({ title: label, value, group, description })),
        ],
      })).catch((err: unknown) => {
        setError(errorText(err))
        return undefined
      })
      // The target can change while the list is open.
      if (picked === DEFAULT || models().some((option) => option.value === picked)) {
        setModel(picked)
        setError(undefined)
      }
    }
    const start = async () => {
      if (!prompt().trim()) {
        setError("Write a prompt first.")
        return
      }
      // Never swap a chosen goal for a plain prompt without saying so.
      if (goalOn() && !withGoal()) {
        setError("The goal option is not available right now. Try again, or turn off Start with goal.")
        return
      }
      const goal = withGoal()
        ? cardGoal(card, prompt().trim() === sessionPrompt(card).trim() ? "" : prompt())
        : undefined
      if (goal && goal.length > GOAL_LIMIT) {
        setError(`The goal is ${goal.length} characters with its Kanban rules; the limit is ${GOAL_LIMIT}. Shorten the prompt or the card title.`)
        return
      }
      setBusy(true)
      setError(undefined)
      try {
        const current = c.location()
        if (!source || !current || locationKey(current) !== locationKey(source)) throw new Error("The board changed. Open the card and try again.")
        const active = swarm()
        const target = active ? { server: node(), directory: directory() } : undefined
        if (target && (!target.directory || (target.server !== source.server && !active?.projects(target.server).some((p) => p.worktree === target.directory)))) {
          throw new Error("Choose a project on the selected node first.")
        }
        const result = await startSession(c, card, prompt().trim(), target, {
          agent: agents().find((option) => option.value === agent())?.pick,
          model: models().find((option) => option.value === model())?.pick,
          goal,
        })
        if (target && result.sessionID) active?.track(target.server, result.sessionID, card.title)
        dialog.close()
        c.ctx.toast.show(
          result.goalError
            ? { variant: "error", title: "The chat opened without its goal", description: result.goalError }
            : result.draft
            ? { title: "Opened a draft", description: "Send it yourself; a draft cannot be linked to the card." }
            : { variant: "success", title: "Session started", description: card.title },
        )
      } catch (err) {
        setError(errorText(err))
        c.ctx.toast.show({ variant: "error", title: "Could not start the session", description: errorText(err) })
      } finally {
        setBusy(false)
      }
    }
    return (
      <c.ctx.ui.Dialog
        title="Start a session from this card"
        description={swarm() ? "Choose where to start the chat. It receives the prompt below and is linked to this card." : "A new chat opens in this project and receives the prompt below. It is linked to the card."}
        size="large"
        footer={
          <div style={{ display: "flex", "justify-content": "flex-end", gap: "8px", width: "100%" }}>
            <c.ctx.ui.Button variant="ghost" onClick={dialog.close}>
              Cancel
            </c.ctx.ui.Button>
            <c.ctx.ui.Button variant="contrast" busy={busy()} onClick={() => void start()}>
              Start session
            </c.ctx.ui.Button>
          </div>
        }
      >
        <div data-kb-session-form style={{ display: "flex", "flex-direction": "column", gap: "8px", height: "100%", "box-sizing": "border-box" }}>
          <Show when={swarm()}>{(active) => {
            const NodePicker = active().NodePicker
            const ProjectPicker = active().ProjectPicker
            return <>
              <NodePicker label="Run on" value={node()} onChange={setNode} />
              <Show when={node() !== source?.server}>
                <ProjectPicker label="Project on node" node={node()} value={directory()} onChange={setDirectory} />
              </Show>
            </>
          }}</Show>
          <Show when={canChoose() || goalOn()}>
            <div style={{ display: "flex", "flex-wrap": "wrap", gap: "8px 16px" }}>
              <div style={{ display: "flex", "flex-direction": "column", gap: "4px", "min-width": 0 }}>
                <span style={{ color: muted, ...font.meta }}>Agent</span>
                <c.ctx.ui.Select
                  label="Agent"
                  placement="bottom-start"
                  value={agent()}
                  disabled={!agents().length}
                  onChange={setAgent}
                  options={[{ value: DEFAULT, label: "Default agent" }, ...agents().map(({ value, label }) => ({ value, label }))]}
                />
              </div>
              <div style={{ display: "flex", "flex-direction": "column", gap: "4px", "min-width": 0 }}>
                <span style={{ color: muted, ...font.meta }}>Model</span>
                <div role="group" aria-label="Model">
                  <c.ctx.ui.Button variant="ghost" disabled={!models().length} onClick={() => void pickModel()}>
                    {models().find((option) => option.value === model())?.label ?? "Default model"}
                    <c.ctx.ui.Icon name="chevron-down" size="small" />
                  </c.ctx.ui.Button>
                </div>
              </div>
              <Show when={goalReady() || goalOn()}>
                <div style={{ display: "flex", "flex-direction": "column", gap: "4px", "min-width": 0 }}>
                  <span style={{ color: muted, ...font.meta }}>Goal</span>
                  <div style={{ display: "flex", "align-items": "center", "min-height": "28px" }}>
                    <c.ctx.ui.Switch label="Start with goal" checked={goalOn() && goalHere()} disabled={!goalHere()} onChange={setGoalOn} />
                  </div>
                </div>
              </Show>
            </div>
            <Show when={goalReady() && !goalHere()}>
              <div style={{ color: muted, ...font.meta }}>Start with goal needs this board's own machine, so the chat can move the card.</div>
            </Show>
            <Show when={withGoal()}>
              <div data-kb-goal style={{ color: muted, ...font.meta }}>
                The goal is card {card.id}, with the Kanban goal rules for this card and its subtasks. The prompt below is added only if you change it.
              </div>
            </Show>
            <Show when={pending() > 0}>
              <div role="status" style={{ color: faint, ...font.meta }}>Loading agents and models…</div>
            </Show>
            <Show when={failed()}>
              <div role="status" style={{ color: muted, ...font.meta }}>Some choices could not be loaded. You can still start with the defaults.</div>
            </Show>
          </Show>
          <label for="kb-session-prompt" style={{ color: muted, ...font.meta }}>
            Prompt
          </label>
          <textarea
            id="kb-session-prompt"
            class="kb-input"
            style={{ ...fieldStyle, flex: 1, "min-height": "200px", resize: "none" }}
            value={prompt()}
            onInput={(event) => setPrompt(event.currentTarget.value)}
          />
          {error() ? (
            <div role="alert" style={{ color: "var(--v2-state-fg-danger, #eb5757)", ...font.meta }}>
              {error()}
            </div>
          ) : (
            <div style={{ color: faint, ...font.meta }}>The chat's title is the card's title.</div>
          )}
        </div>
      </c.ctx.ui.Dialog>
    )
  })
}

const agentCache = new Map<string, Promise<string[]>>()

/** Agent names for @mentions; an empty list when the server cannot list them (mentions stay free text). */
export function loadAgents(c: Controller): Promise<string[]> {
  const location = c.location()
  if (!location) return Promise.resolve([])
  const key = `${location.server}\n${location.directory}`
  let pending = agentCache.get(key)
  if (!pending) {
    const server = c.ctx.servers.get(location.server)
    pending = Promise.resolve(server?.client?.agent?.list?.({ location: { directory: location.directory } }))
      .then((result: any) => {
        const list: any[] = Array.isArray(result) ? result : Array.isArray(result?.data) ? result.data : []
        return [...new Set(list.map((a) => String(a?.name ?? a?.id ?? "")).filter(Boolean))].sort()
      })
      .catch(() => [])
    agentCache.set(key, pending)
  }
  return pending
}
