import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { BUILD_MARKER, PLAN_MARKER } from "./prompt"
import { planningEnabled, registerPlanning } from "./register"

async function fixture(options: Parameters<typeof planningEnabled>[0] = {}) {
  const agents = new Map(["plan", "build"].map(id => [id, { id, system: `existing ${id}` }]))
  const append: Array<() => void> = []
  const tools: any[] = []
  const skills: any[] = []
  const toolHooks: string[] = []
  const permissionHooks: string[] = []
  const ctx = {
    options,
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
      hook: (name: string) => Effect.sync(() => permissionHooks.push(name)),
    },
  } as unknown as Parameters<typeof registerPlanning>[0]
  if (planningEnabled(options)) await Effect.runPromise(Effect.scoped(registerPlanning(ctx)))
  return { agents, append, tools, skills, toolHooks, permissionHooks }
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
})
