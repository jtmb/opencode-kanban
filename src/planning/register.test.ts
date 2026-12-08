import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import legacy from "../../migration/legacy-planning-state/index"
import { CLEARED_PREFIX, STATE_PREFIX } from "./legacy-state"
import { BUILD_MARKER, PLAN_MARKER } from "./prompt"
import { planningEnabled, registerPlanning } from "./register"

const storageFor = (rows = new Map<string, any>()) => ({
  get: (key: string) => Effect.sync(() => rows.get(key)),
  set: (key: string, value: any) => Effect.sync(() => { rows.set(key, value) }),
  remove: (key: string) => Effect.sync(() => { rows.delete(key) }),
  scan: ({ prefix, after }: { prefix: string; after?: string }) => Effect.sync(() => {
    const entries = [...rows].filter(([key]) => key.startsWith(prefix) && (!after || key > after))
      .sort(([a], [b]) => a.localeCompare(b)).slice(0, 1).map(([key, value]) => ({ key, value }))
    return { entries, next: entries[0]?.key }
  }),
})

async function fixture(options: Parameters<typeof planningEnabled>[0] = {}, rows = new Map<string, any>(), directory = "/fixture") {
  const agents = new Map(["plan", "build"].map(id => [id, { id, system: `existing ${id}` }]))
  const append: Array<() => void> = []
  const tools: any[] = []
  const skills: any[] = []
  const toolHooks: string[] = []
  const permissionHooks: string[] = []
  const permissions: Array<(input: any) => Effect.Effect<unknown>> = []
  const reminders = new Map<string, string>()
  const ctx = {
    options,
    storage: storageFor(rows),
    location: { directory },
    session: {
      get: () => Effect.succeed({ location: { directory } }),
      instructions: { entry: {
        put: ({ sessionID, value }: any) => Effect.sync(() => { reminders.set(sessionID, value) }),
        remove: ({ sessionID }: any) => Effect.sync(() => { reminders.delete(sessionID) }),
      } },
    },
    agent: {
      transform: (apply: (editor: any) => void) => Effect.sync(() => {
        const run = () => apply({ update: (id: string, transform: (agent: any) => void) => transform(agents.get(id)) })
        append.push(run)
        run()
      }),
      list: () => Effect.sync(() => Array.from(agents.values())),
    },
    tool: {
      transform: (apply: (editor: any) => void) => Effect.sync(() => apply({ add: (tool: any) => tools.push(tool) })),
      hook: (name: string) => Effect.sync(() => toolHooks.push(name)),
      list: () => Effect.succeed(tools),
    },
    skill: {
      transform: (apply: (editor: any) => void) => Effect.sync(() => apply({ add: (skill: any) => skills.push(skill) })),
    },
    permission: {
      hook: (name: string, apply: (input: any) => Effect.Effect<unknown>) => Effect.sync(() => {
        permissionHooks.push(name)
        permissions.push(apply)
      }),
    },
  } as unknown as Parameters<typeof registerPlanning>[0]
  if (planningEnabled(options)) await Effect.runPromise(Effect.scoped(registerPlanning(ctx)))
  return { agents, append, tools, skills, toolHooks, permissionHooks, permissions, reminders }
}

