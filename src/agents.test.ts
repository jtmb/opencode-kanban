import { describe, expect, test } from "bun:test"
import { Effect, Stream } from "effect"
import { parseAgent, readAgents, registerAgents } from "./agents"
import { goalPrompt } from "./goal-command"
import { retiredStarters, starters } from "./hooks-starters"

test("the shipped Reviewer must check docs, memory and what delivery_check was told, and can judge several cards", () => {
  const text = JSON.stringify(readAgents().find((a) => JSON.stringify(a).includes("CHANGES REQUESTED"))).replaceAll("\\n", " ").replace(/\s+/g, " ")
  for (const rule of ["Wrong, outdated or missing documentation is blocking", "A missing note is blocking", "A reason that does not hold for this change is blocking",
    "So is changed code or documentation it does not list", "logs, evidence and generated files need no listing", "write one section per card"]) expect(text).toContain(rule)
})

type Info = { id: string; system?: string; description?: string; mode: string; model?: string; request?: { headers?: Record<string, string>; body?: Record<string, unknown> }; permissions: { action: string; resource: string; effect: string }[] }
type Editor = { list(): Info[]; get(id: string): Info | undefined; update(id: string, f: (a: Info) => void): void; remove(id: string): void }

const BUILT_IN = { action: "browser", resource: "*", effect: "deny" }

/** The host's rule: every rebuild runs the registered edits in order on fresh defaults; the user's files come after plugins. */
function host(user: (e: Editor) => void) {
  const edits = new Set<(e: Editor) => void>()
  const list = () => {
    const agents = new Map<string, Info>()
    const editor: Editor = {
      list: () => [...agents.values()], get: (id) => agents.get(id), remove: (id) => { agents.delete(id) },
      update: (id, f) => { const a = agents.get(id) ?? { id, mode: "primary", permissions: [{ action: "*", resource: "*", effect: "allow" }] }; agents.set(id, a); f(a) },
    }
    for (const edit of [...edits]) edit(editor)
    return structuredClone([...agents.values()])
  }
  // A built-in plugin adds a rule to every agent after the user's files, as the host's browser plugin does.
  const files = (e: Editor) => { user(e); for (const a of e.list()) e.update(a.id, (x) => { x.permissions.push(BUILT_IN) }) }
  let fire: () => void = () => {}
  const events = Stream.callback<unknown>((queue) => Effect.sync(() => { fire = () => { import("effect").then(({ Queue }) => Effect.runSync(Queue.offer(queue as never, {} as never))) } }))
  const ctx = {
    agent: {
      transform: (f: (e: Editor) => void) => Effect.sync(() => { const own = (e: Editor) => f(e); edits.add(own); return { dispose: Effect.sync(() => { edits.delete(own) }) } }),
      list: () => Effect.sync(() => ({ data: list() })),
    },
    event: { subscribe: () => events },
  }
  /** What the host does after plugins load, and again whenever a later plugin reloads. */
  const applyFiles = () => { edits.delete(files); edits.add(files); fire() }
  return { ctx: ctx as never, list, applyFiles }
}

async function settled(user: (e: Editor) => void, rounds = 1) {
  const h = host(user)
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    yield* registerAgents(h.ctx)
    yield* Effect.sleep(5)
    for (let i = 0; i < rounds; i++) { h.applyFiles(); yield* Effect.sleep(20) }
    return h.list()
  })))
}
const last = (a: Info | undefined, action: string) => a?.permissions.filter((p) => (p.action === "*" || p.action === action) && p.resource === "*").at(-1)?.effect
const own = (id: string) => (e: Editor) => e.update(id, (a) => { a.system = "MINE"; a.mode = "subagent"; a.permissions.push({ action: "shell", resource: "*", effect: "allow" }) })
const mine = (id: string): Info => ({ id, mode: "subagent", permissions: [{ action: "*", resource: "*", effect: "allow" }, { action: "shell", resource: "*", effect: "allow" }, BUILT_IN], system: "MINE" })

