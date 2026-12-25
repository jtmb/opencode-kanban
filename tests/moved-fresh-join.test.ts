import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { createCard, defaultEnv } from "../src/board"
import { emptyBoard, type Board } from "../src/model"
import { boardIdentity, boardProjectKey } from "../src/server-board"
import { read, write, type ServerStore, type StoredBoard, type SyncState } from "../src/server-store"
import { bindingActions } from "../src/sync/bind"
import { validateConfig, type SyncConfig } from "../src/sync/config"
import { GitHubError, type GitHubTransport } from "../src/sync/github"
import { movedIdentityStore, movedIdentityTransaction, type IdentityStore } from "../src/sync/identity"
import { addProject, emptyIndex, encodeIndex, INDEX_PATH } from "../src/sync/layout"
import { movedLayout } from "../src/sync/moved-layout"
import { freshJoinClient, nestedLayoutRefusal, requireMovedJoinSettings } from "../src/sync/moved-join"
import { projectBoard } from "../src/sync/projection"
import { movedLayoutScope, movedLayoutTransport } from "../src/sync/repo-local-remote"
import { setupProjectSync } from "../src/sync/server"
import { workerStore } from "../src/sync/worker"

const cwd = fileURLToPath(new URL("../../../artifacts/temp/", import.meta.url))
const project = "project-moved-fresh"
const repo = { id: "1474817066", nameWithOwner: "veyra-core/kanban" }
const boardId = "board-moved-fresh"
const migrationCommit = "a".repeat(40)
const head = "b".repeat(40)
const stamp = "1970-01-01T00:00:00.000Z"
const approval = { boardId, repo, branch: "main" as const, migrationCommit }

async function tempDir() {
  await mkdir(cwd, { recursive: true })
  return mkdtemp(join(cwd, "kanban-moved-fresh-"))
}

const settings = (value: unknown) => JSON.stringify({ version: 1, projects: { [project]: value } })

const owner = (mode: "seed" | "join" = "join"): SyncConfig => ({
  version: 1, boardId, repo, branch: "main", path: "board.json", mode, intervalMs: 60_000,
  paused: false, replica: { name: "Pi" },
})

async function approve(home: string, value: unknown = approval) {
  for (const name of ["moved-layout.json", "moved-layout.lock.json"]) {
    await writeFile(join(home, name), settings(value), { mode: 0o600 })
  }
}

function syncState(patch: Partial<SyncState> = {}): SyncState {
  return {
    pending: [], conflicts: [], receipt: { head: null, opIds: [] }, nextSeq: 1,
    recovery: [], resolvedConflicts: [], quarantined: [], privateBackups: [], ...patch,
  }
}

function memoryStore() {
  const entries = new Map<string, StoredBoard>()
  const store: ServerStore = {
    get: async (key) => entries.has(key) ? structuredClone(entries.get(key)) : undefined,
    set: async (key, value) => { entries.set(key, structuredClone(value)) },
  }
  return { entries, store }
}

const secondHead = "c".repeat(40)
const identity: IdentityStore = async ({ name }) =>
  ({ version: 1, replicaId: "replica-fixture", name, createdAt: stamp })

/** Manual clock for the scheduled worker: no test waits on a real timer. */
function workerClock() {
  let time = 0
  const sleepers = new Map<() => void, number>()
  const advance = (next: number) => {
    time = next
    for (const [wake, due] of sleepers) if (due <= time) wake()
  }
  return {
    now: () => time,
    sleep: (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
      const wake = () => { signal.removeEventListener("abort", wake); sleepers.delete(wake); resolve() }
      sleepers.set(wake, time + ms)
      if (signal.aborted) wake()
      else signal.addEventListener("abort", wake, { once: true })
    }),
    advance,
  }
}

/**
 * One migrated private main board with exact-head reads. `afterBoardRead` can
 * move the head between an inspection and the final install recheck; commits
 * are refused until `allowWrites` so setup cannot quietly publish.
 */