describe("Kanban planning registration", () => {
  test("appends both prompts only once, registers the direct tool, hook and bundled skill", async () => {
    const { agents, append, tools, skills, toolHooks, permissionHooks } = await fixture()
    for (const apply of append) apply()
    for (const [id, marker] of [["plan", PLAN_MARKER], ["build", BUILD_MARKER]]) {
      const system = agents.get(id)?.system ?? ""
      expect(system.startsWith(`existing ${id}`)).toBe(true)
      expect(system.split(marker)).toHaveLength(2)
    }
    expect(tools).toHaveLength(1)
    expect(tools[0]).toMatchObject({ name: "delivery_check", options: { codemode: false } })
    expect(Object.keys(tools[0].input.properties).sort()).toEqual([
      "behaviour", "docs", "docsReason", "decisions", "changed", "changedSince", "check", "checkStatus", "checkLog", "checkLogSha256",
    ].sort())
    expect(toolHooks).toEqual(["execute.after"])
    expect(permissionHooks).toEqual([])
    expect(skills).toHaveLength(1)
    expect(skills[0]).toMatchObject({ id: "plan-accountability", name: "Plan Accountability" })
    expect(skills[0].path).toMatch(/[\\/]skills[\\/]plan-accountability[\\/]SKILL\.md$/)
    expect(skills[0].content).toStartWith("# Plan accountability")
  })

  test("only registers the optional commit hook when enabled", async () => {
    expect((await fixture({ blockCommit: true })).permissionHooks).toEqual(["evaluate"])
  })

  test("planning: false skips all planning features, even if blockCommit is set", async () => {
    expect(planningEnabled(undefined)).toBe(true)
    const { agents, append, tools, skills, toolHooks, permissionHooks } = await fixture({ planning: false, blockCommit: true })
    expect(agents.get("plan")?.system).toBe("existing plan")
    expect(agents.get("build")?.system).toBe("existing build")
    expect([append, tools, skills, toolHooks, permissionHooks]).toEqual([[], [], [], [], []])
  })

  test("an edit pending under the legacy ID survives cutover and remains eligible", async () => {
    const directory = await mkdtemp(join(tmpdir(), "kanban-planning-transfer-"))
    const file = join(directory, "transfer.json")
    const sessionID = "ses_pending"
    const key = STATE_PREFIX + sessionID
    const old = new Map([[key, { paths: ["legacy-edit.ts"], updated: 10 }], [
      STATE_PREFIX + "ses_cleared", { paths: ["cleared-edit.ts"], updated: 10 },
    ]])
    const current = new Map<string, any>([[key, { paths: ["new-edit.ts"], updated: 11 }], [CLEARED_PREFIX + "ses_cleared", 11]])
    try {
      await Effect.runPromise(Effect.scoped(legacy.effect({
        options: { exportTo: file }, storage: storageFor(old),
      } as unknown as Parameters<typeof legacy.effect>[0])))
      expect(old.get(key)?.paths).toEqual(["legacy-edit.ts"])
      const instance = await fixture({ planningLegacyState: file, blockCommit: true }, current, directory)
      expect(instance.reminders.get(sessionID)).toContain("2")
      expect(current.has(STATE_PREFIX + "ses_cleared")).toBe(false)
      const permission = { sessionID, resources: ["git commit -m test"], effect: "allow" }
      await Effect.runPromise(instance.permissions[0](permission))
      expect(permission.effect).toBe("deny")
      const result = JSON.parse((await Effect.runPromise(instance.tools[0].execute({
        behaviour: "cutover probe", docsReason: "fixture has no docs",
      }, { sessionID, agent: "build" }) as Effect.Effect<{ content: string }>)).content)
      expect(result.changeSource.session).toEqual(["new-edit.ts", "legacy-edit.ts"])
      current.delete(key)
      await fixture({ planningLegacyState: file }, current, directory)
      expect(current.has(key)).toBe(false)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("a requested but unavailable migration cannot silently pass a delivery", async () => {
    const directory = await mkdtemp(join(tmpdir(), "kanban-planning-transfer-"))
    try {
      const { permissions, tools } = await fixture({ planningLegacyState: join(directory, "absent.json"), blockCommit: true }, new Map(), directory)
      const permission = { sessionID: "ses_pending", resources: ["git push"], effect: "allow" }
      await Effect.runPromise(permissions[0](permission))
      expect(permission.effect).toBe("deny")
      expect(JSON.parse((await Effect.runPromise(tools[0].execute({}, { sessionID: "ses_pending" }) as Effect.Effect<{ content: string }>)).content).failures[0].code)
        .toBe("legacy-state-unavailable")
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
