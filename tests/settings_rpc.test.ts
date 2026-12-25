// OpenCode 2.6 migration, plan item K2: GitHub Sync settings run on the server as `KanbanRpc` `settings*` methods.
// The real server plugin runs against a host stand-in (session store, storage, rpc registry). Proves each method's
// success path and every refusal: invalid input, wrong or unknown session, project mismatch, missing directory and
// an oversize backup. It also proves the checkout directory comes only from the server's session record and that a
// refused call writes nothing. Synthetic sessions and a private temporary settings home; no network.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { existsSync, mkdtempSync } from "node:fs"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createRequire } from "node:module"
import { KanbanRpc } from "../src/rpc"
import { agentNames, defineServerPlugin } from "../src/index"
import { emptyBoard, encodeBoard } from "../src/model"
import { accessReason, type AccessCode } from "../src/settings/access"
import { CHECKOUT_UNVERIFIED, settingsHandlers, type Approve } from "../src/settings/handlers"
import { SERVER_CONFIRMED, serverAccess } from "../src/settings/server-access"
import { MAX_BACKUP_BYTES, readConfigFile } from "../src/sync/settings-store"
import { OFF_STATUS } from "../src/sync/status"

const temp = mkdtempSync(join(tmpdir(), "kanban-settings-rpc-"))
const projectDir = join(temp, "project")
const otherDir = join(temp, "other-project")
const home = join(temp, "settings-home")
const file = join(home, "sync.json")
const projectID = "scratch-settings-project"
const otherID = "other-settings-project"

class NotFoundError extends Error { override name = "NotFoundError" }

// The server's own session store. Records are the bare `Session.Info` shape the server plugin receives.
const startedOps: { op: string; input: unknown }[] = []
const sessions: Record<string, unknown> = {
  ses_owner: { id: "ses_owner", projectID, title: "owner | fixture", location: { directory: projectDir } },
  ses_noid: { projectID, title: "no id | fixture", location: { directory: projectDir } },
  ses_wrongid: { id: "ses_someone_else", projectID, location: { directory: projectDir } },
  ses_foreign: { id: "ses_foreign", projectID: otherID, location: { directory: otherDir } },
  ses_nodir: { id: "ses_nodir", projectID, location: {} },
  ses_noproject: { id: "ses_noproject", projectID: "", location: { directory: projectDir } },
  ses_text: "not a session",
  ses_null: null,
  ses_badid: { id: 5, projectID, location: { directory: projectDir } },
  ses_emptyid: { id: "", projectID, location: { directory: projectDir } },
}

const config = (patch: Record<string, unknown> = {}) => ({
  version: 1, boardId: "board-fixture", repo: { id: "123", nameWithOwner: "fake/data" }, branch: "main",
  path: "board.json", mode: "join", intervalMs: 30_000, paused: false, replica: { name: "Settings fixture" }, ...patch,
})
const doc = encodeBoard(emptyBoard())

type Handlers = Record<string, (input: any, rpc: any) => Effect.Effect<any, any>>
type Host = Parameters<ReturnType<typeof defineServerPlugin>["effect"]>[0]
type Outcome = { ok: any } | { failed: { type: string; message: string; data: any } }

