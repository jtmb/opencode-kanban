import fs from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { Skill } from "@opencode/plugin"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect, Semaphore } from "effect"
import { changedPaths, checkDelivery, isTemporaryFile, isVerifiedChange, loadConventions, shouldBlockCommit, type DeliveryInput } from "./check"
import { BUILD_APPENDIX, BUILD_MARKER, PLAN_APPENDIX, PLAN_MARKER } from "./prompt"
import { deliveryState, importLegacyState, STATE_PREFIX } from "./legacy-state"
import { deliveryPass, passKey, type DeliveryGate, type DeliveryPass } from "../delivery-pass"

const REMINDER_KEY = "delivery-assurance-changes"
/** The key before 2026-12-31. A chat may still carry it. */
const OLD_REMINDER_KEY = "plan-accountability-changes"

const INPUT = {
  type: "object",
  properties: {
    behaviour: { type: "string", description: "What changed in behaviour, in one or two sentences." },
    docs: { type: "array", items: { type: "string" }, description: "Project-relative documentation paths that cover the change and were edited." },
    docsReason: { type: "string", description: "A specific reason no documentation path is needed, when that is true." },
    decisions: { type: "array", items: { type: "string" }, description: "IDs of durable decision notes recorded for this task. A note is resolved from the session's memory root, or from the memory root of a component that owns a changed file." },
    decisionsReason: { type: "string", description: "Why this change holds no durable decision, cause or lesson worth a memory note: one full sentence about this change. Required when code changed, the project keeps memory notes and decisions is empty." },
    handoffReason: { type: "string", description: "Why the project's main HANDOFF.md needs no update for this delivery: one full sentence about this change. Required when the check names cards, the project has a HANDOFF.md and it is not among the changed paths." },
    cards: { type: "array", items: { type: "string" }, description: "IDs of the board cards this delivery is for. The board accepts a card into Review or Done only after a passing check that named it." },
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
  `Files changed since the last passing \`delivery_check\` in this session: ${count}. Call \`delivery_check\` with what changed in behaviour, the docs paths that cover it or a specific reason none are needed, the durable decision notes or a specific reason there are none, the updated main HANDOFF.md or a specific reason it needs no update, the board cards it is for, and the check command before reporting completion or closing a /goal.`

// The skill ships at <package>/skills/. From source this module sits two folders below the package root
// (src/planning/); in a release bundle (dist/server.js) it sits one below. Try both (Veyra 09.3).
const SKILL = "skills/delivery-assurance/SKILL.md"
const skillPath = () => {
  for (const up of ["../../", "../"]) {
    const candidate = fileURLToPath(new URL(up + SKILL, import.meta.url))
    if (fs.existsSync(candidate)) return candidate
  }
  return fileURLToPath(new URL("../../" + SKILL, import.meta.url))
}

const bundledSkill = (): Skill.Info => {
  const path = skillPath()
  const text = fs.readFileSync(path, "utf8")
  const parts = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(text)
  const name = parts?.[1].match(/^name:[ \t]*(.+)$/m)?.[1].trim()
  const description = parts?.[1].match(/^description:[ \t]*(.+)$/m)?.[1].trim()
  if (!parts || !name || !description) throw new Error("Invalid bundled skill frontmatter")
  return {
    id: Skill.ID.make("delivery-assurance"),
    name: Skill.Name.make(name),
    description,
    path: Skill.Info.fields.path.make(path),
    content: parts[2].trimStart(),
  }
}

/** What the board asks before a card enters Review or Done. Reads only; edits to docs, evidence, memory and scratch files do not count. */
export async function deliveryGate(get: (key: string) => Promise<unknown>, cardID: string, sessionID: string, directory: string): Promise<DeliveryGate> {
  const pass = deliveryPass(await get(passKey(cardID)))
  const paths = deliveryState(await get(STATE_PREFIX + sessionID) as any)?.paths ?? []
  if (!paths.length) return { pass, pending: [], reviewed: [] }
  const conventions = loadConventions(directory)
  const pending = paths.filter((path: string) => isVerifiedChange(path, conventions, directory) && !isTemporaryFile(path, conventions, directory))
  // The same file can be written as a relative and as an absolute path.
  const place = (path: string) => { const full = resolve(directory, path); return process.platform === "win32" ? full.toLowerCase() : full }
  const own = new Set((pass?.changed ?? []).map(place))
  return { pass, pending, reviewed: pending.filter((path: string) => own.has(place(path))) }
}

/** What the tool answers: the outcome first, then only what the caller can act on. `checkDelivery` keeps every detail. */
export function deliveryAnswer(result: Awaited<ReturnType<typeof checkDelivery>>, cards: string[] = []) {
  const some = (list: readonly string[], limit = 20) => list.length > limit ? [...list.slice(0, limit), `and ${list.length - limit} more`] : [...list]
  const count = result.failures.length
  const { git, eligible, session, explicit } = result.changeSource
  return JSON.stringify({
    ok: result.ok,
    summary: result.ok ? "Delivery check passed." : `Delivery check refused: ${count} ${count === 1 ? "problem" : "problems"}.`,
    ...(cards.length && { cards }),
    failures: result.failures.map((f) => f.paths ? { ...f, paths: some(f.paths) } : f),
    behaviour: result.behaviour,
    changed: some(eligible),
    // Counts for the checkout: those files need not belong to this delivery.
    changeSource: { session: some(session), explicit: some(explicit), range: git.range ? some(git.range) : null,
      git: { staged: git.staged.length, unstaged: git.dirty.length, partial: git.partial } },
    command: result.command, log: result.log,
    decisions: result.decisions, decisionResolution: result.decisionResolution,
    notes: result.notes,
    root: result.root,
  }, null, 2)
}

export const planningEnabled = (options?: Plugin.Context["options"]) => options?.planning !== false

export const registerPlanning = (ctx: Plugin.Context,
  /** The Done cards of the calling chat's board. Without a board, or when it cannot be read, only the delivered cards are compared. */
  doneCards?: (sessionID: string) => Promise<readonly string[]>) => Effect.gen(function* () {
    let skill: Skill.Info | undefined
    try {
      skill = bundledSkill()
    } catch {
      yield* Effect.logWarning("delivery assurance skill unavailable")
    }
    if (skill) {
      const info = skill
      yield* ctx.skill.transform(editor => editor.add(info))
    }
    // Side effects here must never fail the caller: the tracking hook runs after
    // every tool call and may not surface storage or instruction errors.
    const attempt = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.catchCause(() => Effect.succeed(undefined)))

    // Don't let a successful check overwrite paths added by a concurrent edit hook.
    const stateLock = yield* Semaphore.make(1)
    const readState = (sessionID: string) =>
      attempt(ctx.storage.get(STATE_PREFIX + sessionID).pipe(Effect.map(deliveryState)))

    const sessionDirectory = (sessionID: string) =>
      Effect.gen(function* () {
        const info: any = yield* attempt(ctx.session.get({ sessionID } as any))
        const directory = info?.location?.directory ?? info?.directory
        return typeof directory === "string" && directory.trim() ? directory : ctx.location.directory
      })

    // The reminder asks for `delivery_check`. An agent that may not call it (a companion chat, a reviewer) would only be
    // told to do something it cannot, so it gets none; its paths are still recorded.
    const mayCheck = (sessionID: string, name: unknown) => Effect.gen(function* () {
      const info: any = typeof name === "string" && name ? undefined : yield* attempt(ctx.session.get({ sessionID } as any))
      const id = String(typeof name === "string" && name ? name : info?.agent ?? "")
      const listing: any = yield* attempt(ctx.agent.list())
      const agents: any[] = Array.isArray(listing) ? listing : listing?.data ?? []
      const rules: any[] = agents.find((agent) => agent.id === id)?.permissions ?? []
      const matches = (action: string) => action === "delivery_check" ||
        (action.includes("*") && new RegExp("^" + action.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$").test("delivery_check"))
      return rules.filter((rule) => matches(String(rule?.action ?? "")) && rule.resource === "*").at(-1)?.effect !== "deny"
    })

    const syncReminder = (sessionID: string, count: number) => attempt(
      ctx.session.instructions.entry.remove({ sessionID: sessionID as any, key: OLD_REMINDER_KEY })).pipe(Effect.andThen(count > 0
      ? ctx.session.instructions.entry.put({ sessionID: sessionID as any, key: REMINDER_KEY, value: reminder(count) as any })
      : ctx.session.instructions.entry.remove({ sessionID: sessionID as any, key: REMINDER_KEY })))

    let reminderFailures = 0
    const migration = ctx.options?.planningLegacyState === undefined ? undefined
      : yield* importLegacyState(ctx.storage, ctx.options.planningLegacyState, sessionDirectory, (sessionID, count) =>
        syncReminder(sessionID, count).pipe(
          Effect.asVoid,
          Effect.catchCause(() => Effect.sync(() => { reminderFailures += 1 })),
        ),
      ).pipe(
        Effect.tap((rows) => Effect.logInfo("legacy planning state imported", { rows })),
        Effect.catchCause(() => Effect.succeed(null)),
      )
    const migrationFailed = migration === null
    if (migrationFailed) yield* Effect.logWarning("legacy planning state import failed")
    if (reminderFailures > 0) {
      yield* Effect.logWarning("legacy planning reminders could not be updated; reload with the same transfer file to retry", { rows: reminderFailures })
    }
    const stateUnavailable = {
      content: JSON.stringify({
        ok: false,
        failures: [{ check: "storage", code: "pending-state-unavailable", message: "Kanban could not read or save pending paths. Retry the delivery check." }],
      }),
    }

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
        description: "Check a delivery without a model: the declared check command, the exit status you observed with your own shell and the log file that holds its output, that documentation covers the owned code change (or a specific reason is given), that a code change in a project with memory notes names a durable decision note (or a specific reason there is none), that a delivery for a board card updates the project's main HANDOFF.md (or gives a specific handoffReason) and that its next action names no card that is being delivered or already Done, that every declared durable decision is an active, unedited memory claim in the session's memory root or in the root of a component that owns an eligible changed file, and that this run left no scratch or lease behind under the scratch policy. Changed paths report this session's own edit, write and patch calls, the `changed` paths you pass, and git's staged and unstaged paths read in-process (never by spawning git), plus an optional `changedSince` range. Git staged/unstaged paths are checkout-wide observations and do not prove delivery ownership; session paths, explicit `changed` paths and paths from the explicitly requested range are eligible. The session's own paths are never dropped. A successful status needs a fresh, non-empty log inside the project, and a command that matches the one .opencode/project.json records. The tool never executes a command. Name the board cards it is for in `cards`: the board accepts them into Review or Done only after a pass. Returns JSON: the outcome first, then each failure and the memory root used for each decision.",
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
            if (!state) return stateUnavailable
            const done = doneCards && input.cards?.length ? yield* attempt(Effect.tryPromise(() => doneCards(call.sessionID))) : undefined
            const started = Date.now()
            const result = yield* Effect.tryPromise(() =>
              checkDelivery({ root, changed: state.paths, input, doneCards: done ?? [], session: call.sessionID, agent: call.agent }),
            )
            if (result.ok) {
              const checked = new Map(state.checked)
              const logAt = result.log ? Math.min(started, Date.parse(result.log.modified)) : undefined
              for (const path of result.changeSource.eligible) {
                const at = isVerifiedChange(path, result.conventions, root) ? logAt : started
                if (at !== undefined) checked.set(path, Math.max(checked.get(path) ?? 0, at))
              }
              if (state.paths.length || checked.size) {
                const saved = yield* attempt(ctx.storage.set(STATE_PREFIX + call.sessionID, {
                  ...state, paths: [], checked: [...checked],
                }).pipe(Effect.as(true)))
                if (!saved) return stateUnavailable
              }
              yield* attempt(syncReminder(call.sessionID, 0))
              const cards = [...new Set((input.cards ?? []).map((id) => String(id).trim()).filter(Boolean))].slice(0, 100)
              const text = (value: unknown) => typeof value === "string" ? value.trim().slice(0, 1000) : ""
              const pass: DeliveryPass = {
                at: started, sessionID: call.sessionID, behaviour: text(input.behaviour),
                changed: result.changeSource.eligible.slice(0, 1000), check: result.command?.text ?? "",
                docs: (input.docs ?? []).map(String).slice(0, 40), docsReason: text(input.docsReason),
                decisions: result.decisions.map((entry) => entry.id), decisionsReason: text(input.decisionsReason),
                handoffReason: text(input.handoffReason),
              }
              for (const id of cards) {
                if (!(yield* attempt(ctx.storage.set(passKey(id), pass as any).pipe(Effect.as(true))))) return stateUnavailable
              }
              return { content: deliveryAnswer(result, cards) }
            } else if (state.paths.length > 0) {
              yield* attempt(syncReminder(call.sessionID, state.paths.length))
            }
            return { content: deliveryAnswer(result) }
          }).pipe(stateLock.withPermits(1)) as any,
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
        if (!state) return
        const merged = Array.from(new Set([...state.paths, ...files]))
        yield* attempt(ctx.storage.set(STATE_PREFIX + event.sessionID, { ...state, paths: merged, updated: Date.now() }))
        if (yield* mayCheck(event.sessionID, event.agent)) yield* attempt(syncReminder(event.sessionID, merged.length))
      }).pipe(stateLock.withPermits(1)) as any,
    )

    // Optional commit block, off by default. Registered only when the plugin
    // option asks for it; it never changes the default permission behaviour.
    if (ctx.options?.blockCommit === true) {
      yield* ctx.permission.hook("evaluate", (evaluation: any) =>
        Effect.gen(function* () {
          const resources: string[] = Array.isArray(evaluation?.resources) ? evaluation.resources.map((entry: unknown) => String(entry)) : []
          const state = yield* readState(evaluation.sessionID)
          const paths = migrationFailed || !state ? ["pending state unavailable"] : state.paths
          if (!shouldBlockCommit(true, resources, paths)) return
          evaluation.effect = "deny"
          evaluation.message = migrationFailed ? "The configured legacy planning state could not be imported; verify the export and reload before committing or pushing."
            : !state ? "Kanban could not read pending paths; retry before committing or pushing."
            : `Files changed since the last passing delivery_check (${paths.length}); call delivery_check before committing or pushing.`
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
    yield* Effect.logInfo("delivery assurance instructions", {
      marker: system.includes(PLAN_MARKER),
      length: system.length,
      foundPlan: Boolean(plan),
      buildDeliveryGate: String(build?.system ?? "").includes("Delivery gate"),
      toolCount: tools.length,
      deliveryCheck: Boolean(delivery),
      deliveryCodemode: delivery?.options?.codemode ?? null,
    })
})
