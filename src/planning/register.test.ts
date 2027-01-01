import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import legacy from "../../migration/legacy-planning-state/index"
import { exportLegacyState, importLegacyState, STATE_PREFIX } from "./legacy-state"
import { BUILD_MARKER, PLAN_MARKER } from "./prompt"
import { deliveryGate, planningEnabled, registerPlanning } from "./register"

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

async function fixture(
  options: Parameters<typeof planningEnabled>[0] = {},
  rows = new Map<string, any>(),
  directory = tmpdir(),
  failures: { put?: string; set?: string } = {},
  doneCards?: (sessionID: string) => Promise<readonly string[]>,
) {
  const agents = new Map(["plan", "build"].map(id => [id, { id, system: `existing ${id}` }]))
  const append: Array<() => void> = []
  const tools: any[] = []
  const skills: any[] = []
  const toolHooks: string[] = []
  const afterTools: Array<(input: any) => Effect.Effect<unknown>> = []
  const permissionHooks: string[] = []
  const permissions: Array<(input: any) => Effect.Effect<unknown>> = []
  const reminders = new Map<string, string>()
  const storage = storageFor(rows)
  const ctx = {
    options,
    storage: {
      ...storage,
      set: (key: string, value: any) => key === failures.set ? Effect.die("storage unavailable") : storage.set(key, value),
    },
    location: { directory },
    session: {
      get: () => Effect.succeed({ location: { directory } }),
      instructions: { entry: {
        put: ({ sessionID, value }: any) => sessionID === failures.put
          ? Effect.die("instructions unavailable") : Effect.sync(() => { reminders.set(sessionID, value) }),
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
      hook: (name: string, apply: (input: any) => Effect.Effect<unknown>) => Effect.sync(() => {
        toolHooks.push(name)
        afterTools.push(apply)
      }),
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
  if (planningEnabled(options)) await Effect.runPromise(Effect.scoped(registerPlanning(ctx, doneCards)))
  return { agents, append, tools, skills, toolHooks, afterTools, permissionHooks, permissions, reminders }
}

async function delivery(instance: Awaited<ReturnType<typeof fixture>>, sessionID: string, input = {}) {
  const result = await Effect.runPromise(instance.tools[0].execute({
    behaviour: "cutover probe", docsReason: "synthetic project",
    ...input,
  }, { sessionID, agent: "build" }) as Effect.Effect<{ content: string }>)
  return JSON.parse(result.content)
}

async function permissionFor(instance: Awaited<ReturnType<typeof fixture>>, sessionID: string, command = "git push") {
  const permission = { sessionID, resources: [command], effect: "allow" }
  await Effect.runPromise(instance.permissions[0](permission))
  return permission.effect
}

const passingCheck = { check: "project check", checkStatus: 0, checkLog: "check.log" }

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
      "behaviour", "docs", "docsReason", "decisions", "decisionsReason", "handoffReason", "cards", "changed", "changedSince", "check", "checkStatus", "checkLog", "checkLogSha256",
    ].sort())
    expect(toolHooks).toEqual(["execute.after"])
    expect(permissionHooks).toEqual([])
    expect(skills).toHaveLength(1)
    expect(skills[0]).toMatchObject({ id: "delivery-assurance", name: "Delivery Assurance" })
    expect(skills[0].path).toMatch(/[\\/]skills[\\/]delivery-assurance[\\/]SKILL\.md$/)
    expect(skills[0].content).toStartWith("# Delivery Assurance")
    // An old /goal line names the skill as it was called before. The skill list must lead from that name to this one.
    expect(skills[0].description).toContain("formerly the plan-accountability skill")
    const build = agents.get("build")!.system
    for (const phrase of ["delivery-assurance", "Reread each turn", "final-build", "pauses and stops",
      "authorized shell", "HANDOFF.md", "retry until passed", "delivery note"]) expect(build).toContain(phrase)
    expect(build.length).toBeLessThan(850)
    expect(tools[0].input.properties.changed.description).toContain("staged/unstaged observations alone never qualify")
    expect(tools[0].input.properties.checkLog.description).toContain("30 minutes")
  })

  // Owner, 2026-12-31: the answer listed every file of the checkout twice. The outcome comes first now.
  test("the answer names the outcome first and keeps long lists short", async () => {
    const instance = await fixture()
    const changed = Array.from({ length: 45 }, (_, i) => `src/file-${i}.ts`)
    const refused = await delivery(instance, "ses_answer", { changed, cards: ["card-1"] })
    expect(Object.keys(refused).slice(0, 3)).toEqual(["ok", "summary", "failures"])
    expect(refused.summary).toMatch(/^Delivery check refused: \d+ problems?\.$/)
    expect(refused.failures.length).toBeGreaterThan(0)
    expect(refused.changed).toHaveLength(21)
    expect(refused.changed.at(-1)).toBe("and 25 more")
    expect(refused.changeSource.explicit).toHaveLength(21)
    expect(refused.changeSource.git.unstaged).toBe(0)
    const passed = await delivery(instance, "ses_answer", { cards: ["card-1"] })
    expect(passed).toMatchObject({ ok: true, summary: "Delivery check passed.", cards: ["card-1"], failures: [] })
  })

  test("an agent that may not run delivery_check is not told to run it; its paths are still recorded", async () => {
    const rows = new Map<string, any>()
    const instance = await fixture({}, rows)
    const rule = (action: string, effect: string) => ({ action, resource: "*", effect })
    instance.agents.set("assistant", { id: "assistant", permissions: [rule("*", "deny"), rule("edit", "ask")] } as any)
    instance.agents.set("worker", { id: "worker", permissions: [rule("*", "deny"), rule("delivery_*", "allow")] } as any)
    for (const agent of ["assistant", "worker", "build"]) {
      await Effect.runPromise(instance.afterTools[0]({ tool: "write", status: "completed", sessionID: agent, agent,
        input: { path: "note.txt", content: "x" } }))
    }
    expect([...instance.reminders.keys()]).toEqual(["worker", "build"])
    expect(rows.get(STATE_PREFIX + "assistant").paths).toEqual(["note.txt"])
  })

  test("a pass is recorded for the cards it names, a failed check records none, and later code edits are pending", async () => {
    const directory = await mkdtemp(join(tmpdir(), "kanban-delivery-pass-"))
    const rows = new Map<string, any>()
    try {
      await writeFile(join(directory, "app.ts"), "export {}\n")
      await writeFile(join(directory, "check.log"), "passed\n")
      const instance = await fixture({}, rows, directory)
      const gate = (card: string) => deliveryGate(async (key) => rows.get(key), card, "ses_a", directory)
      const input = { ...passingCheck, changed: ["app.ts"], cards: ["card-1", " card-1 ", "card-2", ""] }
      expect(await delivery(instance, "ses_a", { ...input, checkStatus: 1 })).toMatchObject({ ok: false })
      expect(await gate("card-1")).toEqual({ pass: undefined, pending: [], reviewed: [] })
      const before = Date.now()
      expect(await delivery(instance, "ses_a", { ...input, decisionsReason: "Only a fixture, so nothing was decided" }))
        .toMatchObject({ ok: true, cards: ["card-1", "card-2"] })
      for (const card of ["card-1", "card-2"]) {
        const { pass, pending } = await gate(card)
        expect(pass).toMatchObject({ sessionID: "ses_a", changed: ["app.ts"], check: "project check", docsReason: "synthetic project", decisions: [], decisionsReason: "Only a fixture, so nothing was decided" })
        expect(pass!.at).toBeGreaterThanOrEqual(before)
        expect(pending).toEqual([])
      }
      expect((await gate("card-3")).pass).toBeUndefined()
      // Writing the evidence or the docs afterwards is part of delivering; code is not.
      for (const path of ["docs/planning/evidence/result.json", "docs/guide.md", "app.ts"]) {
        await Effect.runPromise(instance.afterTools[0]({ tool: "write", status: "completed", sessionID: "ses_a", agent: "build", input: { path, content: "x" } }))
      }
      expect(await gate("card-1")).toMatchObject({ pending: ["app.ts"], reviewed: ["app.ts"] })
      // A scratch script in the temp folder ships with nothing. Code elsewhere outside the project still counts.
      const outside = join(homedir(), "another-checkout", "tool.ts")
      for (const path of [join(tmpdir(), "kanban-scratch", "tidy.py"), outside]) {
        await Effect.runPromise(instance.afterTools[0]({ tool: "write", status: "completed", sessionID: "ses_a", agent: "build", input: { path, content: "x" } }))
      }
      expect((await gate("card-1")).pending.map((path) => path.replaceAll("\\", "/"))).toEqual(["app.ts", outside.replaceAll("\\", "/")])
      // Only app.ts belongs to card-1's delivery, also when it is written as an absolute path.
      expect((await gate("card-1")).reviewed).toEqual(["app.ts"])
      await Effect.runPromise(instance.afterTools[0]({ tool: "write", status: "completed", sessionID: "ses_a", agent: "build", input: { path: join(directory, "app.ts"), content: "x" } }))
      expect((await gate("card-1")).reviewed).toHaveLength(2)
      expect((await gate("card-3")).reviewed).toEqual([])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  // Owner, 2026-12-31: "it needs to be enforced like delivery check". The board supplies which cards are Done.
  test("a card gets no pass while the main handoff points at a Done card of the board", async () => {
    const directory = await mkdtemp(join(tmpdir(), "kanban-handoff-"))
    const rows = new Map<string, any>()
    try {
      const handoff = (next: string) => writeFile(join(directory, "HANDOFF.md"), `# Handoff\n\n## Next action\n\n${next}\n`)
      const asked: string[] = []
      const instance = await fixture({}, rows, directory, {}, async (sessionID) => { asked.push(sessionID); return ["card-old"] })
      const input = { cards: ["card-1"], handoffReason: "Only a fixture, nobody continues from it" }
      const pass = async () => (await deliveryGate(async (key) => rows.get(key), "card-1", "ses_a", directory)).pass
      await handoff("Continue card-old.")
      expect(await delivery(instance, "ses_a", input)).toMatchObject({ ok: false, failures: [{ check: "handoff", code: "handoff-stale" }] })
      expect(await pass()).toBeUndefined()
      await handoff("Start from the next request.")
      expect(await delivery(instance, "ses_a", input)).toMatchObject({ ok: true })
      expect(await pass()).toMatchObject({ handoffReason: input.handoffReason })
      // Without a card the board is not asked at all.
      expect(await delivery(instance, "ses_a")).toMatchObject({ ok: true })
      expect(asked).toEqual(["ses_a", "ses_a"])
      // An unreadable board does not stop the rest of the check.
      const broken = await fixture({}, rows, directory, {}, async () => { throw new Error("no board") })
      expect(await delivery(broken, "ses_a", input)).toMatchObject({ ok: true })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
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

  test("only paths covered by a pre-import check can be skipped, even with old numeric clear markers", async () => {
    const directory = await mkdtemp(join(tmpdir(), "kanban-planning-transfer-"))
    const file = join(directory, "transfer.json")
    const sessionID = "ses_pending"
    const key = STATE_PREFIX + sessionID
    const numeric = "ses_numeric"
    const old = new Map([[key, { paths: ["legacy-edit.ts", "checked-edit.ts"], updated: 10 }], [
      STATE_PREFIX + numeric, { paths: ["older-edit.ts"], updated: 10 },
    ]])
    const current = new Map<string, any>([
      [key, { paths: ["new-edit.ts"], updated: 11 }],
      ["delivery-check.cleared." + numeric, 11],
    ])
    try {
      await writeFile(join(directory, "checked-edit.ts"), "export {}\n")
      await writeFile(join(directory, "new-edit.ts"), "export {}\n")
      await writeFile(join(directory, "check.log"), "passed\n")
      const before = await fixture({}, current, directory)
      expect(await delivery(before, sessionID, {
        ...passingCheck, changed: [join(directory, "checked-edit.ts")],
      })).toMatchObject({ ok: true })
      expect(await delivery(before, numeric, passingCheck)).toMatchObject({ ok: true })
      await Effect.runPromise(before.afterTools[0]({
        status: "completed", tool: "edit", sessionID, input: { filePath: "another-new-edit.ts" },
      }))

      await Effect.runPromise(Effect.scoped(legacy.effect({
        options: { exportTo: file }, storage: storageFor(old),
      } as unknown as Parameters<typeof legacy.effect>[0])))
      expect(old.get(key)?.paths).toEqual(["legacy-edit.ts", "checked-edit.ts"])
      const instance = await fixture({ planningLegacyState: file, blockCommit: true }, current, directory)
        expect(instance.reminders.get(sessionID)).toContain("session: 2.")
        expect(instance.reminders.get(sessionID)!.length).toBeLessThan(150)
      expect(current.get(STATE_PREFIX + numeric)?.paths).toEqual(["older-edit.ts"])
      expect(await permissionFor(instance, sessionID, "git commit -m test")).toBe("deny")
      expect(await permissionFor(instance, sessionID, "git status")).toBe("allow")
      expect(await delivery(instance, sessionID)).toMatchObject({
        ok: false, changeSource: { session: ["another-new-edit.ts", "legacy-edit.ts"] },
      })
      expect(instance.reminders.get(sessionID)).toContain("session: 2.")
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("retrying a failed reminder put uses current pending paths and does not reopen checked work", async () => {
    const directory = await mkdtemp(join(tmpdir(), "kanban-planning-transfer-"))
    const file = join(directory, "transfer.json")
    const checked = "ses_checked"
    const pending = "ses_pending"
    const old = new Map([
      [STATE_PREFIX + checked, { paths: ["checked.ts"], updated: 10 }],
      [STATE_PREFIX + pending, { paths: ["pending.ts"], updated: 10 }],
    ])
    const current = new Map<string, any>()
    const options = { planningLegacyState: file, blockCommit: true }
    try {
      await writeFile(join(directory, "checked.ts"), "export {}\n")
      await writeFile(join(directory, "check.log"), "passed\n")
      await Effect.runPromise(exportLegacyState(storageFor(old), file))
      const instance = await fixture(options, current, directory, { put: pending })
      expect(instance.reminders.has(pending)).toBe(false)
      expect(await permissionFor(instance, pending)).toBe("deny")
      expect(await delivery(instance, checked, passingCheck)).toMatchObject({ ok: true })
      expect(instance.reminders.has(checked)).toBe(false)

      const retry = await fixture(options, current, directory)
      expect(retry.reminders.get(pending)).toContain("session: 1.")
      expect(retry.reminders.has(checked)).toBe(false)
      expect(await permissionFor(retry, pending)).toBe("deny")
      expect(await permissionFor(retry, checked)).toBe("allow")
      expect(await delivery(retry, checked, passingCheck)).toMatchObject({ ok: true, changeSource: { session: [] } })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("a partial import can resume after a passing check without losing unseen rows or reopening merged paths", async () => {
    const directory = await mkdtemp(join(tmpdir(), "kanban-planning-transfer-"))
    const file = join(directory, "transfer.json")
    const first = "ses_first"
    const later = "ses_later"
    const now = Date.now()
    const old = new Map([
      [STATE_PREFIX + first, { paths: ["first.ts"], updated: now }],
      [STATE_PREFIX + later, { paths: ["later.ts"], updated: 10 }],
    ])
    const current = new Map<string, any>()
    const options = { planningLegacyState: file, blockCommit: true }
    try {
      await writeFile(join(directory, "first.ts"), "export {}\n")
      await writeFile(join(directory, "check.log"), "passed\n")
      // An accepted check log can predate the legacy hook's recorded time.
      // Only the durable row marker can recognize the replay in this case.
      await utimes(join(directory, "first.ts"), new Date(now - 4000), new Date(now - 4000))
      await utimes(join(directory, "check.log"), new Date(now - 2000), new Date(now - 2000))
      await Effect.runPromise(exportLegacyState(storageFor(old), file))
      const interrupted = await fixture(options, current, directory, { set: STATE_PREFIX + later })
      expect(interrupted.reminders.get(first)).toContain("session: 1.")
      expect(await permissionFor(interrupted, later)).toBe("deny")
      expect(await delivery(interrupted, later)).toMatchObject({
        ok: false, failures: [{ code: "legacy-state-unavailable" }],
      })

      const between = await fixture({}, current, directory)
      expect(await delivery(between, first, passingCheck)).toMatchObject({ ok: true })
      expect(await delivery(between, later, passingCheck)).toMatchObject({ ok: true })
      const retry = await fixture(options, current, directory)
      expect(retry.reminders.has(first)).toBe(false)
      expect(retry.reminders.get(later)).toContain("session: 1.")
      expect(await permissionFor(retry, first)).toBe("allow")
      expect(await permissionFor(retry, later)).toBe("deny")
      expect(await delivery(retry, later)).toMatchObject({ changeSource: { session: ["later.ts"] } })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("export and import reject relative transfer paths before expansion", async () => {
    const storage = storageFor()
    await expect(Effect.runPromise(exportLegacyState(storage, "./"))).rejects.toThrow("must be absolute or home-relative")
    await expect(Effect.runPromise(importLegacyState(storage, "./", () => Effect.succeed(tmpdir()), () => Effect.void)))
      .rejects.toThrow("must be absolute or home-relative")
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