async function host(approve?: Approve) {
  let handlers!: Handlers
  let close!: () => void
  let ready!: () => void
  const started = new Promise<void>((resolve) => { ready = resolve })
  const end = new Promise<void>((resolve) => { close = resolve })
  const plugin = defineServerPlugin((() => ({
    status: () => OFF_STATUS, release() {}, now() {}, reload() {},
    info: async () => ({ bound: false, retained: false }), preview: async () => ({ config: null, connected: false }),
    bind: async () => {}, disconnect: async () => {},
  })) as unknown as Parameters<typeof defineServerPlugin>[0], { settings: { paths: { file, home }, ...(approve && { approve }) } })
  const records = new Map<string, unknown>()
  const ctx = {
    options: { planning: false },
    location: { directory: projectDir, project: { id: projectID, directory: projectDir } },
    storage: {
      get: (key: string) => Effect.sync(() => records.get(key)),
      set: (key: string, value: unknown) => Effect.sync(() => { records.set(key, value) }),
    },
    session: {
      create: (input: unknown) => Effect.sync(() => { startedOps.push({ op: "create", input }); return { id: "ses_new", title: (input as { title: string }).title } }),
      prompt: (input: unknown) => Effect.sync(() => { startedOps.push({ op: "prompt", input }) }),
      command: (input: { text: string }) => input.text === "fail" ? Effect.fail(new Error("goal refused")) : Effect.sync(() => { startedOps.push({ op: "command", input }) }),
      get: ({ sessionID }: { sessionID: string }) => sessionID === "ses_throws"
        ? Effect.fail(new NotFoundError("no such session"))
        : Effect.succeed(sessions[sessionID]),
    },
    permission: { assert: () => Effect.void },
    plugin: { list: () => Effect.succeed({ data: [] }) },
    rpc: {
      register: (_definition: unknown, routes: Handlers) => Effect.sync(() => {
        handlers = routes
        return { events: { emit: () => Effect.void } }
      }),
    },
    tool: { transform: () => Effect.void },
    agent: { list: () => Effect.succeed({ data: [{ id: "plan", name: "plan" }, { id: "build" }, { name: "build" }, { id: "  " }, null] }) },
    model: {
      list: () => Effect.succeed({ data: [{ providerID: "anthropic", id: "opus", name: "Opus", variants: [{ id: "default" }, { id: "high" }, { id: "max" }] }, { providerID: "anthropic", id: "old", name: "Old", enabled: false, variants: [] }] }),
      default: () => Effect.succeed({ data: { providerID: "anthropic", id: "opus" } }),
    },
    command: { list: () => Effect.succeed({ data: [{ name: "goal" }, { name: "review" }] }) },
  } as unknown as Host
  const done = Effect.runPromise(Effect.scoped(plugin.effect(ctx).pipe(
    Effect.andThen(Effect.promise(() => { ready(); return end })),
  )))
  await started
  const call = (name: string, input: object): Promise<Outcome> => Effect.runPromise(handlers[name]!(input, {
    error: (type: string, message: string, data: unknown) => ({ type, message, data }),
  }).pipe(Effect.match({ onFailure: (failed) => ({ failed }), onSuccess: (ok) => ({ ok }) })))
  return { call, async close() { close(); await done } }
}

const owner = { sessionID: "ses_owner", projectID }
const ok = (outcome: Outcome) => {
  if (!("ok" in outcome)) throw new Error(`expected success, got ${JSON.stringify(outcome.failed)}`)
  return outcome.ok
}
const failure = (outcome: Outcome) => {
  if (!("failed" in outcome)) throw new Error(`expected a failure, got ${JSON.stringify(outcome.ok)}`)
  return outcome.failed
}

beforeAll(async () => {
  await mkdir(projectDir, { recursive: true })
  await mkdir(otherDir, { recursive: true })
})
afterAll(async () => { await rm(temp, { recursive: true, force: true }) })