async function remoteFixture() {
  const home = await tempDir()
  await approve(home)
  const layout = movedLayout(join(home, "sync.json"), project)
  const remoteBoard = projectBoard(createCard(emptyBoard(), { title: "Remote card" }, defaultEnv("Fixture")).board).board
  const created = addProject(emptyIndex(stamp), { id: boardId, name: "Project" }, stamp)
  if ("error" in created) throw new Error(created.error)
  const indexText = encodeIndex(created.index)
  const boardText = JSON.stringify({ schema: 2, projectId: boardId, projectName: "Project", version: 1,
    updatedAt: stamp, boardId, board: remoteBoard, accepted: {}, conflicts: [] })
  let currentHead = head
  let writable = false
  const state: { afterBoardRead?: () => void } = {}
  const commits: string[] = []
  const ancestry: string[][] = []
  const absent: string[] = []
  const calls = { check: 0, repo: 0, head: 0, read: 0, proveAbsent: 0 }
  const transport: GitHubTransport = {
    async check() { calls.check++; return { connected: true, private: true, account: "fixture", writeAccess: "verified" } },
    async repo() { calls.repo++; return { id: repo.id, private: true, defaultBranch: "main" } },
    async head() { calls.head++; return currentHead },
    async read(_repo, _branch, path, at) {
      calls.read++
      const text = path === `.kanban/${INDEX_PATH}` ? indexText
        : path === `.kanban/boards/project.json` ? boardText : undefined
      if (text === undefined) throw new GitHubError("missing")
      if (path === `.kanban/boards/project.json`) state.afterBoardRead?.()
      return { text, commit: at!, blob: "fixture" }
    },
    async proveAbsent(_repo, path) { calls.proveAbsent++; absent.push(path) },
    async assertDescendant(_repo, from, to) { ancestry.push([from, to]) },
    async commit() {
      if (!writable) throw new Error("the writable transport was used during setup")
      commits.push("published")
      currentHead = secondHead
      return { head: secondHead }
    },
  }
  return {
    home, layout, transport, state, commits, ancestry, absent, calls,
    head: () => currentHead,
    setHead: (value: string) => { currentHead = value },
    allowWrites: () => { writable = true },
  }
}

// Session-scope prerequisite for the Join RPC, not moved-Join logic: the Pi
// deployment creates an ordinary empty session in the owning project, and the
// host's session record (project ID and directory) is the only scope authority.
test("an ordinary empty session in the owning project is joinable, and scope comes from the host record", () => {
  const directory = "/home/pi/veyra"
  const projectID = "project-fixture"
  // No agent turn, messages or copied identity are read: the host session
  // record's project and directory are the only authority.
  expect(boardIdentity({ projectID, location: { directory } }, "ses_empty"))
    .toEqual({ projectID, actor: "ses_empty" })
  expect(boardProjectKey(projectID, directory)).toBe(projectID)
  expect(() => boardProjectKey("", directory)).toThrow()
  // The host's "global" sentinel becomes a directory-derived key, never a
  // caller-supplied project ID.
  expect(boardProjectKey("global", "/home/pi/veyra/")).toBe("path:/home/pi/veyra")
  expect(boardProjectKey("global", "C:\\work\\veyra\\")).toBe("path:c:/work/veyra")
})

test("a fresh moved Join needs the matching approval pair, Join mode and an untouched client", async () => {
  const home = await tempDir()
  try {
    await approve(home)
    const layout = movedLayout(join(home, "sync.json"), project)
    expect(layout.approval).toEqual(approval)
    expect(() => layout.authorizeJoin(owner(), undefined)).not.toThrow()
    expect(() => layout.authorizeJoin(owner("seed"), undefined)).toThrow()
    expect(() => layout.authorizeJoin({ ...owner(), paused: true }, undefined)).toThrow()
    expect(() => layout.authorizeJoin({ ...owner(), boardId: "other-board" }, undefined)).toThrow()
    expect(() => layout.authorizeJoin({ ...owner(), repo: { ...repo, id: "1" } }, undefined)).toThrow()
    expect(() => layout.authorizeJoin(owner(),
      { config: owner(), head: null, hasOpIds: true, hasRemoteBoard: false })).toThrow()
    // A receipt shape is required even with an empty head and no remote; the
    // positive case differs only in hasOpIds.
    expect(() => layout.authorizeJoin(owner(),
      { config: undefined, head: null, hasOpIds: true, hasRemoteBoard: false })).not.toThrow()
    expect(() => layout.authorizeJoin(owner(),
      { config: undefined, head: null, hasOpIds: false, hasRemoteBoard: false })).toThrow()
    expect(() => layout.authorizeJoin({ ...owner(), approval: { head, version: 1 } }, undefined)).toThrow()
    // The strict bound-client path is not the fresh path.
    expect(() => layout.authorize(owner(), undefined)).toThrow()
    await rm(join(home, "moved-layout.lock.json"))
    expect(() => layout.authorizeJoin(owner(), undefined)).toThrow()
  } finally { await rm(home, { recursive: true, force: true }) }
})

