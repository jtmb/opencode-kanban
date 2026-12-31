// Project-config registration harness: the real server plugin, a scratch project under artifacts/temp, and the
// plugin's own host stand-in. Proves that a chat in the bound project works (board and diagnostic), that a chat in
// another project is still refused with the actionable message, and that the refusal happens before any store write.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { defineServerPlugin } from "../src/index"
import { OFF_STATUS } from "../src/sync/status"

const temp = fileURLToPath(new URL("../../../artifacts/temp/kanban-registration/", import.meta.url))
const projectDir = join(temp, "project")
const otherDir = join(temp, "other-project")
const projectID = "scratch-kanban-project"
const otherID = "other-project"

const root = fileURLToPath(new URL("../", import.meta.url))
const orchestration = fileURLToPath(new URL("../../orchestration-plugin/", import.meta.url))
const posix = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "")

type Handlers = Record<string, (input: any, rpc: any) => Effect.Effect<any, any>>
type Host = Parameters<ReturnType<typeof defineServerPlugin>["effect"]>[0]

const sessions: Record<string, any> = {
  ses_local: { projectID, title: "local | fixture", location: { directory: projectDir } },
  ses_foreign: { projectID: otherID, title: "foreign | fixture", location: { directory: otherDir } },
  // The host can hold two project rows for one directory. This chat carries the other id, same directory.
  ses_duplicate: { projectID: "chat-duplicate-id", title: "duplicate | fixture", location: { directory: projectDir } },
}

/** What the host would report for each location: the scratch project has both entries, the other project none. */
const listings: Record<string, unknown> = {
  [projectDir]: [
    { id: "opencode-kanban", source: { type: "local", path: root } },
    { id: "orchestration-plugin", source: { type: "local", path: orchestration } },
  ],
  [otherDir]: [],
}

async function host(bind: { id: string; directory: string }) {
  const records = new Map<string, unknown>()
  const writes: string[] = []
  let handlers!: Handlers
  let close!: () => void
  let ready!: () => void
  const started = new Promise<void>((resolve) => { ready = resolve })
  const end = new Promise<void>((resolve) => { close = resolve })
  const plugin = defineServerPlugin((() => ({
    status: () => OFF_STATUS, release() {}, now() {}, reload() {},
    info: async () => ({}), preview: async () => ({ config: null, connected: false }),
    bind: async () => {}, disconnect: async () => {},
  })) as unknown as Parameters<typeof defineServerPlugin>[0])
  const ctx = {
    options: { planning: false },
    location: { directory: bind.directory, project: { id: bind.id, directory: bind.directory } },
    storage: {
      get: (key: string) => Effect.sync(() => records.get(key)),
      set: (key: string, value: unknown) => Effect.sync(() => { writes.push(key); records.set(key, value) }),
    },
    session: { get: ({ sessionID }: { sessionID: string }) => Effect.succeed(sessions[sessionID]) },
    permission: { assert: () => Effect.void },
    plugin: { list: ({ location }: { location: { directory: string } }) => Effect.succeed({ data: listings[location.directory] ?? [] }) },
    rpc: {
      register: (_definition: unknown, routes: Handlers) => Effect.sync(() => {
        handlers = routes
        return { events: { emit: () => Effect.void } }
      }),
    },
    tool: { transform: () => Effect.void },
  } as unknown as Host
  const done = Effect.runPromise(Effect.scoped(plugin.effect(ctx).pipe(
    Effect.andThen(Effect.promise(() => { ready(); return end })),
  )))
  await started
  return {
    records, writes,
    rpc: (name: string, input: object = {}) => Effect.runPromise(handlers[name]!({ sessionID: "ses_local", ...input }, {
      error: (_kind: string, message: string) => new Error(message),
    })),
    async close() { close(); await done },
  }
}

beforeAll(async () => {
  await rm(temp, { recursive: true, force: true })
  await mkdir(projectDir, { recursive: true })
  await mkdir(otherDir, { recursive: true })
  await writeFile(join(projectDir, "opencode.jsonc"), JSON.stringify({
    plugins: [{ package: posix(root) }, { package: posix(orchestration) }],
  }, null, 2))
  await writeFile(join(otherDir, "README.md"), "a separate project\n")
})

afterAll(async () => { await rm(temp, { recursive: true, force: true }) })