test("the Desktop Sync page reads its own project's settings through the registered server routes", async () => {
  const { createHost, findByKey } = createRequire(import.meta.url)("./psychoscript-host.cjs")
  const s = await host()
  const session = { id: owner.sessionID, serverId: "local", directory: projectDir, title: "Fixture" }
  const calls: string[] = []
  const errors: unknown[] = []
  let finish!: () => void
  const completed = new Promise<void>(resolve => { finish = resolve })
  const desktop = createHost({
    root: join(import.meta.dir, "..", "gui"), library: "es2019",
    services: {
      Sessions: { List: () => [session], Routed: () => session },
      Servers: { Endpoint: () => ({ sameMachine: true }) },
      Server: {
        OnEvent: () => undefined,
        async RpcAsync(id: string, method: string, input: object, opts: { directory: string }) {
          if (id !== KanbanRpc.id) return { ok: false, status: 404 }
          try {
            expect(opts.directory).toBe(projectDir)
            if (method !== "syncStatus" && method !== "syncInfo" && method !== "settingsAccess" && method !== "settingsRead") {
              throw Error(`Unexpected settings call: ${method}`)
            }
            const route = KanbanRpc.methods[method]
            const parsed = await route.input["~standard"].validate(JSON.parse(JSON.stringify(input)))
            if (parsed.issues) throw Error(JSON.stringify(parsed.issues))
            const response = ok(await s.call(method, parsed.value))
            const result = await route.output["~standard"].validate(JSON.parse(JSON.stringify(response)))
            if (result.issues) throw Error(JSON.stringify(result.issues))
            calls.push(method)
            if (method === "settingsRead") finish()
            return { ok: true, status: 200, json: { output: result.value } }
          } catch (error) {
            errors.push(error)
            finish()
            throw error
          }
        },
      },
    },
  })
  try {
    await desktop.startWindow()
    const page = desktop.find("AddSettingsPage", "github-sync")
    const draw = () => desktop.render(page, {})
    draw()
    await completed
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(errors).toEqual([])
    expect(calls).toContain("syncInfo")
    expect(calls.filter(name => name.startsWith("settings"))).toEqual(["settingsAccess", "settingsRead"])
    const tree = draw()
    expect(findByKey(tree, "kanban-sync-state").props.title).toBe("Not connected")
    expect(findByKey(tree, "test").props.disabled).toBe(true)
    expect(existsSync(file)).toBe(false)
  } finally {
    desktop.dispose()
    await s.close()
  }
})

describe("settingsAccess reports every ownership outcome as a record", () => {
  test("the chat's own server record for the selected project is the owner", async () => {
    const s = await host()
    try {
      const record = ok(await s.call("settingsAccess", owner))
      expect(record).toEqual({ owner: true, code: "owner", reason: accessReason("owner"), failed: "none", detail: SERVER_CONFIRMED })
      // The in-process lookup is by id, so a record that omits its id is still this chat.
      expect(ok(await s.call("settingsAccess", { sessionID: "ses_noid", projectID })).code).toBe("owner")
    } finally { await s.close() }
  })

  test("each refusal names its code, the failing check and the stated reason", async () => {
    const s = await host()
    const cases: Array<[object, AccessCode, string]> = [
      [{ sessionID: "not-a-session", projectID }, "invalid-session", "sessionID"],
      [{ sessionID: "ses_owner", projectID: "" }, "invalid-project", "projectID"],
      [{ sessionID: "ses_missing", projectID }, "session-refused", "session.get"],
      [{ sessionID: "ses_throws", projectID }, "session-refused", "session.get"],
      [{ sessionID: "ses_null", projectID }, "session-refused", "session.get"],
      [{ sessionID: "ses_text", projectID }, "session-unidentified", "session"],
      [{ sessionID: "ses_badid", projectID }, "session-unidentified", "session.id"],
      [{ sessionID: "ses_emptyid", projectID }, "session-unidentified", "session.id"],
      [{ sessionID: "ses_wrongid", projectID }, "session-mismatch", "session.id"],
      [{ sessionID: "ses_foreign", projectID }, "project-mismatch", "projectMatch"],
      [{ sessionID: "ses_nodir", projectID }, "project-mismatch", "session.location.directory"],
      [{ sessionID: "ses_noproject", projectID }, "project-mismatch", "session.projectID"],
    ]
    try {
      for (const [input, code, failed] of cases) {
        const record = ok(await s.call("settingsAccess", input))
        expect(record).toMatchObject({ owner: false, code, failed, reason: accessReason(code) })
      }
      const thrown = ok(await s.call("settingsAccess", { sessionID: "ses_throws", projectID }))
      expect(thrown.detail).toBe("NotFoundError: this server has no record of the chat")
      const foreign = ok(await s.call("settingsAccess", { sessionID: "ses_foreign", projectID }))
      expect(foreign.detail).toContain(otherID)
    } finally { await s.close() }
  })

  test("a check that starts after the caller went away is cancelled, not answered", async () => {
    const aborted = new AbortController()
    aborted.abort()
    let looked = false
    const record = await serverAccess(owner, aborted.signal, async () => { looked = true; return sessions.ses_owner })
    expect(record).toMatchObject({ owner: false, code: "aborted", failed: "signal" })
    expect(looked).toBe(false)
  })
})