test("a fresh moved preview never offers Seed when a repository-local scope is also approved", async () => {
  const memory = memoryStore()
  const actions = bindingActions({
    transport: {} as GitHubTransport,
    store: workerStore(memory.store, project, identity),
    readConfig: async () => owner(),
    readProjects: async () => ({ [project]: owner() }),
    backup: async () => "fixture.json",
    changed: () => {},
    makeBoardId: () => { throw new Error("a moved Join never allocates a board ID") },
    projectKey: project,
    projectName: "Project",
    moved: { approval, read: async () => undefined, authorize: () => {}, transport: {} as GitHubTransport },
    repoLocal: { mode: "scoped", authority: { project, checkout: "/home/pi/veyra", repo, branch: "kanban/data" } },
  })
  await expect(actions.preview()).rejects.toThrow("both a moved-layout approval and a repository-local")
})

test("fresh Join state rejects every saved connection, receipt, queue and local board edit", () => {
  const card: Board = createCard(emptyBoard(), { title: "Local" }, defaultEnv("Fixture")).board
  expect(freshJoinClient(undefined, undefined)).toBe(true)
  expect(freshJoinClient({ board: emptyBoard() }, undefined)).toBe(true)
  expect(freshJoinClient({ board: emptyBoard(), legacyImported: true }, undefined)).toBe(false)
  expect(freshJoinClient({ board: card }, undefined)).toBe(false)
  expect(freshJoinClient({ board: emptyBoard(), sync: syncState() }, undefined)).toBe(true)
  for (const sync of [
    syncState({ config: owner() }),
    syncState({ receipt: { head, opIds: [] } }),
    // Isolated op-ID cases: head and remote stay empty.
    syncState({ receipt: { head: null, opIds: ["op"] } }),
    syncState({ receipt: { head: null, opIds: undefined as never } }),
    syncState({ pending: [{ id: "op" } as never] }),
    syncState({ conflicts: [{ id: "conflict" } as never] }),
    syncState({ remote: { columns: [] } as never }),
    syncState({ accepted: { replica: { ids: [] } } }),
    syncState({ installIdentity: 1 }),
    syncState({ captured: { columns: [] } as never }),
    syncState({ setupBackup: { doc: "{}", version: 1 } }),
    syncState({ sendThrough: 1 }),
    syncState({ undo: {} as never }),
    syncState({ pendingAliases: { a: ["b"] } }),
    syncState({ recovery: [{ id: "op" } as never] }),
    syncState({ quarantined: [{ entity: "card", id: "x" } as never] }),
    syncState({ nextSeq: 2 }),
  ]) expect(freshJoinClient({ board: emptyBoard(), sync }, undefined)).toBe(false)
  expect(freshJoinClient({ board: emptyBoard() },
    { config: owner(), head: null, hasOpIds: true, hasRemoteBoard: false })).toBe(false)
  expect(freshJoinClient({ board: emptyBoard() },
    { config: undefined, head, hasOpIds: true, hasRemoteBoard: false })).toBe(false)
  // Only hasOpIds differs: an absent op-ID array is not fresh.
  expect(freshJoinClient({ board: emptyBoard() },
    { config: undefined, head: null, hasOpIds: true, hasRemoteBoard: false })).toBe(true)
  expect(freshJoinClient({ board: emptyBoard() },
    { config: undefined, head: null, hasOpIds: false, hasRemoteBoard: false })).toBe(false)
})