describe("a project-config registration binds that project's chats", () => {
  test("the board and the diagnostic work for a chat in the registered project", async () => {
    const s = await host({ id: projectID, directory: projectDir })
    try {
      expect(await s.rpc("read", { sessionID: "ses_local" })).toEqual({ projectID, doc: null })
      await s.rpc("mutate", {
        sessionID: "ses_local",
        op: { version: 0, actor: "me", change: { kind: "create", input: { title: "Registered card" } } },
      })
      const read = await s.rpc("read", { sessionID: "ses_local" })
      expect(read.projectID).toBe(projectID)
      expect(read.doc).toContain("Registered card")
      const report = await s.rpc("diagnose", { sessionID: "ses_local" })
      expect(report.match).toBe(true)
      expect(report.matched).toBe("project id")
      expect(report.failed).toEqual([])
      expect(report.chat).toEqual({ projectID, directory: posix(projectDir) })
      expect(report.plugin).toEqual({ projectID, directory: posix(projectDir) })
      expect(report.registration.status).toBe("present")
      expect(report.report).toContain("matched: project id — same project id and directory")
      expect(existsSync(join(projectDir, "opencode.jsonc"))).toBe(true)
      const config = JSON.parse(await Bun.file(join(projectDir, "opencode.jsonc")).text())
      expect(config.plugins.map((entry: { package: string }) => entry.package)).toEqual([posix(root), posix(orchestration)])
    } finally { await s.close() }
  })

  test("a cross-project chat is refused with the exact entries and target file, and the store stays untouched", async () => {
    const s = await host({ id: projectID, directory: projectDir })
    const started = s.writes.length // the start notes which project ID this folder has
    try {
      // Negative control: without the guard this read would return the other project's board (and create its key).
      // The assertion is on the refusal and on the absence of `board.other-project`, so deleting the guard fails here.
      const error = await s.rpc("read", { sessionID: "ses_foreign" }).catch((value: Error) => value)
      expect(error).toBeInstanceOf(Error)
      const text = (error as Error).message
      expect(text).toContain("does not belong to the RPC destination project")
      expect(text).toContain('project "other-project"')
      expect(text).toContain('project "project"')
      expect(text).toContain(`${posix(otherDir)}/opencode.jsonc`)
      expect(text).toContain(`{ "package": "${posix(root)}" }`)
      expect(text).toContain(`{ "package": "${posix(orchestration)}" }`)
      expect(text).toContain("reload OpenCode")
      expect(text).not.toContain("Reopen this chat")
      expect(s.records.has(`board.${otherID}`)).toBe(false)
      expect(s.writes.slice(started)).toEqual([])

      await expect(s.rpc("mutate", {
        sessionID: "ses_foreign",
        op: { version: 0, actor: "me", change: { kind: "create", input: { title: "Leak" } } },
      })).rejects.toThrow("does not belong")
      expect(s.writes.slice(started)).toEqual([])

      // The diagnostic is the one call that answers for a cross-project chat: it reports the exact failed fields.
      const report = await s.rpc("diagnose", { sessionID: "ses_foreign" })
      expect(report.match).toBe(false)
      expect(report.matched).toBe("none")
      expect(report.failed).toEqual(["projectKey", "directory"])
      expect(report.chat).toEqual({ projectID: "other-project", directory: posix(otherDir) })
      expect(report.plugin).toEqual({ projectID, directory: posix(projectDir) })
      expect(report.registration.status).toBe("missing")
      expect(report.registration.found).toEqual([])
      expect(report.report).toContain('failed:  project key and directory — chat "other-project"')
      expect(report.report).not.toMatch(/token|secret|password/i)
    } finally { await s.close() }
  })

  test("two project ids for one canonical directory load the board and keep separate board keys", async () => {
    const s = await host({ id: projectID, directory: projectDir })
    try {
      // The chat's id is not the instance's id; the canonical directory is the same, so the board must load.
      const first = await s.rpc("read", { sessionID: "ses_duplicate" })
      expect(first).toEqual({ projectID: "chat-duplicate-id", doc: null })
      await s.rpc("mutate", {
        sessionID: "ses_duplicate",
        op: { version: 0, actor: "me", change: { kind: "create", input: { title: "Chat id card" } } },
      })
      // The write is filed under the chat's verified key, never the instance's.
      expect(s.records.has("board.chat-duplicate-id")).toBe(true)
      expect(s.records.has(`board.${projectID}`)).toBe(false)
      expect(await s.rpc("read", { sessionID: "ses_duplicate" })).toMatchObject({ projectID: "chat-duplicate-id" })
      // A chat that carries the instance's id reads its own key and cannot see the first id's card.
      expect(await s.rpc("read", { sessionID: "ses_local" })).toEqual({ projectID, doc: null })

      const report = await s.rpc("diagnose", { sessionID: "ses_duplicate" })
      expect(report.match).toBe(true)
      expect(report.matched).toBe("directory")
      expect(report.failed).toEqual([])
      expect(report.chat).toEqual({ projectID: "chat-duplicate-id", directory: posix(projectDir) })
      expect(report.plugin).toEqual({ projectID, directory: posix(projectDir) })
      expect(report.report).toContain("matched: directory — same canonical directory, different project id")
      expect(report.registration.status).toBe("present")
    } finally { await s.close() }
  })
})