describe("settings writes run on the server only for the owning chat", () => {
  test("write, read, backup and remove succeed for the owner and land in the settings home", async () => {
    const s = await host()
    try {
      expect(ok(await s.call("settingsRead", owner))).toEqual({ projects: [] })
      expect(ok(await s.call("settingsWrite", { ...owner, config: config() }))).toEqual({ saved: true })
      expect((await readConfigFile(file))[projectID]?.boardId).toBe("board-fixture")
      expect(ok(await s.call("settingsRead", owner))).toEqual({ projects: [{ projectID, name: "Settings fixture" }] })
      const { backup } = ok(await s.call("settingsBackup", { ...owner, doc, version: 7 }))
      expect(backup).toMatch(/-v7-[a-f0-9-]{36}\.json$/)
      expect(await readFile(join(home, "backups", backup), "utf8")).toBe(doc)
      expect(ok(await s.call("settingsRemove", owner))).toEqual({ removed: true })
      expect(await readConfigFile(file)).toEqual({})
    } finally {
      await s.close()
      await rm(home, { recursive: true, force: true })
    }
  })

  test("a refused chat gets settings_refused with the code, and nothing is written", async () => {
    const s = await host()
    const refusals: Array<[string, object, AccessCode]> = [
      ["settingsWrite", { sessionID: "ses_foreign", projectID, config: config() }, "project-mismatch"],
      ["settingsWrite", { sessionID: "ses_missing", projectID, config: config() }, "session-refused"],
      ["settingsRead", { sessionID: "ses_wrongid", projectID }, "session-mismatch"],
      ["settingsRemove", { sessionID: "not-a-session", projectID }, "invalid-session"],
      ["settingsBackup", { sessionID: "ses_nodir", projectID, doc, version: 1 }, "project-mismatch"],
      ["settingsCheckout", { sessionID: "ses_foreign", projectID, repository: "fake/data" }, "project-mismatch"],
    ]
    try {
      for (const [method, input, code] of refusals) {
        const failed = failure(await s.call(method, input))
        expect(failed).toEqual({ type: "settings_refused", message: accessReason(code), data: { code } })
      }
      expect(existsSync(home)).toBe(false)
    } finally { await s.close() }
  })

  test("invalid input and an oversize backup are refused with their stated reasons", async () => {
    const s = await host()
    const invalid: Array<[string, object, string]> = [
      ["settingsWrite", { ...owner, config: config({ replica: { id: "injected", name: "Fixture" } }) }, "without supplying a replica ID"],
      ["settingsWrite", { ...owner, config: { boardId: "no-mode" } }, "without supplying a replica ID"],
      ["settingsWrite", { ...owner, config: config({ mode: "update" }) }, "Invalid"],
      ["settingsWrite", { ...owner, config: config({ token: "synthetic" }) }, "Invalid"],
      ["settingsWrite", { ...owner, config: config({ repo: { id: "abc", nameWithOwner: "fake/data" } }) }, "Test the repository connection"],
      ["settingsBackup", { ...owner, doc: "x".repeat(MAX_BACKUP_BYTES + 1), version: 1 }, "too large"],
      ["settingsBackup", { ...owner, doc: "not a board", version: 1 }, "board document"],
    ]
    try {
      for (const [method, input, reason] of invalid) {
        const failed = failure(await s.call(method, input))
        expect(failed.type).toBe("board_error")
        expect(failed.message).toContain(reason)
      }
      expect(existsSync(file)).toBe(false)
    } finally {
      await s.close()
      await rm(home, { recursive: true, force: true })
    }
  })
})

