/**
 * Integration fixture: the real repository snapshot and checkpoint coordinator,
 * driven by the real Board server service over an in-memory KV, inside a real
 * temporary Git repository.
 *
 * Nothing here wires the plugin at runtime: the checkpoint is started explicitly,
 * does nothing until an explicit notification, and only its own `write` reaches
 * `.kanban/`. No settings file, Git commit or push is involved.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync, spawnSync } from "node:child_process"
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { createCard, defaultEnv } from "../src/board"
import { checkoutApproval } from "../src/settings/checkout-approval"
import { defineServerPlugin } from "../src/index"
import { decodeBoard, emptyBoard, type Board } from "../src/model"
import { serverBoard, type BoardChanged } from "../src/server-board"

// Each test runs several real git commands against a scratch repository (about 1 s each alone, 18 tests in 20 s).
// Under the full `bun run verify` run, with other git-heavy files in parallel, they passed bun's 5 s default and the
// timed-out test's cleanup then removed a repository the next test was still using (2026-12-19, 8 failures, all
// passing alone). The same fix as plugins/swarm/src/move/folder.test.ts.
setDefaultTimeout(30_000)
import {
  applyRemote, read as readStore, readConfig, setConfig, write as writeStore,
  type ServerStore, type StoredBoard,
} from "../src/server-store"
import { bindingKey } from "../src/sync/config"
import { createGitHubTransport } from "../src/sync/github"
import { projectBoard } from "../src/sync/projection"
import {
  CheckpointError, startRepoLocalCheckpoint,
  type CheckpointDiagnostic, type CheckpointScheduler,
} from "../src/sync/repo-local-checkpoint"
import { boardFileName, openRepoLocal, RepoLocalError } from "../src/sync/repo-local"
import {
  MAX_REPO_LOCAL_SETTINGS_BYTES, readRepoLocalSettings, REPO_LOCAL_SETTINGS_FILE,
  resolveRepoLocalRemote, startRepoLocalRuntime, type RepoLocalDiagnostic,
} from "../src/sync/repo-local-runtime"
import { KANBAN_DATA_BRANCH } from "../src/sync/repo-local-remote"
import { OFF_STATUS } from "../src/sync/status"

const PROJECT = "project-a"
const OTHER = "project-b"
const IGNORE = ".kanban/\n"

const created: string[] = []
afterEach(async () => {
  await Promise.all(created.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function temp(prefix = "kanban-repo-wiring-") {
  const root = await mkdtemp(path.join(tmpdir(), prefix))
  created.push(root)
  return root
}

/** A real temporary Git repository, optionally ignoring `.kanban/`. */
async function repo({ ignore = IGNORE }: { ignore?: string | null } = {}) {
  const root = await temp()
  execFileSync("git", ["init", "-q"], { cwd: root, stdio: "ignore", windowsHide: true })
  if (ignore !== null) await writeFile(path.join(root, ".gitignore"), ignore)
  return root
}

const gitOutput = (root: string, ...args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true }).trim()

async function errorCode(run: () => Promise<unknown>) {
  try {
    await run()
  } catch (error) {
    if (error instanceof RepoLocalError) return error.code
    throw error
  }
  return undefined
}

/** The same save/load shape the host KV provides, kept entirely in memory. */
function memoryStore() {
  const entries = new Map<string, StoredBoard>()
  const store: ServerStore = {
    get: async (key) => entries.get(key),
    set: async (key, value) => { entries.set(key, value) },
  }
  return { entries, store }
}

/** The board as it actually sits on disk, read without the snapshot helper. */
async function savedBoard(file: string): Promise<Board> {
  const decoded = decodeBoard(await readFile(file, "utf8"))
  if (decoded.error) throw new Error(decoded.error)
  return decoded.board
}

/** A manual clock so a retry can never wait on a real timer. */
class FakeScheduler implements CheckpointScheduler {
  time = 0
  private nextId = 0
  private timers = new Map<number, { at: number; callback: () => void }>()

  now() { return this.time }

  setTimeout(callback: () => void, ms: number) {
    const id = ++this.nextId
    this.timers.set(id, { at: this.time + ms, callback })
    return id
  }

  clearTimeout(handle: unknown) { this.timers.delete(handle as number) }

  get pending() { return this.timers.size }

  advance(ms: number) {
    this.time += ms
    for (const [id, timer] of [...this.timers]) {
      if (timer.at > this.time) continue
      this.timers.delete(id)
      timer.callback()
    }
  }
}