test("a fresh moved Join creates one unique identity, but a bound client never regenerates a missing one", async () => {
  const home = await tempDir()
  try {
    const fresh = movedIdentityStore(project, home)
    const first = await fresh({ name: "Pi", used: new Set<string>() })
    expect(await fresh({ name: "Pi", used: new Set<string>() })).toEqual(first)
    expect(await fresh({ name: "Pi", boundId: first.replicaId, used: new Set<string>() })).toEqual(first)
    const files = (await readdir(home)).filter((name) => name.startsWith("identity-"))
    expect(files).toHaveLength(1)
    // Raw bytes: the rollback must restore the file exactly, not a re-encoding.
    const original = await readFile(join(home, files[0]!))
    await expect(fresh({ name: "Pi", boundId: "missing-replica", used: new Set<string>() })).rejects.toThrow()
    expect((await readFile(join(home, files[0]!))).equals(original)).toBe(true)
    // A rollback never removes a pre-existing identity.
    const transaction = movedIdentityTransaction(project, home)
    await transaction.store({ name: "Pi", used: new Set<string>() })
    await transaction.rollback()
    expect((await readFile(join(home, files[0]!))).equals(original)).toBe(true)
    // If the store had to replace that file because its ID was already used,
    // a failed install restores the prior bytes rather than keeping the change.
    const replace = movedIdentityTransaction(project, home)
    const replaced = await replace.store({ name: "Pi", used: new Set<string>([first.replicaId]) })
    expect(replaced.replicaId).not.toBe(first.replicaId)
    expect((await readFile(join(home, files[0]!))).equals(original)).toBe(false)
    await replace.rollback()
    expect((await readFile(join(home, files[0]!))).equals(original)).toBe(true)
    // No bound ID in the request, but the store still holds a binding: never create.
    const guarded = movedIdentityStore(project, home, async () => true)
    await expect(guarded({ name: "Pi", used: new Set<string>() })).rejects.toThrow()
    expect((await readdir(home)).filter((name) => name.startsWith("identity-")).sort()).toEqual([...files].sort())
  } finally { await rm(home, { recursive: true, force: true }) }
})

test("the moved bootstrap transport keeps its approved scope but refuses every commit", async () => {
  const created = addProject(emptyIndex(stamp), { id: boardId, name: "Project" }, stamp)
  if ("error" in created) throw new Error(created.error)
  const indexText = encodeIndex(created.index)
  let commits = 0
  const base: GitHubTransport = {
    async check() { return { connected: true, private: true, account: "fixture", writeAccess: "verified" } },
    async repo() { return { id: repo.id, private: true, defaultBranch: "main" } },
    async head() { return head },
    async read(_repo, _branch, path, at) {
      expect(path).toBe(`.kanban/${INDEX_PATH}`)
      return { text: indexText, commit: at!, blob: "fixture" }
    },
    async proveAbsent() {},
    async assertDescendant() {},
    async commit() { commits++; return { head: "c".repeat(40) } },
  }
  const readOnly = movedLayoutTransport(base, approval, async () => {}, { readOnly: true })
  expect(movedLayoutScope(readOnly)).toEqual(approval)
  expect((await readOnly.read(repo, "main", INDEX_PATH, head)).text).toBe(indexText)
  await expect(readOnly.commit(repo, {
    branch: "main", expectedHead: head, message: "must not publish", path: "boards/project.json", text: "{}",
  })).rejects.toThrow()
  // A writable bootstrap object still needs the strict write authorization,
  // which is separate from the read authorization.
  const guarded = movedLayoutTransport(base, approval,
    async () => { throw new Error("strict write refusal") }, { authorizeRead: async () => {} })
  await expect(guarded.commit(repo, {
    branch: "main", expectedHead: head, message: "strict", path: "boards/project.json", text: "{}",
  })).rejects.toThrow("strict write refusal")
  expect(commits).toBe(0)
})