describe("settingsCheckout takes the checkout directory only from the server's session record", () => {
  test("a directory in the request is ignored; the session's own directory reaches the approval", async () => {
    const seen: Array<Parameters<Approve>[0]> = []
    const approve: Approve = async (input) => {
      seen.push(input)
      return { checkout: input.directory, id: "123", nameWithOwner: input.repository }
    }
    const s = await host(approve)
    try {
      const forged = join(temp, "forged-checkout")
      const preview = ok(await s.call("settingsCheckout", { ...owner, repository: "fake/data", directory: forged, prepare: false }))
      expect(preview).toEqual({ checkout: projectDir, id: "123", nameWithOwner: "fake/data" })
      expect(seen).toHaveLength(1)
      expect(seen[0]).toMatchObject({ directory: projectDir, projectID, repository: "fake/data", file, home, prepare: false })
      expect(JSON.stringify(seen[0])).not.toContain("forged-checkout")
      // A session record without a directory is refused before the approval runs.
      const missing = failure(await s.call("settingsCheckout", { sessionID: "ses_nodir", projectID, repository: "fake/data" }))
      expect(missing).toEqual({ type: "settings_refused", message: accessReason("project-mismatch"), data: { code: "project-mismatch" } })
      expect(seen).toHaveLength(1)
      // The reviewed preview and the preparation consent reach the approval unchanged; the directory still does not.
      const expected = { checkout: projectDir, id: "123", nameWithOwner: "fake/data",
        preparation: { projectID, defaultBranch: "main", exclude: true, createBranch: false } }
      ok(await s.call("settingsCheckout", { ...owner, repository: "fake/data", expected, prepare: true, directory: forged }))
      expect(seen).toHaveLength(2)
      expect(seen[1]).toMatchObject({ directory: projectDir, expected, prepare: true })
    } finally { await s.close() }
  })

  test("an owner check that supplies no directory cannot approve a checkout", async () => {
    let approved = false
    const handlers = settingsHandlers(async () => ({ owner: true, code: "owner", reason: accessReason("owner") }),
      { file, home }, async () => { approved = true; return { checkout: "", id: "", nameWithOwner: "" } })
    await expect(handlers.checkout({ ...owner, repository: "fake/data" }, { signal: new AbortController().signal }))
      .rejects.toThrow(CHECKOUT_UNVERIFIED)
    expect(approved).toBe(false)
  })
})