describe("the agents that ship with the Board", () => {
  test("every agent the default hooks and the goal rules call has a file", () => {
    const names = readAgents().map((a) => a.name)
    const called = [...starters(), ...retiredStarters()].flatMap((hook) => hook.actions.flatMap((a) => (a.type === "starter" && a.agent !== "Tidy" ? [a.agent as string] : [])))
    expect(names.sort()).toEqual(called.sort())
    for (const [, name] of goalPrompt("x").matchAll(/@(\w+)/g)) expect(names).toContain(name)
  })
  test("the text names no model, person, machine or repository", () => {
    for (const a of readAgents()) expect(JSON.stringify(a)).not.toMatch(/[A-Za-z]:\\\\|\/home\/|\/Users\/|owner-name|jdoe|veyra|"model"|not detected/i)
  })
  test("a line the reader does not know is an error", () => {
    expect(() => parseAgent("---\nname: X\nmode: subagent\nmodel: y\n---\n\nz")).toThrow("Unknown line")
    expect(() => parseAgent("no header")).toThrow("no header")
  })
  test("a host without the agent domain is left alone", async () => {
    await Effect.runPromise(Effect.scoped(registerAgents({})))
  })
  test("all three arrive; Reviewer cannot edit, run commands or delegate", async () => {
    const list = await settled(() => {})
    expect(list.map((a) => a.id).sort()).toEqual(["Docs", "Memories", "Reviewer"])
    const r = list.find((a) => a.id === "Reviewer")
    // Everything is denied unless listed, so a tool nobody thought of is denied too.
    for (const action of ["edit", "shell", "subagent", "execute", "kanban.move", "kanban.hooks_create", "kanban.run-agent", "automation_create", "generate_video", "pdf_create", "a-tool-from-next-year"])
      expect([action, last(r, action)]).toEqual([action, "deny"])
    expect(r!.permissions.filter((p) => p.effect === "allow" && p.resource === "*" && p.action !== "*").map((p) => p.action))
      .toEqual(["read", "glob", "grep", "external_directory", "webfetch", "websearch", "skill", "kanban.list", "kanban.get"])
    expect(r!.permissions.filter((p) => p.action === "read" && p.resource === "*.env").at(-1)?.effect).toBe("ask")
    expect(list.every((a) => a.mode === "subagent" && !a.model && a.system)).toBe(true)
  })
  test("the user's own agent is exactly what they wrote, also in another case and after a later reload", async () => {
    for (const id of ["Reviewer", "reviewer"]) {
      const list = await settled(own(id), 3)
      expect(list.filter((a) => a.id.toLowerCase() === "reviewer")).toEqual([mine(id)])
      expect(list).toHaveLength(3)
    }
  })
  test("a disabled agent stays away; a chosen model and a user's rule are kept with our text", async () => {
    const list = await settled((e) => {
      e.remove("Docs")
      e.update("Reviewer", (a) => { a.model = "small"; a.permissions.push({ action: "websearch", resource: "*", effect: "deny" }) })
    })
    expect(list.map((a) => a.id).sort()).toEqual(["Memories", "Reviewer"])
    const r = list.find((a) => a.id === "Reviewer")
    expect(r?.model).toBe("small")
    expect(r?.system).toStartWith("# Reviewer")
    expect(last(r, "websearch")).toBe("deny")
  })
  test("a rule the user sets for Reviewer itself has the last word; one with only a description is theirs", async () => {
    const list = await settled((e) => {
      e.update("Reviewer", (a) => { a.permissions.push({ action: "shell", resource: "*", effect: "allow" }) })
      e.update("Docs", (a) => { a.description = "Mine, without a prompt" })
    })
    const r = list.find((a) => a.id === "Reviewer")
    expect([last(r, "shell"), last(r, "edit")]).toEqual(["allow", "deny"])
    expect(list.find((a) => a.id === "Docs")).toEqual({ id: "Docs", mode: "primary", description: "Mine, without a prompt", permissions: [{ action: "*", resource: "*", effect: "allow" }, BUILT_IN] })
  })
  test("settings under another spelling are settings for ours: the project that only gave its reviewer the browser", async () => {
    // ski-game's opencode.json, 2026-12-23: that empty `reviewer` replaced the real one, so no card could be reviewed.
    const browser = { action: "browser", resource: "*", effect: "allow" }
    for (const rounds of [1, 3]) {
      const list = await settled((e) => {
        for (const a of e.list()) e.update(a.id, (x) => { x.permissions.push(browser) })
        e.update("reviewer", (a) => { a.model = "chosen"; a.permissions.push(browser /* the global rule, as the host adds it to a new entry */, browser, { action: "skill", resource: "browser", effect: "allow" }) })
      }, rounds)
      expect(list.map((a) => a.id).sort()).toEqual(["Docs", "Memories", "Reviewer"])
      const r = list.find((a) => a.id === "Reviewer")
      expect(r).toMatchObject({ mode: "subagent", model: "chosen" })
      expect(r?.system).toStartWith("# Reviewer")
      expect([last(r, "edit"), last(r, "shell")]).toEqual(["deny", "deny"])
      const text = r!.permissions.map((p) => `${p.action} ${p.resource} ${p.effect}`)
      expect(text.lastIndexOf("browser * allow")).toBeGreaterThan(text.indexOf("* * deny"))
      expect(text.filter((t) => t === "skill browser allow")).toHaveLength(1)
      expect(text.filter((t) => t === "browser * deny")).toHaveLength(1)
    }
  })
  test("what the host says last stays last: no browser when none is connected, whatever the project's settings say", async () => {
    const none = { action: "browser", resource: "*", effect: "deny" }
    const list = await settled((e) => {
      e.update("reviewer", (a) => { a.permissions.push({ action: "browser", resource: "*", effect: "allow" }) })
      for (const a of e.list()) e.update(a.id, (x) => { x.permissions.push(none) })
    }, 2)
    const r = list.find((a) => a.id === "Reviewer")
    expect(r?.permissions.at(-1)).toEqual(none)
    expect(r?.permissions.filter((p) => p.action === "browser" && p.effect === "allow")).toHaveLength(1)
  })
  test("such settings also reach the user's own Reviewer, which stays; two real ones are left alone", async () => {
    // The owner's PC: a Reviewer of their own for every project, and that same empty `reviewer` in one of them.
    const skill = { action: "skill", resource: "browser", effect: "allow" }
    const merged = await settled((e) => { own("Reviewer")(e); e.update("reviewer", (a) => { a.permissions.push(skill) }) }, 2)
    const wanted = mine("Reviewer"); wanted.permissions.splice(2, 0, skill)
    expect(merged.filter((a) => a.id.toLowerCase() === "reviewer")).toEqual([wanted])
    const both = await settled((e) => { own("Reviewer")(e); own("reviewer")(e) })
    expect(both.filter((a) => a.id.toLowerCase() === "reviewer").map((a) => a.id)).toEqual(["Reviewer", "reviewer"])
  })
  test("request settings under another spelling reach ours too", async () => {
    const list = await settled((e) => e.update("reviewer", (a) => { a.request = { headers: { "x-team": "a" }, body: { effort: "high" } } }))
    const found = list.filter((a) => a.id.toLowerCase() === "reviewer")
    expect(found).toHaveLength(1)
    expect(found[0].system).toBeTruthy()
    expect(found[0].request).toEqual({ headers: { "x-team": "a" }, body: { effort: "high" } })
  })
  test("a global rule that allows commands does not reach Reviewer", async () => {
    const list = await settled((e) => { for (const a of e.list()) e.update(a.id, (x) => { x.permissions.push({ action: "shell", resource: "*", effect: "allow" }) }) })
    expect(last(list.find((a) => a.id === "Reviewer"), "shell")).toBe("deny")
  })
})