test("a fresh moved Join installs the verified snapshot with a new replica and never publishes", async () => {
  const f = await remoteFixture()
  try {
    let currentOwner: SyncConfig | undefined
    const readConfig = async () => currentOwner
    const readOnly = movedLayoutTransport(f.transport, approval,
      async () => { throw new Error("a fresh setup must not write") },
      { readOnly: true, authorizeRead: async () => { f.layout.authorizeJoin(await readConfig(), undefined) } })
    const memory = memoryStore()
    const local = workerStore(memory.store, project,
      movedIdentityStore(project, f.home, async () => !!(await read(memory.store, project))?.sync?.config))
    const actions = bindingActions({
      transport: readOnly,
      store: local,
      readConfig,
      readProjects: async () => currentOwner ? { [project]: currentOwner } : {},
      backup: async () => "fixture.json",
      changed: () => {},
      makeBoardId: () => { throw new Error("a moved Join keeps the approved board ID") },
      projectKey: project,
      projectName: "Project",
      moved: {
        approval,
        read: async () => undefined,
        authorize: (value, saved) => f.layout.authorizeJoin(value, saved),
        transport: readOnly,
      },
    })
    // The owner starts with no settings: the explicit draft is pinned to the
    // paired approval and never allocates a second board ID.
    const draftPlan = await actions.preview({ repository: repo.nameWithOwner, branch: "main" })
    expect(draftPlan).toMatchObject({ remotePresent: true, reconnect: false,
      config: { boardId, branch: "main", mode: "join" } })
    expect(currentOwner).toBeUndefined()
    // A pending setup approval is refused by preview and by bind.
    currentOwner = { ...draftPlan.config, approval: { head, version: 0 } }
    await expect(actions.preview()).rejects.toThrow("pending setup approval")
    await expect(actions.bind()).rejects.toThrow("pending setup approval")
    // Saving that previewed target is the owner's explicit Join settings step.
    currentOwner = draftPlan.config
    const plan = await actions.preview()
    expect(plan).toMatchObject({ remotePresent: true, reconnect: false, config: { boardId, branch: "main", mode: "join" } })
    await actions.bind()
    const bound = (await read(memory.store, project))!
    expect(bound.sync!.config!.replica.id).toBeTruthy()
    expect(bound.sync!.receipt.head).toBe(head)
    expect(bound.sync!.remote!.cards.map((card) => card.title)).toContain("Remote card")
    expect(bound.sync!.pending).toEqual([])
    expect(bound.sync!.conflicts).toEqual([])
    expect(bound.sync!.config!.approval).toBeUndefined()
    expect(f.commits).toEqual([])
    expect(f.ancestry).toEqual([[migrationCommit, head]])
    // The moved boundary asks for every root it must prove absent.
    expect(f.absent).toEqual(["boards", "receipts", "board.json"])
    // A bound client is not a fresh Join, even with the same approval files.
    await expect(actions.bind()).rejects.toThrow("only be joined by a new client")
  } finally { await rm(f.home, { recursive: true, force: true }) }
})

test("a failed fresh Join install rolls back only the identity it created and is retryable", async () => {
  const f = await remoteFixture()
  try {
    const currentOwner = owner()
    const readConfig = async () => currentOwner
    const readOnly = movedLayoutTransport(f.transport, approval,
      async () => { throw new Error("a fresh setup must not write") },
      { readOnly: true, authorizeRead: async () => { f.layout.authorizeJoin(await readConfig(), undefined) } })
    const memory = memoryStore()
    const transaction = movedIdentityTransaction(project, f.home)
    const shared = {
      transport: readOnly,
      readConfig,
      readProjects: async () => ({ [project]: currentOwner }),
      backup: async () => "fixture.json",
      changed: () => {},
      makeBoardId: () => { throw new Error("a moved Join never allocates a board ID") },
      projectKey: project,
      projectName: "Project",
      moved: {
        approval,
        read: async () => undefined,
        authorize: (value, saved) => f.layout.authorizeJoin(value, saved),
        transport: readOnly,
        rollbackIdentity: () => transaction.rollback(),
      },
    }
    const failing = bindingActions({
      ...shared,
      store: {
        inspect: () => read(memory.store, project),
        setConfig: async (config) => {
          // The identity is created, then the install fails.
          await transaction.store({ name: config.replica.name, used: new Set<string>() })
          throw new Error("install failed")
        },
        reconcile: async () => { throw new Error("unexpected reconcile") },
      },
    })
    await expect(failing.bind()).rejects.toThrow("install failed")
    expect((await readdir(f.home)).filter((name) => name.startsWith("identity-"))).toEqual([])
    // Nothing was bound, so the same client retries with a fresh identity.
    const retry = bindingActions({ ...shared, store: workerStore(memory.store, project, transaction.store) })
    await retry.bind()
    const bound = (await read(memory.store, project))!
    expect(bound.sync!.config!.replica.id).toBeTruthy()
    expect((await readdir(f.home)).filter((name) => name.startsWith("identity-"))).toHaveLength(1)
  } finally { await rm(f.home, { recursive: true, force: true }) }
})