describe("agents lists the server's agent names for a chat of this project (2.6 GUI @mentions)", () => {
  test("names are unique and sorted; a chat of another project is refused", async () => {
    const h = await host()
    try {
      expect(ok(await h.call("agents", { sessionID: "ses_owner" }))).toEqual({ agents: ["build", "plan"] })
      expect(failure(await h.call("agents", { sessionID: "ses_foreign" }))).toMatchObject({ type: "board_error" })
    } finally {
      await h.close()
    }
  })
  test("readBoardFile returns a picked board file's board to a chat of this project only", async () => {
    const h = await host()
    try {
      const file = join(temp, "picked-board.json")
      await writeFile(file, `{"format":"veyra-kanban-board","version":1,"exportedAt":"2026-12-18T00:00:00.000Z","source":{"label":"there"},"board":{"columns":[],"cards":[]}}`)
      const read = ok(await h.call("readBoardFile", { sessionID: "ses_owner", path: file })) as { label: string; doc: string }
      expect(read.label).toBe("there")
      expect(typeof read.doc).toBe("string")
      expect(failure(await h.call("readBoardFile", { sessionID: "ses_foreign", path: file }))).toMatchObject({ type: "board_error" })
      expect(failure(await h.call("readBoardFile", { sessionID: "ses_owner", path: "board.json" }))).toMatchObject({ type: "board_error", message: "Choose a board file to import." })
    } finally {
      await h.close()
    }
  })
  test("sessionChoices lists primary agents, enabled models with their efforts (not the host's default), the default model and the goal command", async () => {
    const h = await host()
    try {
      expect(ok(await h.call("sessionChoices", { sessionID: "ses_owner" }))).toEqual({
        agents: [{ id: "plan", name: "plan", description: "", model: null }, { id: "build", name: "build", description: "", model: null }],
        models: [{ providerID: "anthropic", id: "opus", name: "Opus", variants: ["high", "max"] }],
        defaultModel: { providerID: "anthropic", id: "opus" },
        goal: true,
      })
      expect(failure(await h.call("sessionChoices", { sessionID: "ses_foreign" }))).toMatchObject({ type: "board_error" })
    } finally {
      await h.close()
    }
  })
  test("startSession creates the chat in the caller's directory and sends the prompt or the goal", async () => {
    const h = await host()
    try {
      startedOps.length = 0
      expect(ok(await h.call("startSession", { sessionID: "ses_owner", title: "Write the spec", text: "Do it", goal: false, agent: "build", model: { providerID: "anthropic", id: "opus", variant: "high" } }))).toEqual({ sessionID: "ses_new" })
      expect(startedOps).toEqual([
        { op: "create", input: { title: "Write the spec", location: { directory: projectDir }, agent: "build", model: { providerID: "anthropic", id: "opus", variant: "high" } } },
        { op: "prompt", input: { sessionID: "ses_new", text: "Do it" } },
      ])
      startedOps.length = 0
      expect(ok(await h.call("startSession", { sessionID: "ses_owner", title: "T", text: "goal text", goal: true }))).toEqual({ sessionID: "ses_new" })
      expect(startedOps.at(-1)).toEqual({ op: "command", input: { sessionID: "ses_new", name: "goal", text: "goal text" } })
      expect(ok(await h.call("startSession", { sessionID: "ses_owner", title: "T", text: "fail", goal: true }))).toEqual({ sessionID: "ses_new", goalError: "goal refused" })
      startedOps.length = 0
      expect(failure(await h.call("startSession", { sessionID: "ses_foreign", title: "T", text: "x", goal: false }))).toMatchObject({ type: "board_error" })
      // Nothing starts for another project's chat.
      expect(startedOps).toEqual([])
    } finally {
      await h.close()
    }
  })
  test("targetChoices and targetStart work in the project the call's location serves, with a prompt or a goal", async () => {
    const h = await host()
    try {
      // No chat of the board's project is involved: another node or project has none of this board's chats.
      expect(ok(await h.call("targetChoices", {}))).toEqual({
        agents: [{ id: "plan", name: "plan", description: "", model: null }, { id: "build", name: "build", description: "", model: null }],
        models: [{ providerID: "anthropic", id: "opus", name: "Opus", variants: ["high", "max"] }],
        defaultModel: { providerID: "anthropic", id: "opus" },
        goal: true,
      })
      startedOps.length = 0
      expect(ok(await h.call("targetStart", { title: "Write the spec", text: "Do it", agent: "build" }))).toEqual({ sessionID: "ses_new" })
      expect(startedOps).toEqual([
        { op: "create", input: { title: "Write the spec", location: { directory: projectDir }, agent: "build" } },
        { op: "prompt", input: { sessionID: "ses_new", text: "Do it" } },
      ])
      // A goal there is the text the window sends (owner report, 2026-12-21); a refused one is reported, not dropped.
      startedOps.length = 0
      expect(ok(await h.call("targetStart", { title: "T", text: "Ship it", goal: true }))).toEqual({ sessionID: "ses_new" })
      expect(startedOps.at(-1)).toEqual({ op: "command", input: { sessionID: "ses_new", name: "goal", text: "Ship it" } })
      expect(ok(await h.call("targetStart", { title: "T", text: "fail", goal: true }))).toEqual({ sessionID: "ses_new", goalError: "goal refused" })
    } finally {
      await h.close()
    }
  })
  test("agentNames accepts a list or { data }, prefers name over id and drops blanks", () => {
    expect(agentNames([{ id: "b" }, { name: "a", id: "x" }])).toEqual(["a", "b"])
    expect(agentNames({ data: [{ id: "only" }] })).toEqual(["only"])
    expect(agentNames(undefined)).toEqual([])
  })
})
