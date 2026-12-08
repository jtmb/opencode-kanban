import fs from "node:fs"
import { fileURLToPath } from "node:url"
import { Skill } from "@opencode/plugin"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { changedPaths, checkDelivery, reminderPathsAfterCheck, shouldBlockCommit, type DeliveryInput } from "./check"
import { BUILD_APPENDIX, BUILD_MARKER, PLAN_APPENDIX, PLAN_MARKER } from "./prompt"
import { CLEARED_PREFIX, importLegacyState, pendingState, STATE_PREFIX } from "./legacy-state"

const REMINDER_KEY = "plan-accountability-changes"

const INPUT = {
  type: "object",
  properties: {
    behaviour: { type: "string", description: "What changed in behaviour, in one or two sentences." },
    docs: { type: "array", items: { type: "string" }, description: "Project-relative documentation paths that cover the change and were edited." },
    docsReason: { type: "string", description: "A specific reason no documentation path is needed, when that is true." },
    decisions: { type: "array", items: { type: "string" }, description: "IDs of durable decision notes recorded for this task, or none. A note is resolved from the session's memory root, or from the memory root of a component that owns a changed file." },
    changed: { type: "array", items: { type: "string" }, description: "Project-relative paths this delivery touched, when the edits were made by another session or are already committed. These caller-owned paths qualify docs, memory-root and freshness checks; git staged/unstaged paths are reported but do not prove ownership." },
    changedSince: { type: "string", description: "Optional committed range. A..B compares two trees, A...B compares the right tree with their merge base, and a single revision compares with its first parent. Unresolved ranges fail closed." },
    check: { type: "string", description: "The check command that was run, when the project records none. A command that differs from the one .opencode/project.json records is rejected." },
    checkStatus: { type: "integer", description: "The exit status you observed with your own shell tool. delivery_check never executes commands." },
    checkLog: { type: "string", description: "Project-relative path of the file that holds the command's captured output. Required beside a successful checkStatus: the file must exist, be non-empty, be inside the project, be at least as new as the newest change the command verifies, and be no older than 30 minutes." },
    checkLogSha256: { type: "string", description: "Optional pin: the sha256 of checkLog, for example the digest a previous call returned. A mismatch fails the delivery." },
  },
  required: ["behaviour"],
  additionalProperties: false,
}

const reminder = (count: number) =>
  `Files changed since the last passing \`delivery_check\` in this session: ${count}. Call \`delivery_check\` with what changed in behaviour, the docs paths that cover it or a specific reason none are needed, any declared durable decisions, and the check command before reporting completion or closing a /goal.`

const bundledSkill = (): Skill.Info => {
  const path = fileURLToPath(new URL("../../skills/plan-accountability/SKILL.md", import.meta.url))
  const text = fs.readFileSync(path, "utf8")
  const parts = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(text)
  const name = parts?.[1].match(/^name:[ \t]*(.+)$/m)?.[1].trim()
  const description = parts?.[1].match(/^description:[ \t]*(.+)$/m)?.[1].trim()
  if (!parts || !name || !description) throw new Error("Invalid bundled skill frontmatter")
  return {
    id: Skill.ID.make("plan-accountability"),
    name: Skill.Name.make(name),
    description,
    path: Skill.Info.fields.path.make(path),
    content: parts[2].trimStart(),
  }
}

export const planningEnabled = (options?: Plugin.Context["options"]) => options?.planning !== false