test("setup stays read-only until the bound worker starts, refuses a moved head, then publishes once", async () => {
  const f = await remoteFixture()
  const clock = workerClock()
  const file = join(f.home, "sync.json")
  await writeFile(file, settings(owner()))
  const memory = memoryStore()
  const sync = setupProjectSync(project, memory.store, { emit() {}, changed() {} }, undefined, {
    file, transport: f.transport, sleep: clock.sleep, now: clock.now, jitter: () => 0, log() {},
  })
  try {
    await sync.preview()
    expect(f.commits).toEqual([])
    // The head moves after the document read but before the install recheck.
    f.state.afterBoardRead = () => { f.setHead(secondHead); f.state.afterBoardRead = undefined }
    await expect(sync.bind()).rejects.toThrow("shared board changed")
    expect(f.commits).toEqual([])
    expect((await read(memory.store, project))?.sync?.config).toBeUndefined()
    f.setHead(head)
    await sync.bind()
    expect(f.commits).toEqual([])
    expect((await read(memory.store, project))?.sync?.config?.replica.id).toBeTruthy()
    // Let the first bound cycle settle before queueing the edit.
    await sync.idle()
    // Only now may the worker's writable transport be used.
    f.allowWrites()
    const bound = (await read(memory.store, project))!
    const edited = createCard(bound.board, { title: "After join" }, defaultEnv("Fixture")).board
    await write(memory.store, project, edited, bound.version)
    clock.advance(10_000)
    sync.now()
    await sync.idle()
    expect(f.commits).toEqual(["published"])
  } finally {
    await sync.release()
    await rm(f.home, { recursive: true, force: true })
  }
})

test("a scoped setup with a moved approval refuses Seed before any transport read", async () => {
  const f = await remoteFixture()
  const file = join(f.home, "sync.json") // deliberately no owner settings
  const memory = memoryStore()
  const clock = workerClock()
  const sync = setupProjectSync(project, memory.store, { emit() {}, changed() {} }, undefined, {
    file, transport: f.transport, sleep: clock.sleep, now: clock.now, jitter: () => 0, log() {},
    repoLocal: { mode: "scoped", authority: { project, checkout: f.home, repo, branch: "kanban/data" } },
  })
  try {
    await expect(sync.preview()).rejects.toThrow("both a moved-layout approval and a repository-local")
    // The draft path is refused by the same mutual-exclusion guard.
    await expect(sync.preview({ repository: repo.nameWithOwner, branch: "main" }))
      .rejects.toThrow("both a moved-layout approval and a repository-local")
    expect(f.commits).toEqual([])
    expect(f.absent).toEqual([])
    expect(f.calls).toEqual({ check: 0, repo: 0, head: 0, read: 0, proveAbsent: 0 })
  } finally {
    await sync.release()
    await rm(f.home, { recursive: true, force: true })
  }
})

