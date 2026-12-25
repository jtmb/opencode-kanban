// The three agents this plugin calls by name: Reviewer checks every card that enters Review; Docs and Memories follow a
// finished card. They come with the plugin, so a fresh install has them (owner, 2026-12-22). An agent of the same name
// that the user or a project already has is left exactly as it is. No model is set: the user's own choice decides.
import type { Plugin } from "@opencode/plugin/effect"
import { Effect, Stream } from "effect"
import { readFileSync } from "node:fs"

export const AGENT_FILES = ["reviewer", "docs", "memories"] as const

type Permission = { action: string; resource: string; effect: "allow" | "ask" | "deny" }
export type AgentFile = { name: string; description: string; mode: "subagent"; permissions: Permission[]; system: string }

const value = (text: string) => text.trim().replace(/^"(.*)"$/, "$1")

/** Reads the small part of the agent file format these files use; anything else is an error, not a guess. */
export function parseAgent(text: string): AgentFile {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text.replace(/\r\n/g, "\n"))
  if (!match) throw Error("Agent file has no header")
  const head: Record<string, string> = {}
  const permissions: Record<string, string>[] = []
  for (const line of match[1].split("\n")) {
    if (line === "permissions:") continue
    const rule = /^ {2}(- | {2})(action|resource|effect): (.+)$/.exec(line)
    if (rule) {
      if (rule[1] === "- ") permissions.push({})
      permissions[permissions.length - 1][rule[2]] = value(rule[3])
      continue
    }
    const field = /^(name|description|mode): (.+)$/.exec(line)
    if (!field) throw Error(`Unknown line in agent file: ${line}`)
    head[field[1]] = value(field[2])
  }
  if (!head.name || head.mode !== "subagent" || !permissions.length ||
      permissions.some(p => !p.action || !p.resource || !/^(allow|ask|deny)$/.test(p.effect ?? ""))) throw Error("Incomplete agent file")
  return { name: head.name, description: head.description ?? "", mode: "subagent", permissions: permissions as Permission[], system: match[2].trim() }
}

export const readAgents = () => AGENT_FILES.map(file => parseAgent(readFileSync(new URL(`../assets/agents/${file}.md`, import.meta.url), "utf8")))

const BASELINE = "opencode-kanban:baseline"
const lower = (text: unknown) => String(text).toLowerCase()
/** An agent somebody wrote, as opposed to settings for one. */
const written = (agent: { system?: unknown; description?: unknown }) => agent.system !== undefined || agent.description !== undefined

/**
 * Adds each agent the user has not defined.
 *
 * The host applies plugins first and the user's agent files after them, onto whatever is there. So this takes two
 * steps in every rebuild: `reserve` puts an empty agent under each name, the user's files and settings land on it as
 * they would on nothing, and `fill` completes only an agent that has no text and no description yet. A user's own agent
 * is therefore exactly what they wrote; a setting for ours (a model, a permission) is kept and has the last word; a
 * disabled one stays away. The host tells `reviewer` and `Reviewer` apart, a person does not: settings under another
 * spelling, with no text and no description, are settings for the agent of that name (ours, or the user's own), not a
 * second, empty agent that replaces it.
 *
 * `fill` must run last. When the host reloads a later plugin it applies the user's files again, after `fill`; the
 * agents then differ from what `fill` left, and it is registered again.
 */
export const registerAgents = Effect.fn("kanban.agents")(function* (ctx: Partial<Pick<Plugin.Context, "agent" | "event">>) {
  const host = ctx.agent
  if (typeof host?.transform !== "function") return
  let agents: AgentFile[]
  try { agents = readAgents() } catch (error) {
    return yield* Effect.sync(() => console.warn("[kanban] agents unavailable", error))
  }
  let filling = false
  let left: string | undefined
  const names = new Set(agents.map((agent) => lower(agent.name)))
  const view = (list: readonly { id: string }[]) => JSON.stringify(list.filter((a) => names.has(lower(a.id))).sort((a, b) => (a.id < b.id ? -1 : 1)))

  yield* host.transform((editor) => {
    if (!filling) return
    for (const id of [BASELINE, ...agents.map((agent) => agent.name)]) editor.update(id, () => {})
  })
  const fill = host.transform((editor) => {
    if (!filling) return
    // What every agent gets here: the host's defaults, the user's global rules, then what built-in plugins add last.
    const base = (editor.get(BASELINE)?.permissions ?? []).map((rule) => JSON.stringify(rule))
    if (editor.get(BASELINE)?.system === undefined) editor.remove(BASELINE)
    for (const agent of agents) {
      const same = editor.list().filter((a) => lower(a.id) === lower(agent.name))
      const theirs = same.filter(written)
      // Two real agents whose names differ only in case are the user's business.
      if (theirs.length > 1) continue
      const target = theirs[0] ?? editor.get(agent.name)
      if (!target) continue
      const others = same.filter((a) => a.id !== target.id)
      // Where this agent's own rules begin and end, between what every agent gets.
      const span = (rules: readonly unknown[]) => {
        const at = rules.findIndex((rule, i) => JSON.stringify(rule) !== base[i])
        return at < 0 ? undefined : [at, Math.max(at, rules.length - Math.max(0, base.length - at))]
      }
      const settings = others.map((other) => {
        const [start, end] = span(other.permissions) ?? [other.permissions.length, other.permissions.length]
        return { other, rules: other.permissions.slice(start, end), after: other.permissions.length - end }
      })
      // What built-in plugins add last (no browser when none is connected) stays last, also over these settings.
      const after = Math.max(0, ...settings.map((item) => item.after))
      for (const other of others) editor.remove(other.id)
      if (theirs.length && !settings.length) continue
      editor.update(target.id, (info) => {
        const [start, end] = span(info.permissions) ?? [info.permissions.length - after, info.permissions.length - after]
        info.permissions.splice(end, 0, ...settings.flatMap(({ rules }) => rules))
        // Ours go where the user's rules for this agent begin, so theirs come after ours and win.
        // Rules first: an agent must never have our text without them.
        if (!theirs.length) info.permissions.splice(start, 0, ...agent.permissions)
        for (const { other } of settings) {
          if (info.model === undefined && other.model !== undefined) info.model = other.model
          if (info.color === undefined && other.color !== undefined) info.color = other.color
          if (info.steps === undefined && other.steps !== undefined) info.steps = other.steps
          if (other.request) {
            info.request = {
              ...info.request, ...other.request,
              headers: { ...info.request?.headers, ...other.request.headers },
              body: { ...info.request?.body, ...other.request.body },
            }
          }
        }
        if (theirs.length) return
        info.description = agent.description
        info.mode = agent.mode
        info.system = agent.system
      })
    }
    left = view(editor.list())
  })
  filling = true
  let last = yield* fill
  if (typeof ctx.event?.subscribe !== "function" || typeof host.list !== "function") return

  let tries = 0
  const settle = Effect.gen(function* () {
    // Without a location the host answers for this plugin's own project.
    const listing: any = yield* host.list()
    if (view(Array.isArray(listing) ? listing : listing?.data ?? []) === left) { tries = 0; return }
    // Another plugin may insist on the last word too; five rounds, then leave it.
    if (++tries > 5) return
    filling = false
    yield* last.dispose
    filling = true
    last = yield* fill
  })
  yield* ctx.event.subscribe({ types: ["agent.updated"] }).pipe(
    Stream.runForEach(() => settle),
    Effect.catchCause((cause) => Effect.sync(() => console.warn("[kanban] agents no longer follow changes", String(cause)))),
    Effect.forkScoped({ startImmediately: true }),
  )
})