export const registerPlanning = (ctx: Plugin.Context) => Effect.gen(function* () {
    let skill: Skill.Info | undefined
    try {
      skill = bundledSkill()
    } catch {
      yield* Effect.logWarning("plan accountability skill unavailable")
    }
    if (skill) {
      const info = skill
      yield* ctx.skill.transform(editor => editor.add(info))
    }
    // Side effects here must never fail the caller: the tracking hook runs after
    // every tool call and may not surface storage or instruction errors.
    const attempt = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        try {
          return yield* effect
        } catch {
          return undefined
        }
      })

    const readState = (sessionID: string) =>
      Effect.gen(function* () {
        return pendingState(yield* attempt(ctx.storage.get(STATE_PREFIX + sessionID)))
      })

    const sessionDirectory = (sessionID: string) =>
      Effect.gen(function* () {
        const info: any = yield* attempt(ctx.session.get({ sessionID } as any))
        const directory = info?.location?.directory ?? info?.directory
        return typeof directory === "string" && directory.trim() ? directory : ctx.location.directory
      })

    const clearReminder = (sessionID: string) =>
      Effect.gen(function* () {
        yield* attempt(ctx.storage.set(CLEARED_PREFIX + sessionID, Date.now()))
        yield* attempt(ctx.storage.remove(STATE_PREFIX + sessionID))
        yield* attempt(ctx.session.instructions.entry.remove({ sessionID: sessionID as any, key: REMINDER_KEY }))
      })

    const migration = ctx.options?.planningLegacyState === undefined ? undefined
      : yield* importLegacyState(ctx.storage, ctx.options.planningLegacyState).pipe(
        Effect.tap((rows) => Effect.logInfo("legacy planning state imported", { rows: rows.length })),
        Effect.catchCause(() => Effect.succeed(null)),
      )
    const migrationFailed = migration === null
    if (migrationFailed) yield* Effect.logWarning("legacy planning state import failed")
    for (const row of migration ?? []) {
      yield* attempt(ctx.session.instructions.entry.put({
        sessionID: row.sessionID as any, key: REMINDER_KEY, value: reminder(row.count) as any,
      }))
    }

    const pinReminder = (sessionID: string, paths: string[]) =>
      Effect.gen(function* () {
        yield* attempt(ctx.storage.set(STATE_PREFIX + sessionID, { paths, updated: Date.now() } as any))
        yield* attempt(ctx.session.instructions.entry.put({ sessionID: sessionID as any, key: REMINDER_KEY, value: reminder(paths.length) as any }))
      })

    // The tool never executes a command and never asks the host to run one, so
    // there is no permission path to imitate here: the caller runs its check
    // with its own shell tool, under its own agent and session rules.

    yield* ctx.agent.transform(editor => {
      // `update` runs when the agent registry is built, so it must not depend on
      // the agent already being present inside this transform.
      editor.update("plan", plan => {
        const current = plan.system ?? ""
        if (current.includes(PLAN_MARKER)) return
        plan.system = current ? `${current}\n\n${PLAN_APPENDIX}` : PLAN_APPENDIX
      })
      editor.update("build", build => {
        const current = build.system ?? ""
        if (current.includes(BUILD_MARKER)) return
        build.system = current ? `${current}\n\n${BUILD_APPENDIX}` : BUILD_APPENDIX
      })
    })

    yield* ctx.tool.transform(editor => {
      editor.add({
        name: "delivery_check",
        description: "Check a delivery without a model: the declared check command, the exit status you observed with your own shell and the log file that holds its output, that documentation covers the owned code change (or a specific reason is given), that every declared durable decision is an active, unedited memory claim in the session's memory root or in the root of a component that owns an eligible changed file, and that this run left no scratch or lease behind under the scratch policy. Changed paths report this session's own edit, write and patch calls, the `changed` paths you pass, and git's staged and unstaged paths read in-process (never by spawning git), plus an optional `changedSince` range. Git staged/unstaged paths are checkout-wide observations and do not prove delivery ownership; session paths, explicit `changed` paths and paths from the explicitly requested range are eligible. The session's own paths are never dropped. A successful status needs a fresh, non-empty log inside the project, and a command that matches the one .opencode/project.json records. The tool never executes a command. Returns machine-readable JSON naming each failure and the memory root used for each decision.",
        input: INPUT as any,
        options: { codemode: false },
        execute: (raw: unknown, call: any) =>
          Effect.gen(function* () {
            if (migrationFailed) return { content: JSON.stringify({
              ok: false,
              failures: [{ check: "migration", code: "legacy-state-unavailable", message: "The configured Kanban legacy state file could not be imported. Verify the export and reload before submitting a delivery check." }],
            }) }
            const input = (raw ?? {}) as DeliveryInput
            const root = yield* sessionDirectory(call.sessionID)
            const state = yield* readState(call.sessionID)
            const result = yield* Effect.tryPromise(() =>
              checkDelivery({ root, changed: state.paths, input, session: call.sessionID, agent: call.agent }),
            )
            const pending = reminderPathsAfterCheck(state.paths, result.ok)
            if (result.ok) {
              yield* clearReminder(call.sessionID)
            } else if (pending.length > 0) {
              yield* pinReminder(call.sessionID, pending)
            }
            return { content: JSON.stringify(result, null, 2) }
          }) as any,
      })
    })

    yield* ctx.tool.hook("execute.after", (event: any) =>
      Effect.gen(function* () {
        if (event?.status !== "completed") return
        const tool = String(event?.tool ?? "")
        if (tool !== "edit" && tool !== "write" && tool !== "patch") return
        const files = changedPaths(tool, event.input)
        if (files.length === 0) return
        const state = yield* readState(event.sessionID)
        const merged = Array.from(new Set([...state.paths, ...files]))
        yield* pinReminder(event.sessionID, merged)
      }) as any,
    )

    // Optional commit block, off by default. Registered only when the plugin
    // option asks for it; it never changes the default permission behaviour.
    if (ctx.options?.blockCommit === true) {
      yield* ctx.permission.hook("evaluate", (evaluation: any) =>
        Effect.gen(function* () {
          const resources: string[] = Array.isArray(evaluation?.resources) ? evaluation.resources.map((entry: unknown) => String(entry)) : []
          const state = yield* readState(evaluation.sessionID)
          if (!shouldBlockCommit(ctx.options?.blockCommit === true, resources, migrationFailed ? ["legacy migration pending"] : state.paths)) return
          evaluation.effect = "deny"
          evaluation.message = migrationFailed ? "The configured legacy planning state could not be imported; verify the export and reload before committing or pushing."
            : `Files changed since the last passing delivery_check (${state.paths.length}); call delivery_check before committing or pushing.`
        }) as any,
      )
    }

    yield* Effect.sleep("400 millis")
    const listing = yield* ctx.agent.list()
    const agents = Array.isArray(listing) ? listing : ((listing as any)?.data ?? [])
    const plan = agents.find((agent: any) => agent.id === "plan")
    const build = agents.find((agent: any) => agent.id === "build")
    const system = plan?.system ?? ""
    const registered: any = yield* attempt(ctx.tool.list())
    const tools = Array.isArray(registered) ? registered : []
    const delivery = tools.find((tool: any) => tool?.name === "delivery_check")
    yield* Effect.logInfo("plan accountability instructions", {
      marker: system.includes(PLAN_MARKER),
      length: system.length,
      foundPlan: Boolean(plan),
      buildDeliveryGate: String(build?.system ?? "").includes("Delivery gate"),
      toolCount: tools.length,
      deliveryCheck: Boolean(delivery),
      deliveryCodemode: delivery?.options?.codemode ?? null,
    })
})