test("production configure wiring rolls back a created identity after a failed install", async () => {
  const f = await remoteFixture()
  const clock = workerClock()
  const file = join(f.home, "sync.json")
  await writeFile(file, settings(owner()))
  const memory = memoryStore()
  const store: ServerStore = {
    get: (key) => memory.store.get(key),
    set: async () => { throw new Error("install failed") },
  }
  const sync = setupProjectSync(project, store, { emit() {}, changed() {} }, undefined, {
    file, transport: f.transport, sleep: clock.sleep, now: clock.now, jitter: () => 0, log() {},
  })
  try {
    // Real wiring: movedIdentityTransaction -> workerStore -> configure.
    await expect(sync.bind()).rejects.toThrow("install failed")
    expect((await readdir(f.home)).filter((name) => name.startsWith("identity-"))).toEqual([])
    expect((await read(memory.store, project))?.sync?.config).toBeUndefined()
  } finally {
    await sync.release()
    await rm(f.home, { recursive: true, force: true })
  }
})

test("a landed binding keeps its identity after a failed set", async () => {
  const f = await remoteFixture()
  const clock = workerClock()
  const file = join(f.home, "sync.json")
  await writeFile(file, settings(owner()))
  const memory = memoryStore()
  const store: ServerStore = {
    get: (key) => memory.store.get(key),
    set: async (key, value) => {
      await memory.store.set(key, value)
      throw new Error("reply lost")
    },
  }
  const sync = setupProjectSync(project, store, { emit() {}, changed() {} }, undefined, {
    file, transport: f.transport, sleep: clock.sleep, now: clock.now, jitter: () => 0, log() {},
  })
  try {
    await expect(sync.bind()).rejects.toThrow("reply lost")
    // The binding is durable even though the reply was lost: its identity stays.
    const landed = (await read(memory.store, project))!
    expect(landed.sync!.config!.replica.id).toBeTruthy()
    expect((await readdir(f.home)).filter((name) => name.startsWith("identity-"))).toHaveLength(1)
  } finally {
    await sync.release()
    await rm(f.home, { recursive: true, force: true })
  }
})

test("an ordinary preview reports a nested layout without offering Seed", async () => {
  const memory = memoryStore()
  const nested = Object.assign(new Error("nested"), { code: "nested_layout", paths: ["boards", "receipts"] })
  // The real route: the root index and root board are missing, while the
  // `.kanban/` markers exist at the same head, so the layout's own guard raises
  // NestedLayoutError. (A read() that throws the refusal directly is wrapped as
  // a generic GitHub error by layout-remote, so it would not test this path.)
  const transport: GitHubTransport = {
    async check() { return { connected: true, private: true, account: "fixture", writeAccess: "verified" } },
    async repo() { return { id: "123", private: true, defaultBranch: "main" } },
    async head() { return head },
    async read(_ref, _branch, path, at) {
      if (path.startsWith(".kanban/")) return { text: "{}", commit: at ?? head, blob: "b".repeat(40) }
      throw new GitHubError("missing")
    },
    async proveAbsent() {},
    async assertDescendant() {},
    async commit() { throw new Error("Seed must not run") },
  }
  const config = validateConfig({ ...owner("seed"), repo: { id: "123", nameWithOwner: "fake/data" }, boardId: "board-fixture" })
  const actions = bindingActions({
    transport, store: workerStore(memory.store, project, identity),
    readConfig: async () => config, readProjects: async () => ({ [project]: config }),
    backup: async () => "fixture.json", changed: () => {}, makeBoardId: () => "board-fixture",
    projectKey: project, projectName: "Project",
  })
  expect(nestedLayoutRefusal(nested)?.message).toContain("root Seed is refused")
  expect(nestedLayoutRefusal(new Error("other"))).toBeUndefined()
  await expect(actions.preview()).rejects.toThrow("root Seed is refused")
  await expect(actions.bind()).rejects.toThrow("root Seed is refused")
})

test("moved Join settings refuse Seed and a pending setup approval", () => {
  expect(() => requireMovedJoinSettings(owner())).not.toThrow()
  expect(() => requireMovedJoinSettings(owner("seed"))).toThrow()
  expect(() => requireMovedJoinSettings({ ...owner(), approval: { head, version: 1 } })).toThrow()
})