describe("repository checkpoint wiring", () => {
  test("checkpoints saved cards, an edit, a deletion and a remote revision into the ignored .kanban file", async () => {
    const root = await repo()
    const gitConfigBefore = await readFile(path.join(root, ".git", "config"), "utf8")
    const snapshot = await openRepoLocal({ cwd: root, boardKey: PROJECT })
    expect(snapshot.file).toBe(path.join(snapshot.directory, boardFileName(PROJECT)))

    const { entries, store } = memoryStore()
    const changes: BoardChanged[] = []
    const api = serverBoard(store, async (event) => { changes.push(event) })
    const identity = { projectID: PROJECT, actor: "fixture" }

    // Saved parent and subtask through the actual Board server service.
    await api.mutate(identity, { kind: "create", input: { title: "Parent task" } }, 0)
    const parentID = (await api.get(PROJECT)).cards[0]!.id
    await api.mutate(identity, { kind: "create", input: { title: "Subtask", issueType: "subtask", parentId: parentID } }, 1)
    const subtaskID = (await api.get(PROJECT)).cards.find((card) => card.parentId === parentID)!.id

    const scheduler = new FakeScheduler()
    const diagnostics: CheckpointDiagnostic[] = []
    const writes: Board[] = []
    const checkpoint = startRepoLocalCheckpoint({
      project: PROJECT,
      snapshot: {
        // The only writer of `.kanban/` is the checkpoint; this records each call.
        write: async (board) => {
          writes.push(board)
          return snapshot.write(board)
        },
      },
      // Real server-store read: the committed board and its revision.
      read: async ({ project, revision }) => {
        const current = await readStore(store, project)
        if (!current) throw new Error("The fixture server board is missing.")
        return { project, revision: current.version, board: current.board }
      },
      scheduler,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    })

    try {
      // Explicit opt-in: starting the checkpoint reads and writes nothing.
      await checkpoint.idle()
      expect(await snapshot.read()).toEqual({ state: "absent" })
      expect(await readdir(root)).not.toContain(".kanban")

      // The saved parent + subtask appear in the actual file.
      expect(checkpoint.notify({ project: PROJECT, revision: 2 })).toEqual({ accepted: true, revision: 2 })
      await checkpoint.idle()
      let saved = await savedBoard(snapshot.file)
      expect(saved.cards.map(({ title, parentId, issueType }) => ({ title, parentId, issueType }))).toEqual([
        { title: "Parent task", parentId: null, issueType: "task" },
        { title: "Subtask", parentId: parentID, issueType: "subtask" },
      ])

      // A later edit appears too, without a direct file write.
      await api.mutate(identity, { kind: "update", id: subtaskID, patch: { title: "Subtask edited" } }, 2)
      expect(checkpoint.notify({ project: PROJECT, revision: 3 })).toEqual({ accepted: true, revision: 3 })
      await checkpoint.idle()
      saved = await savedBoard(snapshot.file)
      expect(saved.cards.find((card) => card.id === subtaskID)?.title).toBe("Subtask edited")
      expect(saved.cards.find((card) => card.id === parentID)?.title).toBe("Parent task")

      // A later deletion: deleting the parent unparents its subtask.
      await api.mutate(identity, { kind: "delete", id: parentID }, 3)
      expect(checkpoint.notify({ project: PROJECT, revision: 4 })).toEqual({ accepted: true, revision: 4 })
      await checkpoint.idle()
      saved = await savedBoard(snapshot.file)
      expect(saved.cards.map(({ id, parentId }) => ({ id, parentId }))).toEqual([{ id: subtaskID, parentId: null }])

      // A remote-applied revision through the real binding and applyRemote path.
      const HEAD_ONE = "a".repeat(40)
      const HEAD_TWO = "b".repeat(40)
      const syncConfig = {
        version: 1 as const, boardId: "board-fixture", repo: { id: "123", nameWithOwner: "fixture/repo" },
        branch: "main", path: "board.json", intervalMs: 30_000 as const, paused: false, mode: "seed" as const,
        replica: { name: "Fixture" },
      }
      const installation = async ({ name }: { name: string }) => ({
        version: 1 as const, replicaId: "fixture-replica", name, createdAt: "2026-01-01T00:00:00.000Z",
      })
      const beforeBinding = (await readStore(store, PROJECT))!
      await setConfig(store, PROJECT, syncConfig, {
        expectedVersion: beforeBinding.version,
        seed: { head: HEAD_ONE, board: projectBoard(beforeBinding.board).board },
      }, installation)
      const bound = (await readConfig(store, PROJECT))!
      const shared = projectBoard((await readStore(store, PROJECT))!.board).board
      shared.cards[0] = { ...shared.cards[0]!, title: "Remote revision" }
      const applied = await applyRemote(store, PROJECT, {
        binding: bindingKey(bound), expectedHead: HEAD_ONE, head: HEAD_TWO, board: shared,
      })
      expect(applied?.changed).toBe(true)
      expect(checkpoint.notify({ project: PROJECT, revision: applied!.version, origin: "remote" }))
        .toEqual({ accepted: true, revision: applied!.version })
      await checkpoint.idle()
      saved = await savedBoard(snapshot.file)
      expect(saved.cards.map((card) => card.title)).toEqual(["Remote revision"])

      // Another project's notification is refused and cannot alter this file.
      const beforeForeign = await readFile(snapshot.file, "utf8")
      await api.mutate({ projectID: OTHER, actor: "fixture" }, { kind: "create", input: { title: "Other project" } }, 0)
      expect(() => checkpoint.notify({ project: OTHER, revision: 1 })).toThrow(CheckpointError)
      await checkpoint.idle()
      expect(await readFile(snapshot.file, "utf8")).toBe(beforeForeign)
      expect(checkpoint.status()).toMatchObject({
        project: PROJECT, latest: applied!.version, written: applied!.version, state: "idle", attempt: 0,
      })

      // One checkpoint write per revision, no duplicate or temporary file.
      expect(writes).toHaveLength(4)
      expect(diagnostics.filter((diagnostic) => diagnostic.code === "checkpointed")).toHaveLength(4)
      expect(scheduler.pending).toBe(0)
      expect((await readdir(snapshot.directory)).filter((name) => name.endsWith(".tmp"))).toEqual([])

      // No live Git or settings side effect: no commit, no remote, no config edit.
      expect(await readFile(path.join(root, ".git", "config"), "utf8")).toBe(gitConfigBefore)
      expect(gitOutput(root, "rev-list", "--all", "--count")).toBe("0")
      expect(gitOutput(root, "remote")).toBe("")
      expect(gitOutput(root, "status", "--porcelain")).not.toContain(".kanban")
      expect(gitOutput(root, "status", "--porcelain", "--ignored")).toContain(".kanban/")
      expect(spawnSync("git", ["check-ignore", "-q", "--", path.relative(root, snapshot.file)], { cwd: root }).status).toBe(0)
      expect(await readFile(path.join(root, ".gitignore"), "utf8")).toBe(IGNORE)
      expect((await readdir(root)).sort()).toEqual([".git", ".gitignore", ".kanban"])
      expect([...entries.keys()].sort()).toEqual(["board.project-a", "board.project-b"])
      expect(changes.filter((change) => change.projectID === PROJECT).map((change) => change.version)).toEqual([1, 2, 3, 4])
    } finally {
      await checkpoint.close()
    }
  })

  test("refuses a repository without an ignore rule and creates no .kanban file", async () => {
    for (const ignore of [null, "other/\n"]) {
      const root = await repo({ ignore })
      const excludeBefore = await readFile(path.join(root, ".git", "info", "exclude"), "utf8")
      expect(await errorCode(() => openRepoLocal({ cwd: root, boardKey: PROJECT }))).toBe("not_ignored")
      expect(await readdir(root)).not.toContain(".kanban")
      // The module never edits an ignore or exclude file to make itself work.
      if (ignore !== null) expect(await readFile(path.join(root, ".gitignore"), "utf8")).toBe(ignore)
      expect(await readFile(path.join(root, ".git", "info", "exclude"), "utf8")).toBe(excludeBefore)
      expect(gitOutput(root, "status", "--porcelain")).not.toContain(".kanban")
    }
  })
})

/** Resolve once a checkpoint write is observable; the runtime writes asynchronously. */
async function waitFor<T>(check: () => Promise<T | undefined>, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error("Timed out waiting for the repository checkpoint.")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function boardAt(file: string): Promise<Board> {
  const decoded = decodeBoard(await readFile(file, "utf8"))
  if (decoded.error) throw new Error(decoded.error)
  return decoded.board
}

/** Polling tolerates the file not existing yet; a final assertion still reads strictly. */
async function pollBoard(file: string): Promise<Board | undefined> {
  try {
    return await boardAt(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return undefined
    throw error
  }
}

type RpcHandlers = Record<string, (input: any, rpc: any) => Effect.Effect<any, any>>
type Host = Parameters<ReturnType<typeof defineServerPlugin>["effect"]>[0]

/** The real server plugin over an in-memory KV. Sync is inert and only records its changed callback. */
async function runtimeHost(options: { directory: string; projectID: string; entries?: Map<string, StoredBoard> }) {
  const records = options.entries ?? new Map<string, StoredBoard>()
  const callbacks: { changed?: (version: number) => void } = {}
  let handlers: RpcHandlers = {}
  let close!: () => void
  let ready!: () => void
  const started = new Promise<void>((resolve) => { ready = resolve })
  const end = new Promise<void>((resolve) => { close = resolve })
  const plugin = defineServerPlugin(((_project: string, _store: unknown, hooked: { changed: (version: number) => void }) => {
    callbacks.changed = hooked.changed
    return {
      status: () => OFF_STATUS, now() {}, reload() {}, release() {},
      info: async () => ({}), preview: async () => ({ config: null, connected: false }),
      bind: async () => {}, disconnect: async () => {},
    }
  }) as unknown as Parameters<typeof defineServerPlugin>[0])
  const ctx = {
    options: { planning: false },
    location: { directory: options.directory, project: { id: options.projectID, directory: options.directory } },
    storage: {
      get: (key: string) => Effect.sync(() => records.get(key)),
      set: (key: string, value: unknown) => Effect.sync(() => { records.set(key, value as StoredBoard) }),
    },
    session: { get: ({ sessionID }: { sessionID: string }) => Effect.succeed({
      projectID: options.projectID, title: `${sessionID} | fixture`, location: { directory: options.directory },
    }) },
    permission: { assert: () => Effect.void },
    plugin: { list: () => Effect.succeed({ data: [] }) },
    rpc: { register: (_definition: unknown, routes: RpcHandlers) => Effect.sync(() => {
      handlers = routes
      return { events: { emit: () => Effect.void } }
    }) },
    tool: { transform: () => Effect.void },
  } as unknown as Host
  const done = Effect.runPromise(Effect.scoped(plugin.effect(ctx).pipe(
    Effect.andThen(Effect.promise(() => { ready(); return end })),
  )))
  await started
  return {
    records, callbacks,
    rpc: (name: string, input: object = {}) => Effect.runPromise(handlers[name]!({ sessionID: "ses_local", ...input }, {
      error: (_kind: string, message: string) => new Error(message),
    })),
    async close() { close(); await done },
  }
}

describe("plugin runtime wiring", () => {
  test("hydrates from the saved board, never adopts the repository file, and follows GUI, tool and remote revisions", async () => {
    const root = await repo()
    const home = await temp("kanban-repo-home-")
    const previous = process.env.OPENCODE_KANBAN_HOME
    process.env.OPENCODE_KANBAN_HOME = home
    try {
      await writeFile(path.join(home, REPO_LOCAL_SETTINGS_FILE), JSON.stringify({
        version: 1, projects: { [PROJECT]: { checkout: root } },
      }))
      const snapshot = await openRepoLocal({ cwd: root, boardKey: PROJECT })
      const repositoryOnly = createCard(emptyBoard(), { title: "Repository card" }, defaultEnv("fixture")).board
      await snapshot.write(repositoryOnly)

      const { entries, store } = memoryStore()
      const saved = createCard(emptyBoard(), { title: "Saved card" }, defaultEnv("fixture")).board
      await writeStore(store, PROJECT, saved, 0)

      const host = await runtimeHost({ directory: root, projectID: PROJECT, entries })
      try {
        // Startup hydration replaces the repository copy with the saved board.
        await waitFor(async () => (await pollBoard(snapshot.file))?.cards.some((card) => card.title === "Saved card") || undefined)
        expect((await boardAt(snapshot.file)).cards.map((card) => card.title)).toEqual(["Saved card"])

        // A GUI/tool mutation is a committed Board version event.
        await host.rpc("mutate", {
          op: { version: 1, actor: "me", change: { kind: "create", input: { title: "Tool card" } } },
        })
        await waitFor(async () => (await pollBoard(snapshot.file))?.cards.some((card) => card.title === "Tool card") || undefined)

        // A remote apply reaches the runtime through the same changed callback.
        const current = (await readStore(store, PROJECT))!
        const remote = createCard(current.board, { title: "Remote card" }, defaultEnv("fixture")).board
        await writeStore(store, PROJECT, remote, current.version)
        host.callbacks.changed!(current.version + 1)
        await waitFor(async () => (await pollBoard(snapshot.file))?.cards.some((card) => card.title === "Remote card") || undefined)

        // Disposal: a later revision cannot write after the plugin scope closes.
        const beforeClose = await readFile(snapshot.file, "utf8")
        await host.close()
        const after = (await readStore(store, PROJECT))!
        await writeStore(store, PROJECT, createCard(after.board, { title: "Late card" }, defaultEnv("fixture")).board, after.version)
        host.callbacks.changed!(after.version + 1)
        expect(await readFile(snapshot.file, "utf8")).toBe(beforeClose)
      } finally {
        await host.close()
      }
      expect(gitOutput(root, "rev-list", "--all", "--count")).toBe("0")
      expect(gitOutput(root, "status", "--porcelain")).not.toContain(".kanban")
    } finally {
      if (previous === undefined) delete process.env.OPENCODE_KANBAN_HOME
      else process.env.OPENCODE_KANBAN_HOME = previous
    }
  })
})

describe("owner approval and the checkpoint runtime", () => {
  test("is inert when the entry is absent, invalid, oversized or names another checkout", async () => {
    const root = await repo()
    const home = await temp("kanban-repo-approval-")
    const file = path.join(home, REPO_LOCAL_SETTINGS_FILE)
    const diagnostics: RepoLocalDiagnostic[] = []
    const { store } = memoryStore()
    const start = () => startRepoLocalRuntime({
      project: PROJECT, store, checkout: root, file, onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    })

    expect(await readRepoLocalSettings(file)).toEqual({ state: "absent" })
    let handle = await start()
    expect(handle.approved).toBe(false)
    expect(handle.notifyCommitted(1)).toBe(false)
    await handle.release()

    for (const [text, reason] of [
      [JSON.stringify({ version: 1, projects: { [PROJECT]: { checkout: "relative" } } }), "schema"],
      [JSON.stringify({ version: 1, extra: true, projects: {} }), "schema"],
      [JSON.stringify({ version: 1, projects: { [PROJECT]: { checkout: root, extra: 1 } } }), "schema"],
      ["x".repeat(MAX_REPO_LOCAL_SETTINGS_BYTES + 1), "too_large"],
    ] as const) {
      await writeFile(file, text)
      expect(await readRepoLocalSettings(file)).toMatchObject({ state: "invalid", reason })
      handle = await start()
      expect(handle.approved).toBe(false)
      await handle.release()
    }
    expect(diagnostics.at(-1)?.code).toBe("settings_invalid")

    await writeFile(file, JSON.stringify({ version: 1, projects: { [PROJECT]: { checkout: path.join(root, "..") } } }))
    handle = await start()
    expect(handle.approved).toBe(false)
    expect(diagnostics.at(-1)?.code).toBe("checkout_mismatch")
    await handle.release()

    // A changed approval applies on restart, never by redirecting the writer.
    await writeFile(file, JSON.stringify({ version: 1, projects: { [PROJECT]: { checkout: root } } }))
    const approved = await start()
    expect(approved.approved).toBe(true)
    const elsewhere = await repo()
    await writeFile(file, JSON.stringify({ version: 1, projects: { [PROJECT]: { checkout: elsewhere } } }))
    const foreign = await startRepoLocalRuntime({
      project: PROJECT, store, checkout: elsewhere, file, onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    })
    expect(foreign.approved).toBe(false)
    expect(diagnostics.at(-1)?.code).toBe("checkout_mismatch")
    expect(diagnostics.at(-1)?.message).toContain("restart")
    await foreign.release()
    await approved.release()
    expect(await readdir(root)).not.toContain(".kanban")
  })

  test("reads the owner file through a verified bounded handle", async () => {
    const home = await temp("kanban-repo-settings-")
    const file = path.join(home, REPO_LOCAL_SETTINGS_FILE)
    const checkout = path.resolve("/approved/checkout")
    const base = JSON.stringify({ version: 1, projects: { [PROJECT]: { checkout } } })
    const padding = " ".repeat(MAX_REPO_LOCAL_SETTINGS_BYTES - Buffer.byteLength(base))
    await writeFile(file, base + padding)
    expect(await readRepoLocalSettings(file)).toEqual({ state: "settings", projects: { [PROJECT]: { checkout } } })
    await writeFile(file, base + padding + " ")
    expect(await readRepoLocalSettings(file)).toEqual({ state: "invalid", reason: "too_large" })

    await writeFile(file, base)
    if (process.platform !== "win32") {
      const symbolic = path.join(home, "symbolic.json")
      await symlink(file, symbolic)
      expect(await readRepoLocalSettings(symbolic)).toEqual({ state: "invalid", reason: "unreadable" })
      await rm(symbolic)
    }
    const alias = path.join(home, "alias.json")
    await link(file, alias)
    // A shared inode is refused through either name.
    expect(await readRepoLocalSettings(alias)).toEqual({ state: "invalid", reason: "unreadable" })
    expect(await readRepoLocalSettings(file)).toEqual({ state: "invalid", reason: "unreadable" })
  })

  test("a restart waits for the closing writer and starts a fresh checkpoint", async () => {
    const root = await repo()
    const home = await temp("kanban-repo-draining-")
    const file = path.join(home, REPO_LOCAL_SETTINGS_FILE)
    await writeFile(file, JSON.stringify({ version: 1, projects: { [PROJECT]: { checkout: root } } }))
    const { store } = memoryStore()
    const first = createCard(emptyBoard(), { title: "First" }, defaultEnv("fixture")).board
    await writeStore(store, PROJECT, first, 0)

    let block = false
    let releaseRead!: () => void
    const gate = new Promise<void>((resolve) => { releaseRead = resolve })
    const gated: ServerStore = {
      get: async (key) => {
        if (block) { block = false; await gate }
        return store.get(key)
      },
      set: (key, value) => store.set(key, value),
    }
    const start = () => startRepoLocalRuntime({ project: PROJECT, store: gated, checkout: root, file })

    const a = await start()
    await a.idle()
    const second = createCard(first, { title: "Second" }, defaultEnv("fixture")).board
    await writeStore(store, PROJECT, second, 1)
    // Hold the in-flight read so the release is still draining when the restart begins.
    block = true
    expect(a.notifyCommitted(2)).toBe(true)
    const closing = a.release()
    const restarting = start()
    releaseRead()
    await closing
    const b = await restarting
    expect(b.approved).toBe(true)
    await b.idle()
    expect(b.status()).toMatchObject({ latest: 2, written: 2, state: "idle" })
    await b.release()
  })

  test("shares one writer per project, refuses another project's event, and releases cleanly", async () => {
    const root = await repo()
    const home = await temp("kanban-repo-one-writer-")
    const file = path.join(home, REPO_LOCAL_SETTINGS_FILE)
    const settingsText = JSON.stringify({ version: 1, projects: { [PROJECT]: { checkout: root } } })
    await writeFile(file, settingsText)
    const { store } = memoryStore()
    const first = createCard(emptyBoard(), { title: "Private first" }, defaultEnv("fixture")).board
    await writeStore(store, PROJECT, first, 0)
    const diagnostics: RepoLocalDiagnostic[] = []
    const start = () => startRepoLocalRuntime({
      project: PROJECT, store, checkout: root, file, onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    })

    const a = await start()
    await a.idle()
    const b = await start()
    await b.idle()
    expect(a.status()?.written).toBe(1)

    // A BoardChanged event for another project is never a source for this file.
    expect(a.notifyBoardChanged({ projectID: OTHER, version: 99 })).toBe(false)
    expect(a.status()?.latest).toBe(1)

    const second = createCard(first, { title: "Private second" }, defaultEnv("fixture")).board
    await writeStore(store, PROJECT, second, 1)
    expect(b.notifyCommitted(2, "remote")).toBe(true)
    await b.idle()
    // One shared coordinator: the other handle sees the same written revision.
    expect(a.status()).toMatchObject({ written: 2, latest: 2 })

    const snapshot = await openRepoLocal({ cwd: root, boardKey: PROJECT })
    expect((await boardAt(snapshot.file)).cards.map((card) => card.title)).toEqual(["Private first", "Private second"])

    await a.release()
    expect(b.status()?.state).not.toBe("closed")
    await b.release()
    expect(b.status()?.state).toBe("closed")
    expect(b.notifyCommitted(3)).toBe(false)
    expect(await readFile(file, "utf8")).toBe(settingsText)
    expect(JSON.stringify(diagnostics)).not.toContain("Private")
    expect((await readdir(snapshot.directory)).filter((name) => name.endsWith(".tmp"))).toEqual([])
  })
})

describe("Desktop checkout approval", () => {
  async function fixture() {
    const directory = await repo()
    const home = await temp("kanban-desktop-approval-")
    const controller = new AbortController()
    const identity = { id: "424242", nameWithOwner: "Acme/Boards" }
    const input = {
      home, file: path.join(home, "sync.json"), directory, projectID: PROJECT,
      repository: "acme/boards", signal: controller.signal,
    }
    const calls: string[] = []
    const transport = {
      ...createGitHubTransport(async () => { throw new Error("Unexpected GitHub command") }),
      async locate(name: string) {
        calls.push(name)
        return { repo: { ...identity }, defaultBranch: "main" }
      },
      async repo() {
        calls.push("metadata")
        return { id: identity.id, private: true, defaultBranch: "main" }
      },
      async head(_ref: typeof identity, branch: string): Promise<string | null> {
        calls.push(branch)
        return "a".repeat(40)
      },
    }
    return { input, identity, controller, transport, calls, destination: path.join(home, REPO_LOCAL_SETTINGS_FILE) }
  }

  test("preview is read-only; approval repeats verification and merges concurrent windows privately", async () => {
    const { input, transport, identity, calls, destination } = await fixture()
    const expected = await checkoutApproval(input, transport)
    expect(expected).toEqual({ checkout: await realpath(input.directory), ...identity })
    expect(await readdir(input.home)).toEqual([])
    const checks = [input.repository, "metadata", KANBAN_DATA_BRANCH]
    expect(calls).toEqual(checks)
    const other = { ...input, projectID: OTHER, directory: await repo() }
    const second = await checkoutApproval(other, transport)
    await writeFile(destination, JSON.stringify({ version: 1, projects: { third: { checkout: input.directory } } }))
    await Promise.all([
      checkoutApproval({ ...input, expected }, transport),
      checkoutApproval({ ...other, expected: second }, transport),
    ])
    for (const check of checks) expect(calls.filter((value) => value === check)).toHaveLength(4)
    expect(await readRepoLocalSettings(destination)).toEqual({ state: "settings", projects: {
      [PROJECT]: { checkout: expected.checkout, repo: identity },
      [OTHER]: { checkout: second.checkout, repo: identity },
      third: { checkout: input.directory },
    } })
    if (process.platform !== "win32") expect((await stat(destination)).mode & 0o777).toBe(0o600)
    expect(await readdir(input.home)).toEqual([REPO_LOCAL_SETTINGS_FILE])
    expect(await readdir(input.directory)).not.toContain(".kanban")
    expect(gitOutput(input.directory, "remote")).toBe("")
    expect(gitOutput(input.directory, "branch", "--list")).toBe("")
  })

  test("refuses nested sessions and malformed names before GitHub; missing ignore needs consent", async () => {
    const { input, transport, calls } = await fixture()
    const nested = path.join(input.directory, "nested")
    await mkdir(nested)
    const unignored = await repo({ ignore: null })
    for (const change of [{ directory: nested }, { repository: "https://github.com/a/b" }]) {
      await expect(checkoutApproval({ ...input, ...change }, transport)).rejects.toThrow()
    }
    expect(calls).toEqual([])
    const fresh = { ...input, directory: unignored }
    const expected = await checkoutApproval(fresh, transport)
    expect(expected.preparation).toEqual({ projectID: PROJECT, exclude: true, createBranch: false, defaultBranch: "main" })
    await expect(checkoutApproval({ ...fresh, expected }, transport)).rejects.toThrow("confirm")
    expect(await readdir(unignored)).toEqual([".git"])
    expect(await readdir(input.home)).toEqual([])
  })

  test("refused preparation changes no checkout and authorizes nothing", async () => {
    const { input, transport, identity } = await fixture()
    const fresh = { ...input, directory: await repo({ ignore: null }) }
    let creates = 0
    const target = {
      ...transport,
      async head() { return creates ? "a".repeat(40) : null },
      async check() { return { connected: true, private: true, account: "owner", writeAccess: "verified" as const } },
      async prepareDataBranch(ref: typeof identity, branch: string, signal: AbortSignal) {
        expect(ref).toEqual(identity)
        expect(branch).toBe("main")
        expect(signal).toBe(input.signal)
        creates++
      },
    }
    const separate = await repo({ ignore: null })
    const excludeFile = (directory: string) => path.join(directory, ".git/info/exclude")
    const freshExclude = await readFile(excludeFile(fresh.directory))
    const separateExclude = await readFile(excludeFile(separate))
    const expected = await checkoutApproval(fresh, target)
    const request = { ...fresh, expected, prepare: true }
    expect(expected.preparation).toEqual({ projectID: PROJECT, exclude: true, createBranch: true, defaultBranch: "main" })
    await expect(checkoutApproval({ ...request, prepare: false }, target)).rejects.toThrow("confirm")
    await expect(checkoutApproval({ ...request, projectID: OTHER }, target)).rejects.toThrow("confirm")
    await expect(checkoutApproval(request, { ...target, head: transport.head })).rejects.toThrow("confirm")
    await expect(checkoutApproval(request, { ...target, check: async () => ({
      connected: true, private: true, account: "owner", writeAccess: "unverified" as const,
    }) })).rejects.toThrow("write access")
    // A refused preparation must not authorize approval or a different checkout.
    await expect(checkoutApproval({ ...request, prepare: false }, target)).rejects.toThrow("confirm")
    await expect(checkoutApproval({ ...request, directory: separate }, target)).rejects.toThrow("before approving")
    expect(creates).toBe(0)
    expect(await readdir(fresh.directory)).toEqual([".git"])
    expect(await readdir(input.home)).toEqual([])
    expect(await readFile(excludeFile(fresh.directory))).toEqual(freshExclude)
    expect(await readFile(excludeFile(separate))).toEqual(separateExclude)
    expect(await readdir(separate)).toEqual([".git"])
  })

  test("partial offline preparation recovers without reusing the stale review", async () => {
    const { input, transport, identity } = await fixture()
    const fresh = { ...input, directory: await repo({ ignore: null }) }
    let creates = 0
    const target = {
      ...transport,
      async head() { return creates ? "a".repeat(40) : null },
      async check() { return { connected: true, private: true, account: "owner", writeAccess: "verified" as const } },
      async prepareDataBranch(ref: typeof identity, branch: string, signal: AbortSignal) {
        expect(ref).toEqual(identity)
        expect(branch).toBe("main")
        expect(signal).toBe(input.signal)
        creates++
      },
    }
    const partial = { ...fresh, directory: await repo({ ignore: null }) }
    const reviewed = await checkoutApproval(partial, target)
    const freshExclude = path.join(fresh.directory, ".git/info/exclude")
    const before = await readFile(freshExclude)
    await expect(checkoutApproval({ ...partial, expected: reviewed, prepare: true }, {
      ...target, async prepareDataBranch() { throw new Error("offline") },
    })).rejects.toThrow("Added the local Git exclusion.")
    expect(await readdir(input.home)).toEqual([])
    const refreshed = await checkoutApproval(partial, target)
    expect(refreshed.preparation).toEqual({
      projectID: PROJECT, exclude: false, createBranch: true, defaultBranch: "main",
    })
    // Neither the old preparation nor the new preview authorizes further work.
    await expect(checkoutApproval({ ...partial, expected: reviewed, prepare: true }, target)).rejects.toThrow("confirm")
    await expect(checkoutApproval({ ...partial, expected: refreshed }, target)).rejects.toThrow("confirm")
    await expect(checkoutApproval({ ...fresh, expected: reviewed, prepare: true }, target)).rejects.toThrow("before approving")
    expect(creates).toBe(0)
    expect(await readdir(input.home)).toEqual([])
    expect(await readFile(freshExclude)).toEqual(before)
    expect(await readdir(fresh.directory)).toEqual([".git"])
  })

  test("concurrent preparation is one-use and separate from approval and publication", async () => {
    const { input, transport, identity } = await fixture()
    const fresh = { ...input, directory: await repo({ ignore: null }) }
    let creates = 0
    const target = {
      ...transport,
      async head() { return creates ? "a".repeat(40) : null },
      async check() { return { connected: true, private: true, account: "owner", writeAccess: "verified" as const } },
      async prepareDataBranch(ref: typeof identity, branch: string, signal: AbortSignal) {
        expect(ref).toEqual(identity)
        expect(branch).toBe("main")
        expect(signal).toBe(input.signal)
        creates++
      },
    }
    const expected = await checkoutApproval(fresh, target)
    const request = { ...fresh, expected, prepare: true }
    // Two windows reviewed the same missing branch. The second cannot
    // consume its stale permission to edit a different checkout.
    const other = { ...fresh, projectID: OTHER, directory: await repo({ ignore: null }) }
    const second = await checkoutApproval(other, target)
    const before = await readFile(path.join(other.directory, ".git/info/exclude"))
    const [ready] = await Promise.all([
      checkoutApproval(request, target),
      expect(checkoutApproval({ ...other, expected: second, prepare: true }, target)).rejects.toThrow("confirm"),
    ])
    expect(await readFile(path.join(other.directory, ".git/info/exclude"))).toEqual(before)
    expect(ready.preparation).toBeUndefined()
    expect(await readdir(input.home)).toEqual([])
    await expect(checkoutApproval(request, target)).rejects.toThrow("confirm")
    await checkoutApproval({ ...fresh, expected: ready }, target)
    expect(creates).toBe(1)
    expect(await readdir(input.home)).toEqual([REPO_LOCAL_SETTINGS_FILE])
    expect(await readdir(fresh.directory)).toEqual([".git"])
  })

  test("a stale preview, unsafe repository, missing branch or cancellation cannot grant approval", async () => {
    const { input, transport, controller } = await fixture()
    const expected = await checkoutApproval(input, transport)
    const approve = { ...input, expected }
    for (const change of [{ id: "7" }, { nameWithOwner: input.repository }, { checkout: await repo() }]) {
      await expect(checkoutApproval({ ...input, expected: { ...expected, ...change } }, transport)).rejects.toThrow()
    }
    for (const change of [
      { locate: async () => ({ repo: { id: "01", nameWithOwner: input.repository }, defaultBranch: "main" }) },
      { locate: async () => ({ repo: { id: expected.id, nameWithOwner: "other/repo" }, defaultBranch: "main" }) },
      { repo: async () => ({ id: expected.id, private: false, defaultBranch: "main" }) },
      { repo: async () => ({ id: "7", private: true, defaultBranch: "main" }) },
      { repo: async () => ({ id: expected.id, private: true, defaultBranch: KANBAN_DATA_BRANCH }) },
      { head: async () => null },
      { head: async () => { controller.abort(); return "a".repeat(40) } },
    ]) {
      await expect(checkoutApproval(approve, { ...transport, ...change })).rejects.toThrow()
    }
    expect(await readdir(input.home)).toEqual([])
  })

  test("never replaces invalid settings, a different approval or a project with a sync binding", async () => {
    const { input, transport, identity, destination } = await fixture()
    const expected = await checkoutApproval(input, transport)
    const approve = () => checkoutApproval({ ...input, expected }, transport)
    for (const text of [
      "{", "x".repeat(MAX_REPO_LOCAL_SETTINGS_BYTES + 1),
      JSON.stringify({ version: 1, projects: { [PROJECT]: { checkout: await repo() } } }),
      JSON.stringify({ version: 1, projects: { [PROJECT]: { checkout: expected.checkout, repo: { ...identity, id: "7" } } } }),
    ]) {
      await writeFile(destination, text)
      await expect(approve()).rejects.toThrow()
      expect(await readFile(destination, "utf8")).toBe(text)
    }
    await rm(destination)
    const sync = JSON.stringify({ version: 1, projects: { [PROJECT]: {
      version: 1, boardId: "board-fixture", repo: identity, branch: "main", path: "board.json",
      intervalMs: 30_000, paused: false, mode: "join", replica: { name: "Fixture" },
    } } })
    await writeFile(input.file, sync)
    await expect(approve()).rejects.toThrow("Disconnect")
    expect(await readFile(input.file, "utf8")).toBe(sync)
    expect(await readdir(input.home)).toEqual(["sync.json"])
  })
})

describe("repo-local remote authority", () => {
  const REMOTE = { id: "424242", nameWithOwner: "acme/boards" }
  const approval = (entry: object, key = PROJECT) =>
    JSON.stringify({ version: 1, projects: { [key]: entry } })

  test("resolves only the exact approved project, checkout and repository", async () => {
    const root = await repo()
    const home = await temp("kanban-repo-authority-")
    const file = path.join(home, REPO_LOCAL_SETTINGS_FILE)
    const text = approval({ checkout: root, repo: REMOTE })
    await writeFile(file, text)

    expect(await resolveRepoLocalRemote({ project: PROJECT, checkout: root, file })).toEqual({
      project: PROJECT, checkout: await realpath(root), repo: REMOTE, branch: KANBAN_DATA_BRANCH,
    })
    // The reader only reads: no settings, repository file, branch or remote appears.
    expect(await readFile(file, "utf8")).toBe(text)
    expect(await readdir(root)).not.toContain(".kanban")
    expect(gitOutput(root, "branch", "--list")).toBe("")
    expect(gitOutput(root, "remote")).toBe("")

    // A different project key is not this approval, even with the same checkout.
    expect(await resolveRepoLocalRemote({ project: OTHER, checkout: root, file })).toBeUndefined()

    // A different real checkout is refused, even when it is a real repository.
    const elsewhere = await repo()
    const diagnostics: RepoLocalDiagnostic[] = []
    expect(await resolveRepoLocalRemote({
      project: PROJECT, checkout: elsewhere, file, onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    })).toBeUndefined()
    expect(diagnostics.at(-1)?.code).toBe("checkout_mismatch")

    // The comparison is by real path, not by the spelling of the path.
    if (process.platform !== "win32") {
      const alias = path.join(home, "checkout-alias")
      await symlink(root, alias)
      expect(await resolveRepoLocalRemote({ project: PROJECT, checkout: alias, file }))
        .toMatchObject({ checkout: await realpath(root) })
    }
  })

  test("a checkout-only approval stays local-only", async () => {
    const root = await repo()
    const home = await temp("kanban-repo-authority-local-")
    const file = path.join(home, REPO_LOCAL_SETTINGS_FILE)
    await writeFile(file, approval({ checkout: root }))
    expect(await resolveRepoLocalRemote({ project: PROJECT, checkout: root, file })).toBeUndefined()

    // The existing local checkpoint approval is unchanged.
    const { store } = memoryStore()
    const first = createCard(emptyBoard(), { title: "Local only" }, defaultEnv("fixture")).board
    await writeStore(store, PROJECT, first, 0)
    const handle = await startRepoLocalRuntime({ project: PROJECT, store, checkout: root, file })
    try {
      expect(handle.approved).toBe(true)
      expect(handle.notifyCommitted(1)).toBe(true)
      await handle.idle()
      const snapshot = await openRepoLocal({ cwd: root, boardKey: PROJECT })
      expect((await boardAt(snapshot.file)).cards.map((card) => card.title)).toEqual(["Local only"])
    } finally {
      await handle.release()
    }
  })

  test("refuses malformed, non-canonical or unknown approval fields", async () => {
    const root = await repo()
    const home = await temp("kanban-repo-authority-schema-")
    const file = path.join(home, REPO_LOCAL_SETTINGS_FILE)
    const invalid: object[] = [
      { checkout: root, repo: { id: "424242" } },
      { checkout: root, repo: { nameWithOwner: REMOTE.nameWithOwner } },
      { checkout: root, repo: { id: "424242", nameWithOwner: REMOTE.nameWithOwner, branch: KANBAN_DATA_BRANCH } },
      { checkout: root, repo: { id: 424242, nameWithOwner: REMOTE.nameWithOwner } },
      { checkout: root, repo: { id: "abc", nameWithOwner: REMOTE.nameWithOwner } },
      { checkout: root, repo: { id: "0", nameWithOwner: REMOTE.nameWithOwner } },
      { checkout: root, repo: { id: "0424242", nameWithOwner: REMOTE.nameWithOwner } },
      { checkout: root, repo: { id: "-1", nameWithOwner: REMOTE.nameWithOwner } },
      { checkout: root, repo: { id: "1.5", nameWithOwner: REMOTE.nameWithOwner } },
      { checkout: root, repo: { id: "424242", nameWithOwner: "acme" } },
      { checkout: root, repo: { id: "424242", nameWithOwner: "acme/" } },
      { checkout: root, repo: { id: "424242", nameWithOwner: "acme/../boards" } },
      { checkout: root, repo: { id: "424242", nameWithOwner: " acme/boards" } },
      { checkout: root, repo: { id: "424242", nameWithOwner: "acme/boards " } },
      { checkout: root, repo: "acme/boards" },
      { checkout: root, repo: null },
      { checkout: root, branch: KANBAN_DATA_BRANCH },
      { checkout: root, remote: REMOTE },
      { checkout: root, repo: REMOTE, extra: true },
      { repo: REMOTE },
    ]
    for (const entry of invalid) {
      await writeFile(file, approval(entry))
      expect(await readRepoLocalSettings(file)).toEqual({ state: "invalid", reason: "schema" })
      expect(await resolveRepoLocalRemote({ project: PROJECT, checkout: root, file })).toBeUndefined()
    }
    // A well-formed entry for another project is no approval for this one.
    await writeFile(file, approval({ checkout: root, repo: REMOTE }, OTHER))
    expect(await readRepoLocalSettings(file)).toMatchObject({ state: "settings" })
    expect(await resolveRepoLocalRemote({ project: PROJECT, checkout: root, file })).toBeUndefined()
  })

  test("requires the existing Git root and ignored .kanban snapshot", async () => {
    const home = await temp("kanban-repo-authority-git-")
    const file = path.join(home, REPO_LOCAL_SETTINGS_FILE)

    // Not a Git working tree at all.
    const plain = await temp()
    await writeFile(file, approval({ checkout: plain, repo: REMOTE }))
    const diagnostics: RepoLocalDiagnostic[] = []
    expect(await resolveRepoLocalRemote({
      project: PROJECT, checkout: plain, file, onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    })).toBeUndefined()
    expect(diagnostics.at(-1)?.code).toBe("repository_unavailable")

    // A real repository whose .kanban/ is not ignored.
    const unignored = await repo({ ignore: null })
    await writeFile(file, approval({ checkout: unignored, repo: REMOTE }))
    expect(await resolveRepoLocalRemote({ project: PROJECT, checkout: unignored, file })).toBeUndefined()

    // The same approval resolves once the existing ignore rule is present.
    const ignored = await repo()
    await writeFile(file, approval({ checkout: ignored, repo: REMOTE }))
    expect(await resolveRepoLocalRemote({ project: PROJECT, checkout: ignored, file })).toBeTruthy()
  })
})
