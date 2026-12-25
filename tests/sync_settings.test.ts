import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Effect } from "effect"
import { createCard, defaultEnv } from "../src/board"
import { settingsHandlers } from "../src/settings/handlers"
import { defineServerPlugin } from "../src/index"
import { emptyBoard, encodeBoard } from "../src/model"
import { read, write, type ServerStore, type StoredBoard } from "../src/server-store"
import { bindingActions, type RepoLocalSync } from "../src/sync/bind"
import { validateConfig, type SyncConfig } from "../src/sync/config"
import { encodeRemote, GitHubError, type GitHubTransport } from "../src/sync/github"
import { existingIdentityStore, identityStore } from "../src/sync/identity"
import { addProject, emptyIndex, encodeIndex, INDEX_PATH, parseIndex } from "../src/sync/layout"
import { projectBoard } from "../src/sync/projection"
import { KANBAN_DATA_BRANCH, KANBAN_ROOT, repoLocalTransport } from "../src/sync/repo-local-remote"
import { resolveRepoLocalActivation, setupProjectSync } from "../src/sync/server"
import { MAX_BACKUP_BYTES, readConfigFile } from "../src/sync/settings-store"
import { OFF_STATUS } from "../src/sync/status"
import { workerStore } from "../src/sync/worker"

const firstHead = "a".repeat(40)
const secondHead = "b".repeat(40)
const config = (mode: "seed" | "join" = "join"): SyncConfig => ({
  version: 1, boardId: "board-fixture", repo: { id: "123", nameWithOwner: "fake/data" },
  branch: "main", path: "board.json", mode, intervalMs: 30_000, paused: false, replica: { name: "A fixture" },
})
const doc = encodeBoard(emptyBoard())
const scope = { server: "sidecar" as const, sessionID: "ses_fixture", projectID: "project-1" }
const caller = { window: 1, signal: new AbortController().signal }
const cwd = fileURLToPath(new URL("../../../artifacts/temp/", import.meta.url))

test("Desktop main confines writes, verifies project scope and refuses to replace malformed settings", async () => {
  await mkdir(cwd, { recursive: true })
  const root = await mkdtemp(join(cwd, "kanban-g4s-"))
  const home = join(root, "owner")
  const file = join(home, "sync.json")
  const foreign = join(root, "outside")
  const writer = settingsHandlers(async (input) => input.server === "sidecar" && input.sessionID === scope.sessionID && input.projectID === scope.projectID
    ? { owner: true, code: "owner", reason: "This Desktop profile owns this project and can change its sync settings." }
    : { owner: false, code: input.server === "sidecar" ? "project-mismatch" : "not-sidecar",
        reason: "This Desktop profile cannot change this project's sync settings.", failed: "scope" }, { file, home })
  try {
    expect(await writer.read(scope, caller)).toEqual([])
    await expect(writer.writeProject({ ...scope, projectID: "project-2", config: config() }, caller)).rejects.toThrow("cannot change this project's sync settings")
    await expect(writer.removeProject({ ...scope, server: "remote" } as never, caller)).rejects.toThrow("cannot change this project's sync settings")
    await expect(writer.writeProject({ ...scope, config: { ...config(), mode: "update" } }, caller)).rejects.toThrow("Invalid")
    await expect(writer.writeProject({ ...scope, config: { ...config(), token: "synthetic" } }, caller)).rejects.toThrow("Invalid")
    await expect(writer.writeProject({ ...scope, config: { ...config(), replica: { id: "replica-injection", name: "Fixture" } } }, caller))
      .rejects.toThrow("without supplying a replica ID")
    await writer.writeProject({ ...scope, config: config() }, caller)
    await writer.writeProject({ ...scope, config: { ...config(), intervalMs: 60_000 } }, caller)
    expect((await readConfigFile(file))[scope.projectID]?.intervalMs).toBe(60_000)
    expect(await readdir(home)).toEqual(["sync.json"])
    if (process.platform !== "win32") expect((await lstat(file)).mode & 0o777).toBe(0o600)
    expect(await writer.read(scope, caller)).toEqual([{ projectID: scope.projectID, name: "A fixture" }])
    const seeded = { ...config("seed"), boardId: "seed-fixture" }
    const seedScope = { ...scope, projectID: "project-seed" }
    const seedWriter = settingsHandlers(async () => ({ owner: true, code: "owner", reason: "Fixture" }), { file, home })
    expect(await seedWriter.writeProject({ ...seedScope, config: { ...seeded, paused: true } }, caller)).toBe(true)
    const pausedSeed = (await readConfigFile(file))[seedScope.projectID]!
    expect(pausedSeed.paused).toBe(true)
    expect(await seedWriter.writeProject({ ...seedScope, config: { ...pausedSeed, paused: false } }, caller)).toBe(true)
    expect((await readConfigFile(file))[seedScope.projectID]).toEqual(seeded)
    await seedWriter.removeProject(seedScope, caller)
    for (const patch of [{ branch: "other" }, { repo: { id: "321", nameWithOwner: "other/data" } }]) {
      await expect(writer.writeProject({ ...scope, config: { ...config(), ...patch } }, caller)).rejects.toThrow("Disconnect")
    }
    const backup = await writer.backup({ ...scope, doc, version: 42 }, caller)
    expect(backup).toMatch(/^\d{4}-.*-v42-[a-f0-9-]{36}\.json$/)
    expect(await readFile(join(home, "backups", backup), "utf8")).toBe(doc)
    await expect(writer.backup({ ...scope, doc: "x".repeat(MAX_BACKUP_BYTES + 1), version: 42 }, caller)).rejects.toThrow("too large")
    await expect(writer.backup({ ...scope, doc: "not a board", version: 42 }, caller)).rejects.toThrow("board document")
    await rm(join(home, "backups"), { recursive: true })
    await mkdir(foreign)
    await symlink(foreign, join(home, "backups"), process.platform === "win32" ? "junction" : "dir")
    await expect(writer.backup({ ...scope, doc, version: 1 }, caller)).rejects.toThrow("unreadable or invalid")
    expect(await readdir(foreign)).toEqual([])
    await writer.removeProject(scope, caller)
    expect(await readConfigFile(file)).toEqual({})
    const invalid = '{"unfinished":'
    await writeFile(file, invalid)
    await expect(writer.writeProject({ ...scope, config: config() }, caller)).rejects.toThrow("unreadable or invalid")
    await expect(writer.removeProject(scope, caller)).rejects.toThrow("unreadable or invalid")
    expect(await readFile(file, "utf8")).toBe(invalid)
    await rm(file)
    await writeFile(join(foreign, "protected.json"), "unchanged")
    // A hard link also cannot redirect a read to another directory's file.
    const { link } = await import("node:fs/promises")
    await link(join(foreign, "protected.json"), file)
    await expect(writer.read(scope, caller)).rejects.toThrow("unreadable or invalid")
    expect(await readFile(join(foreign, "protected.json"), "utf8")).toBe("unchanged")
  } finally { await rm(root, { recursive: true, force: true }) }
})

const cardBoard = (title: string) => createCard(emptyBoard(), { title }, defaultEnv("Fixture")).board
type SavedSettings = SyncConfig | Record<string, SyncConfig> | undefined
function fixture(settings: SavedSettings, remote: boolean, failure?: "read" | "commit") {
  const projects: Record<string, SyncConfig> = settings === undefined ? {}
    : "boardId" in settings ? { [scope.projectID]: settings } : settings
  const currentConfig = projects[scope.projectID]
  const projectId = config().boardId
  const projectName = "Project"
  const boardPath = "boards/project.json"
  const stamp = "1970-01-01T00:00:00.000Z"
  let value: StoredBoard | undefined
  let head = firstHead
  const files = new Map<string, string>()
  const calls: { reads: string[]; commits: string[]; backups: { doc: string; version: number }[]; writes: number } =
    { reads: [], commits: [], backups: [], writes: 0 }
  const store = {
    get: async () => value && structuredClone(value),
    set: async (_: string, next: StoredBoard) => { value = structuredClone(next); calls.writes++ },
  }
  const source = projectBoard(cardBoard("Remote card")).board
  const wire = JSON.parse(encodeRemote(projectId, source, {}, [])) as { updatedAt: string }
  const created = addProject(emptyIndex(stamp), { id: projectId, name: projectName }, stamp)
  if ("error" in created) throw new Error(created.error)
  if (remote) {
    files.set(INDEX_PATH, encodeIndex(created.index))
    files.set(boardPath, JSON.stringify({ schema: 2, projectId, projectName, version: 1, updatedAt: wire.updatedAt,
      boardId: projectId, board: source, accepted: {}, conflicts: [] }))
  }
  const transport: GitHubTransport = {
    async check() { return { connected: true, private: true, account: "fixture", writeAccess: "verified" } },
    async locate() { return { repo: config().repo, defaultBranch: "main" } },
    async repo() { return { id: "123", private: true, defaultBranch: "main" } },
    async assertDescendant() { throw new Error("Unexpected ancestry request") },
    async head() { return head },
    async read(_repo, _branch, path, at) {
      calls.reads.push(at!)
      if (failure === "read") throw new GitHubError("timeout")
      const text = files.get(path)
      if (text === undefined) throw new GitHubError("missing")
      return { text, commit: head, blob: "fixture" }
    },
    async proveAbsent(_repo, path, at) {
      expect(at).toBe(firstHead)
      expect(path).toBe(INDEX_PATH)
      expect(files.has(INDEX_PATH)).toBe(false)
    },
    async commit(_repo, request) {
      expect(calls.backups).toHaveLength(1)
      // The wired path writes the layout in one atomic multi-file commit; a
      // single `path`/`text` request is the old shape and never reaches here.
      expect(request.files).toBeDefined()
      expect(request.path).toBeUndefined()
      calls.commits.push(request.expectedHead)
      if (failure === "commit") throw new GitHubError("conflict")
      for (const file of request.files!) files.set(file.path, file.text)
      const board = request.files!.find((file) => file.path === boardPath)
      expect(board?.text).toContain("Local card")
      head = secondHead
      return { head: secondHead }
    },
  }
  const replicaId = randomUUID()
  const actions = bindingActions({
    transport, store: workerStore(store, scope.projectID, async ({ name }) => ({
      version: 1, replicaId, name, createdAt: new Date(0).toISOString(),
    })), readConfig: async () => currentConfig && validateConfig(currentConfig),
    readProjects: async () => Object.fromEntries(Object.entries(projects).map(([key, value]) => [key, validateConfig(value)])),
    projectKey: scope.projectID, projectName: "Project",
    makeBoardId: () => config().boardId, changed: () => {},
    backup: async (doc, version) => { calls.backups.push({ doc, version }); return "fixture.json" },
  })
  return { actions, calls, files, store, transport, value: () => read(store, scope.projectID), boardPath,
    local: (title: string) => write(store, scope.projectID, cardBoard(title), 0) }
}

test("preview is read-only and a Seed commits once against the backed-up head", async () => {
  const f = fixture(config("seed"), false)
  const local = await f.local("Local card")
  expect(await f.actions.preview()).toMatchObject({ remotePresent: false, local: { cards: 1, comments: 0 }, quarantine: 0 })
  // The layout read checks `boards/index.json`, then the old path to prove this
  // is not a legacy repository, then both `.kanban/` markers at the same head so
  // a repository-local or moved layout can never be seeded over. Four reads,
  // no write.
  expect(f.calls).toEqual({ reads: [firstHead, firstHead, firstHead, firstHead], commits: [], backups: [], writes: 1 })
  await f.actions.bind()
  expect(f.calls.commits).toEqual([firstHead])
  expect(f.calls.backups).toEqual([{ doc: local.doc, version: local.version }])
  // The Seed registered this project: the index entry and the board document
  // carry the same board ID, so the worker resolves one specific file.
  const index = parseIndex(f.files.get(INDEX_PATH)!)
  if ("error" in index) throw new Error(index.error)
  expect(index.value.projects).toEqual([{ id: config().boardId, name: "Project", file: f.boardPath }])
  expect(JSON.parse(f.files.get(f.boardPath)!)).toMatchObject({
    boardId: config().boardId, projectId: config().boardId, projectName: "Project", version: 1,
  })
  const bound = await f.value()
  expect(bound).toMatchObject({ doc: local.doc, version: local.version, sync: { receipt: { head: secondHead }, pending: [] } })
  const id = bound?.sync?.config?.replica.id
  expect(id).toBeTruthy()
  await f.actions.bind()
  expect((await f.value())?.sync?.config?.replica.id).toBe(id)
  expect(f.calls.commits).toEqual([firstHead])
})

test("Seed refuses a populated remote, quarantined data, stale approval and a failed commit", async () => {
  for (const scenario of [
    { f: fixture(config("seed"), true), title: "Local card", error: "already exists" },
    { f: fixture(config("seed"), false), title: `Synthetic ${"ghp_"}${"a".repeat(36)}`, error: "quarantined" },
    { f: fixture({ ...config("seed"), approval: { head: secondHead, version: 1 } }, false), title: "Local card", error: "head changed" },
    { f: fixture(config("seed"), false, "commit"), title: "Local card", error: "branch moved" },
  ]) {
    await scenario.f.local(scenario.title)
    const before = await scenario.f.value()
    await expect(scenario.f.actions.bind()).rejects.toThrow(scenario.error)
    expect(await scenario.f.value()).toEqual(before)
    expect(scenario.f.calls.commits).toEqual(scenario.error === "branch moved" ? [firstHead] : [])
  }
})

test("Join uses the exact head, requires owner approval for replacement, and never publishes", async () => {
  const f = fixture({ ...config(), approval: { head: firstHead, version: 1 } }, true)
  const local = await f.local("Local card")
  await f.actions.bind()
  // The index and the project's board file, both read at the exact head.
  expect(f.calls.reads).toEqual([firstHead, firstHead])
  expect(f.calls.commits).toEqual([])
  expect(f.calls.backups).toEqual([{ doc: local.doc, version: 1 }])
  expect(await f.value()).toMatchObject({ board: { cards: [{ title: "Remote card" }] }, sync: { receipt: { head: firstHead } } })
  for (const [another, error] of [
    [fixture(config(), false), "no shared document"],
    [fixture(config(), true), "Confirm replacement"],
    [fixture(config(), true, "read"), "timed out"],
    [fixture(undefined, true), "Save owner settings"],
  ] as const) {
    await another.local("Local card")
    const before = await another.value()
    await expect(another.actions.bind()).rejects.toThrow(error)
    expect(await another.value()).toEqual(before)
    expect(another.calls.commits).toEqual([])
  }
})

test("a pre-existing duplicate saved board refuses Seed and Join before any remote read or publish", async () => {
  for (const mode of ["seed", "join"] as const) {
    const saved = config(mode)
    // The same board ID, repository and branch is one owner even when the
    // second entry carries a different configured path. It is paused too: a
    // saved duplicate still owns the board.
    for (const path of [saved.path, "boards/other-path.json"]) {
      const duplicate = { ...saved, path, paused: true, replica: { name: "Other project" } }
      const f = fixture({ [scope.projectID]: saved, "project-other": duplicate }, mode === "join")
      await f.local("Local card")
      const before = await f.value()
      await expect(f.actions.bind()).rejects.toThrow("already saved for another project")
      expect(f.calls).toEqual({ reads: [], commits: [], backups: [], writes: 1 })
      expect(await f.value()).toEqual(before)
    }
  }
})

test("a sibling project on the same repository does not block a Seed", async () => {
  const f = fixture({
    [scope.projectID]: config("seed"),
    "project-sibling": { ...config("seed"), boardId: "board-sibling-1", path: "boards/sibling.json" },
  }, false)
  await f.local("Local card")
  await f.actions.bind()
  expect(f.calls.commits).toEqual([firstHead])
})

// --- Repository-local Seed/Join and activation -------------------------------

const approvedRepo = { id: "424242", nameWithOwner: "acme/boards" }
const dataBranch = KANBAN_DATA_BRANCH
const codeBranch = "main"

async function tempDir(prefix: string) {
  await mkdir(cwd, { recursive: true })
  return mkdtemp(join(cwd, prefix))
}

function memoryServerStore() {
  const entries = new Map<string, StoredBoard>()
  const store: ServerStore = {
    get: async (key) => entries.get(key),
    set: async (key, value) => { entries.set(key, value) },
  }
  return { entries, store }
}

type RepoFixtureOptions = {
  /** Pre-register this project's board on the data branch. */
  remote?: boolean
  /** Whether the dedicated data branch exists at all. */
  dataBranch?: boolean
  preparedIndex?: string
  /** Use the unwrapped transport (the existing default-branch behaviour). */
  plain?: boolean
  discoveredDefault?: string
  repoLocal?: RepoLocalSync
}

/**
 * An in-memory two-branch repository: a `main` code branch and a dedicated
 * `kanban/data` data branch with exact-head compare-and-set. Every call is
 * recorded so a test can prove what crossed the transport.
 */
function repoFixture(options: RepoFixtureOptions = {}) {
  const boardId = config().boardId
  const projectName = "Project"
  let counter = 0
  const nextOid = () => (++counter).toString(16).padStart(40, "0")
  type Snapshot = { oid: string; files: Map<string, string> }
  const branches = new Map<string, Snapshot[]>()
  branches.set(codeBranch, [{ oid: nextOid(), files: new Map([["README.md", "# Boards\n"]]) }])
  if (options.dataBranch !== false) branches.set(dataBranch, [{ oid: nextOid(), files: new Map() }])
  if (options.preparedIndex) branches.get(dataBranch)![0]!.files.set(`${KANBAN_ROOT}/${INDEX_PATH}`, options.preparedIndex)
  const commits: { branch: string; expectedHead: string; head: string; paths: string[] }[] = []
  const reads: { branch: string; path: string }[] = []
  const locateCalls: string[] = []
  const history = (branch: string) => {
    const found = branches.get(branch)
    if (!found) throw new GitHubError("missing")
    return found
  }
  const find = (oid: string) => {
    for (const list of branches.values()) {
      const snapshot = list.find((item) => item.oid === oid)
      if (snapshot) return snapshot
    }
    return undefined
  }
  const transport: GitHubTransport = {
    async locate(name) { locateCalls.push(name); return { repo: approvedRepo, defaultBranch: options.discoveredDefault ?? codeBranch } },
    async repo(ref) {
      if (ref.id !== approvedRepo.id || ref.nameWithOwner !== approvedRepo.nameWithOwner) throw new GitHubError("missing")
      return { id: approvedRepo.id, private: true, defaultBranch: codeBranch }
    },
    async head(_ref, branch) { return branches.has(branch) ? history(branch).at(-1)!.oid : null },
    async read(_ref, branch, path, commit) {
      reads.push({ branch, path })
      const list = history(branch)
      const snapshot = commit === undefined ? list.at(-1)! : list.find((item) => item.oid === commit)
      const text = snapshot?.files.get(path)
      if (!snapshot || text === undefined) throw new GitHubError("missing")
      return { text, commit: snapshot.oid, blob: `blob:${path}` }
    },
    async proveAbsent(_ref, path, commit) {
      const snapshot = find(commit)
      if (!snapshot) throw new GitHubError("missing")
      if (snapshot.files.has(path)) throw new GitHubError("unsafe")
    },
    async commit(_ref, request) {
      const list = history(request.branch)
      const current = list.at(-1)!
      if (request.expectedHead !== current.oid) throw new GitHubError("conflict")
      const files = request.files ?? [{ path: request.path, text: request.text }]
      const next = new Map(current.files)
      for (const file of files) next.set(file.path, file.text)
      const snapshot = { oid: nextOid(), files: next }
      list.push(snapshot)
      commits.push({ branch: request.branch, expectedHead: request.expectedHead, head: snapshot.oid,
        paths: files.map((file) => file.path) })
      return { head: snapshot.oid }
    },
    async check() { return { connected: true, private: true, account: "fixture", writeAccess: "verified" } },
    async assertDescendant(_ref, previous, current) {
      if (previous === current) return
      const list = history(dataBranch)
      const index = list.findIndex((item) => item.oid === current)
      if (index < 0 || !list.slice(0, index).some((item) => item.oid === previous)) throw new GitHubError("unsafe")
    },
  }
  if (options.remote) {
    const stamp = "1970-01-01T00:00:00.000Z"
    const created = addProject(emptyIndex(stamp), { id: boardId, name: projectName }, stamp)
    if ("error" in created) throw new Error(created.error)
    const source = projectBoard(cardBoard("Remote card")).board
    const wire = JSON.parse(encodeRemote(boardId, source, {}, [])) as { updatedAt: string }
    const snapshot = history(dataBranch)[0]!
    snapshot.files.set(`${KANBAN_ROOT}/${INDEX_PATH}`, encodeIndex(created.index))
    snapshot.files.set(`${KANBAN_ROOT}/${created.entry.file}`, JSON.stringify({ schema: 2, projectId: boardId, projectName,
      version: 1, updatedAt: wire.updatedAt, boardId, board: source, accepted: {}, conflicts: [] }))
  }
  const scopedTransport = repoLocalTransport({ transport, repo: approvedRepo, branch: dataBranch })
  const { store } = memoryServerStore()
  const replicaId = randomUUID()
  const bound = workerStore(store, scope.projectID, async ({ name }) => ({
    version: 1, replicaId, name, createdAt: "1970-01-01T00:00:00.000Z",
  }))
  let currentConfig: SyncConfig | undefined
  const authority = { project: scope.projectID, checkout: cwd, repo: approvedRepo, branch: dataBranch }
  const repoLocal: RepoLocalSync = options.repoLocal ?? { mode: "scoped", authority }
  const actions = bindingActions({
    transport: options.plain ? transport : scopedTransport,
    store: bound,
    readConfig: async () => currentConfig && validateConfig(currentConfig),
    readProjects: async () => currentConfig ? { [scope.projectID]: validateConfig(currentConfig) } : {},
    projectKey: scope.projectID, projectName, makeBoardId: () => boardId, changed: () => {},
    backup: async () => "fixture.json", repoLocal,
  })
  return {
    actions, commits, reads, locateCalls, transport, bound,
    branches: () => [...branches.keys()],
    files: (branch: string) => new Map(history(branch).at(-1)!.files),
    head: (branch: string) => history(branch).at(-1)!.oid,
    setConfig: (value: SyncConfig | undefined) => { currentConfig = value },
    value: () => read(store, scope.projectID),
    local: (title: string) => write(store, scope.projectID, cardBoard(title), 0),
  }
}

test("without repository-local authority the existing GitHub preview is unchanged", async () => {
  const f = repoFixture({ plain: true, repoLocal: { mode: "default" } })
  await f.local("Local card")
  const preview = await f.actions.preview({ repository: approvedRepo.nameWithOwner, branch: codeBranch })
  expect(f.locateCalls).toEqual([approvedRepo.nameWithOwner])
  expect(preview.config).toMatchObject({ repo: approvedRepo, branch: codeBranch, path: "board.json" })
  expect(preview.remotePresent).toBe(false)
  expect(f.commits).toEqual([])
})

test("repo-local preview and Seed use the approved identity on the fixed data branch", async () => {
  const f = repoFixture({ preparedIndex: encodeIndex(emptyIndex("2026-11-27T10:00:00.000Z")) })
  await f.local("Local card")
  await expect(f.actions.preview({ repository: "", branch: dataBranch, boardId: "board-removed" }))
    .rejects.toThrow("no longer registered")
  expect(f.commits).toEqual([])
  const preview = await f.actions.preview({ repository: approvedRepo.nameWithOwner, branch: dataBranch })
  // The approved identity is the target: no repository lookup ever runs.
  expect(f.locateCalls).toEqual([])
  expect(preview).toMatchObject({
    config: { repo: approvedRepo, branch: dataBranch, path: "board.json", repoLocal: true },
    remotePresent: false, reconnect: false, head: f.head(dataBranch),
  })
  expect(f.commits).toEqual([])
  expect(f.reads.length).toBeGreaterThan(0)
  expect(f.reads.every((entry) => entry.branch === dataBranch && entry.path.startsWith(`${KANBAN_ROOT}/`))).toBe(true)
  const mixedCase = { ...approvedRepo, nameWithOwner: approvedRepo.nameWithOwner.toUpperCase() }
  f.setConfig({ ...preview.config, repo: mixedCase, mode: "seed" })
  await f.actions.bind()
  expect(f.commits).toHaveLength(1)
  expect(f.commits[0]).toMatchObject({ branch: dataBranch, expectedHead: preview.head })
  expect(f.commits[0]!.paths).toEqual([`${KANBAN_ROOT}/${INDEX_PATH}`, `${KANBAN_ROOT}/boards/project.json`])
  const saved = await f.value()
  expect(saved?.sync?.config).toMatchObject({ repo: mixedCase, branch: dataBranch, repoLocal: true })
  expect(saved?.sync?.receipt.head).toBe(f.commits[0]!.head)
})

test("repo-local Join adopts the registered board at the exact data head and never publishes", async () => {
  const f = repoFixture({ remote: true })
  await f.local("Local card")
  const automatic = await f.actions.preview({ repository: "", branch: dataBranch })
  expect(automatic.config).toMatchObject({ repo: approvedRepo, branch: dataBranch, repoLocal: true, boardId: config().boardId })
  expect(automatic.remotePresent).toBe(true)
  expect(f.commits).toEqual([])
  const preview = await f.actions.preview({
    repository: approvedRepo.nameWithOwner, branch: dataBranch, boardId: config().boardId,
  })
  expect(preview.selection).toMatchObject({ required: false, projects: [{ id: config().boardId }] })
  expect(preview.remotePresent).toBe(true)
  expect(f.locateCalls).toEqual([])
  f.setConfig({ ...preview.config, mode: "join", approval: { head: preview.head, version: preview.version } })
  await f.actions.bind()
  expect(f.commits).toEqual([])
  expect((await f.value())?.board.cards.map((card) => card.title)).toEqual(["Remote card"])
})

test("repo-local preview and bind refuse without an owner approval before any remote call", async () => {
  const discovered = repoFixture({ plain: true, repoLocal: { mode: "default" }, discoveredDefault: dataBranch })
  await expect(discovered.actions.preview({ repository: approvedRepo.nameWithOwner, branch: "" }))
    .rejects.toThrow("owner-approved repository identity")
  expect(discovered.locateCalls).toEqual([approvedRepo.nameWithOwner])
  expect(discovered.reads).toEqual([])
  for (const repoLocal of [
    { mode: "default" },
    { mode: "blocked", reason: "No approved repository for this checkout." },
  ] as const) {
    const f = repoFixture({ repoLocal })
    const message = repoLocal.mode === "blocked" ? repoLocal.reason : "owner-approved repository identity"
    await expect(f.actions.preview({ repository: "", branch: dataBranch })).rejects.toThrow(message)
    await expect(f.actions.preview({ repository: approvedRepo.nameWithOwner, branch: dataBranch })).rejects.toThrow(message)
    f.setConfig({ ...config("join"), repo: approvedRepo, branch: dataBranch })
    await expect(f.actions.bind()).rejects.toThrow(message)
    expect(f.reads).toEqual([])
    expect(f.commits).toEqual([])
    expect(f.locateCalls).toEqual([])
  }
})

test("a foreign repository, branch or saved connection is refused before any remote call", async () => {
  const f = repoFixture()
  await expect(f.actions.preview({ repository: "acme/other", branch: dataBranch }))
    .rejects.toThrow("outside the repository-local scope")
  await expect(f.actions.preview({ repository: approvedRepo.nameWithOwner, branch: codeBranch }))
    .rejects.toThrow("fixed kanban/data branch")
  f.setConfig({ ...config("join"), repo: { id: "999", nameWithOwner: "acme/other" }, branch: dataBranch })
  await expect(f.actions.preview()).rejects.toThrow("outside the repository-local scope")
  expect(f.reads).toEqual([])
  expect(f.commits).toEqual([])
  expect(f.locateCalls).toEqual([])
})

test("a missing data branch is reported and never created", async () => {
  const f = repoFixture({ dataBranch: false })
  const before = f.branches()
  await expect(f.actions.preview({ repository: approvedRepo.nameWithOwner, branch: dataBranch }))
    .rejects.toThrow(new GitHubError("missing").message)
  expect(f.branches()).toEqual(before)
  expect(f.commits).toEqual([])
})

test("a refused repository-local binding leaves the saved board and remote untouched", async () => {
  const f = repoFixture({ remote: true, repoLocal: { mode: "default" } })
  await f.local("Local card")
  f.setConfig({ ...config("join"), repo: approvedRepo, branch: dataBranch })
  const before = await f.value()
  const remoteBefore = Object.fromEntries(f.files(dataBranch))
  await expect(f.actions.bind()).rejects.toThrow("owner-approved repository identity")
  expect(await f.value()).toEqual(before)
  expect(Object.fromEntries(f.files(dataBranch))).toEqual(remoteBefore)
  expect(f.commits).toEqual([])
})

test("activation keeps a legacy or retained binding and blocks an unapproved data branch", async () => {
  const home = await tempDir("kanban-activation-")
  const file = join(home, "sync.json")
  const authority = { project: scope.projectID, checkout: cwd, repo: approvedRepo, branch: dataBranch } as const
  const { entries, store } = memoryServerStore()
  const legacy = { ...config("join"), branch: codeBranch }
  const dataConfig = { ...config("join"), repo: approvedRepo, branch: dataBranch, repoLocal: true as const }
  const state = (saved: SyncConfig, receipt = { head: null as string | null, opIds: [] as string[] }): StoredBoard => ({
    doc, version: 1,
    sync: { pending: [], conflicts: [], receipt, nextSeq: 1, recovery: [], resolvedConflicts: [],
      quarantined: [], privateBackups: [], config: saved },
  })
  try {
    // No owner setting and no saved board: the approval is the explicit opt-in.
    expect(await resolveRepoLocalActivation({ projectKey: scope.projectID, store, file, authority }))
      .toEqual({ mode: "scoped", authority })
    // Nothing approved and nothing configured: the default path is unchanged.
    expect(await resolveRepoLocalActivation({ projectKey: scope.projectID, store, file }))
      .toEqual({ mode: "default" })

    // A saved legacy binding is never moved to the scoped transport.
    entries.set(`board.${scope.projectID}`, state(legacy))
    expect(await resolveRepoLocalActivation({ projectKey: scope.projectID, store, file, authority }))
      .toEqual({ mode: "default" })
    expect((await read(store, scope.projectID))?.sync?.config?.branch).toBe(codeBranch)

    // Owner settings naming the data branch without approval: blocked, not plain.
    await writeFile(file, JSON.stringify({ version: 1, projects: { [scope.projectID]: dataConfig } }))
    expect(await resolveRepoLocalActivation({ projectKey: scope.projectID, store, file })).toMatchObject({ mode: "blocked" })

    // Same branch name, ordinary binding from before scoped sync existed.
    // Adding an approval cannot reinterpret its saved history.
    const old = { ...config("join"), repo: approvedRepo, branch: dataBranch }
    entries.set(`board.${scope.projectID}`, state(old))
    expect(await resolveRepoLocalActivation({ projectKey: scope.projectID, store, file, authority }))
      .toMatchObject({ mode: "blocked" })
    await writeFile(file, JSON.stringify({ version: 1, projects: { [scope.projectID]: old } }))
    expect(await resolveRepoLocalActivation({ projectKey: scope.projectID, store, file })).toEqual({ mode: "default" })
    expect(await resolveRepoLocalActivation({ projectKey: scope.projectID, store, file, authority })).toEqual({ mode: "default" })
    await writeFile(file, JSON.stringify({ version: 1, projects: { [scope.projectID]: dataConfig } }))
    // A matching saved data binding resumes on the scoped transport.
    entries.set(`board.${scope.projectID}`, state(dataConfig))
    expect(await resolveRepoLocalActivation({ projectKey: scope.projectID, store, file, authority }))
      .toEqual({ mode: "scoped", authority })

    // A foreign saved binding is blocked, never redirected.
    entries.set(`board.${scope.projectID}`, state({ ...dataConfig, repo: { id: "999", nameWithOwner: "acme/other" } }))
    expect(await resolveRepoLocalActivation({ projectKey: scope.projectID, store, file, authority }))
      .toMatchObject({ mode: "blocked" })

    // Retained history without a config is never adopted by the new scope. The
    // predicate is the same one binding uses: receipts (head or opIds),
    // conflicts and an installation identity all count.
    const retainedVariants: ((sync: NonNullable<StoredBoard["sync"]>) => void)[] = [
      (sync) => { sync.receipt = { head: "a".repeat(40), opIds: [] } },
      (sync) => { sync.receipt = { head: null, opIds: ["replica-a:1:aaaaaaaa"] } },
      (sync) => { sync.conflicts = [{ id: "conflict" } as never] },
      (sync) => { sync.installIdentity = 1 },
    ]
    for (const retain of retainedVariants) {
      const saved = state(dataConfig)
      delete saved.sync!.config
      retain(saved.sync!)
      entries.set(`board.${scope.projectID}`, saved)
      expect(await resolveRepoLocalActivation({ projectKey: scope.projectID, store, file, authority }))
        .toMatchObject({ mode: "blocked" })
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("a blocked activation registers the project but makes no GitHub call", async () => {
  const home = await tempDir("kanban-blocked-")
  const calls: string[] = []
  const refuse = (name: string) => async () => { calls.push(name); throw new GitHubError("unsafe") }
  const transport = {
    repo: refuse("repo"), head: refuse("head"), read: refuse("read"), commit: refuse("commit"),
    check: refuse("check"), assertDescendant: refuse("assertDescendant"),
  } as unknown as GitHubTransport
  const { store } = memoryServerStore()
  const sync = setupProjectSync(scope.projectID, store, { emit: () => {}, changed: () => {} }, undefined, {
    file: join(home, "sync.json"),
    repoLocal: { mode: "blocked", reason: "No approved repository for this checkout." },
    transport,
    now: () => 0, jitter: () => 0,
    sleep: (_ms, signal) => new Promise<void>((resolve) => {
      if (signal.aborted) return resolve()
      signal.addEventListener("abort", () => resolve(), { once: true })
    }),
  })
  try {
    await sync.idle()
    expect(calls).toEqual([])
    expect(sync.status().state).toBe("off")
    const file = join(home, "sync.json")
    const ordinary = setupProjectSync(scope.projectID, store, { emit: () => {}, changed: () => {} },
      undefined, { file, transport })
    try {
      await ordinary.idle()
      // Settings changed after setup must not turn an ordinary worker into
      // an unscoped reader or publisher on the reserved data branch.
      await writeFile(file, JSON.stringify({ version: 1, projects: {
        [scope.projectID]: { ...config("join"), repo: approvedRepo, branch: dataBranch },
      } }))
      await expect(ordinary.layout()).rejects.toThrow("approved sync scope")
      await expect(ordinary.register()).rejects.toThrow("approved sync scope")
      expect(calls).toEqual([])
    } finally { await ordinary.release() }
  } finally {
    await sync.release()
    await rm(home, { recursive: true, force: true })
  }
})

test("syncInfo picks up a new exact approval once and releases both worker owners", async () => {
  const home = await tempDir("kanban-hot-")
  const checkout = join(home, "checkout")
  const previous = process.env.OPENCODE_KANBAN_HOME
  process.env.OPENCODE_KANBAN_HOME = home
  try {
    await mkdir(checkout)
    execFileSync("git", ["init", "-q"], { cwd: checkout, windowsHide: true })
    await writeFile(join(checkout, ".gitignore"), ".kanban/\n")
    const file = join(home, "repo-local.json")
    const approval = JSON.stringify({ version: 1, projects: { [scope.projectID]: { checkout, repo: approvedRepo } } })
    const events: string[] = []
    const plugin = defineServerPlugin((key, store, callbacks, directory, options) => {
      const mode = options!.repoLocal!.mode
      events.push(`start:${mode}`)
      const handle = setupProjectSync(key, store, callbacks, directory, {
        ...options, transport: {} as GitHubTransport, sleep: workerClock().sleep,
      })
      return { ...handle, release() { events.push(`release:${mode}`); return handle.release() } }
    })
    type Routes = Record<"syncInfo" | "syncPreview" | "syncBind" | "syncNow" | "syncReload" | "syncDisconnect" | "syncLayout" | "syncStatus",
      (input: { sessionID: string }, rpc: unknown) => Effect.Effect<{ approvedDataBranch?: string }>>
    let routes!: Routes
    const context = {
      options: { planning: false },
      location: { directory: checkout, project: { id: scope.projectID, directory: checkout } },
      storage: { get: () => Effect.succeed(undefined), set: () => Effect.die("unexpected write") },
      session: { get: ({ sessionID }: { sessionID: string }) => Effect.succeed({
        projectID: sessionID === scope.sessionID ? scope.projectID : "alias", location: { directory: checkout },
      }) },
      rpc: { register: (_definition: unknown, handlers: Routes) => Effect.sync(() => {
        routes = handlers
        return { events: { emit: () => Effect.void } }
      }) },
      tool: { transform: () => Effect.void },
    } as unknown as Parameters<typeof plugin.effect>[0]
    const rpc = { error: (_code: string, reason: string) => new Error(reason) }
    const info = (sessionID = scope.sessionID) => Effect.runPromise(routes.syncInfo({ sessionID }, rpc))
    await Effect.runPromise(Effect.scoped(plugin.effect(context).pipe(Effect.andThen(Effect.promise(async () => {
      expect((await info()).approvedDataBranch).toBeUndefined()
      await writeFile(file, approval)
      await expect(info("alias")).rejects.toThrow("exact project")
      expect(events).toEqual(["start:default"])
      const answers = await Promise.all([info(), info(), info()])
      expect(answers.map(answer => answer.approvedDataBranch)).toEqual([dataBranch, dataBranch, dataBranch])
      for (const name of ["syncInfo", "syncPreview", "syncBind", "syncNow", "syncReload", "syncDisconnect", "syncLayout", "syncStatus"] as const) {
        await expect(Effect.runPromise(routes[name]({ sessionID: "alias" }, rpc))).rejects.toThrow("exact project")
      }
      expect(events).toEqual(["start:default", "start:scoped", "release:default"])
      expect(await readFile(file, "utf8")).toBe(approval)
      expect(await readdir(home)).toEqual(["checkout", "repo-local.json"])
    })))))
    expect(events.at(-1)).toBe("release:scoped")
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_KANBAN_HOME
    else process.env.OPENCODE_KANBAN_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
})

test("a default-location setup leaves a data-branch project to its own scoped checkout", async () => {
  const home = await tempDir("kanban-persistent-")
  const previous = process.env.OPENCODE_KANBAN_HOME
  process.env.OPENCODE_KANBAN_HOME = home
  try {
    const main = { ...config("join"), boardId: "board-main-1" }
    const dataConfig = { ...config("join"), boardId: "board-data-1", repo: approvedRepo, branch: dataBranch, repoLocal: true }
    await mkdir(home, { recursive: true })
    await writeFile(join(home, "sync.json"), JSON.stringify({ version: 1, projects: {
      "project-legacy": main, "project-repo": dataConfig,
      "project-legacy-data": { ...main, branch: dataBranch },
    } }))
    const activated: { project: string; persistent?: boolean }[] = []
    const activate = (project: string, _store: unknown, _callbacks: unknown, _checkout?: string,
      overrides: { persistent?: boolean } = {}) => {
      activated.push({ project, persistent: overrides.persistent })
      return { status: () => OFF_STATUS, now() {}, reload() {}, release() {}, localWrite() {},
        info: async () => ({}), preview: async () => ({}), bind: async () => {}, disconnect: async () => {} }
    }
    const plugin = defineServerPlugin(activate as unknown as Parameters<typeof defineServerPlugin>[0])
    const entries = new Map<string, StoredBoard>()
    let close!: () => void
    const end = new Promise<void>((resolve) => { close = resolve })
    const context = {
      options: { planning: false },
      location: { directory: home, project: { id: "global", directory: home } },
      storage: {
        get: (key: string) => Effect.sync(() => entries.get(key)),
        set: (key: string, value: unknown) => Effect.sync(() => { entries.set(key, value as StoredBoard) }),
      },
      session: { get: () => Effect.succeed({ projectID: "global", title: "fixture", location: { directory: home } }) },
      rpc: { register: (_definition: unknown, _routes: unknown) => Effect.sync(() => ({ events: { emit: () => Effect.void } })) },
      tool: { transform: () => Effect.void },
    } as unknown as Parameters<ReturnType<typeof defineServerPlugin>["effect"]>[0]
    const done = Effect.runPromise(Effect.scoped(plugin.effect(context).pipe(
      Effect.andThen(Effect.promise(() => end)),
    )))
    const deadline = Date.now() + 5_000
    while (!activated.some((entry) => entry.persistent) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    // The default location never claims the data-branch project with a plain
    // transport; its own checkout activates it with the scoped one.
    expect(activated.map((entry) => entry.project)).not.toContain("project-repo")
    expect(activated.filter((entry) => entry.persistent).map((entry) => entry.project)).toEqual(["project-legacy", "project-legacy-data"])
    close()
    await done
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_KANBAN_HOME
    else process.env.OPENCODE_KANBAN_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
})

// --- Registry target arbitration ---------------------------------------------

/** Manual clock for scheduled workers: no test waits on a real timer. */
function workerClock() {
  let time = 0
  const sleepers = new Map<() => void, number>()
  const workers = new Set<{ idle: () => Promise<void> }>()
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
    track<T extends { idle: () => Promise<void> }>(worker: T) { workers.add(worker); return worker },
    async settle() { for (const worker of workers) await worker.idle() },
  }
}

const scopedMode = (repo = approvedRepo): RepoLocalSync =>
  ({ mode: "scoped", authority: { project: scope.projectID, checkout: cwd, repo, branch: dataBranch } })

test("normal and persistent owners resume only the pinned creator or join and cannot fall back after approval removal", async () => {
  for (const persistent of [false, true]) for (const mode of ["join", "seed"] as const) {
    const home = await tempDir("kanban-moved-")
    const file = join(home, "sync.json")
    const moved = join(home, "moved-layout.json")
    const lock = join(home, "moved-layout.lock.json")
    const owner = config(mode)
    const mismatch = config(mode === "seed" ? "join" : "seed")
    const head = mode === "seed" ? secondHead : firstHead
    const published = "c".repeat(40)
    const approval = { boardId: owner.boardId, repo: owner.repo, branch: "main", migrationCommit: head }
    const settings = (value: unknown) => JSON.stringify({ version: 1, projects: { [scope.projectID]: value } })
    const f = fixture(owner, mode === "join")
    try {
      if (mode === "seed") await f.local("Local card")
      await f.actions.bind()
      expect(f.calls.commits.splice(0)).toEqual(mode === "seed" ? [firstHead] : [])
      const bound = (await f.store.get())!
      const saved = bound.sync!.config!
      expect(saved.mode).toBe(mode)
      expect(bound.sync!.receipt.head).toBe(head)
      expect(bound.sync!.remote).toBeDefined()
      await identityStore(scope.projectID, home)({ legacyId: saved.replica.id, name: saved.replica.name, used: new Set() })
      for (const [path, text] of [...f.files]) {
        f.files.delete(path)
        f.files.set(`.kanban/${path}`, text)
      }
      await writeFile(file, settings(owner))
      await writeFile(moved, settings(approval), { mode: 0o600 })
      await writeFile(lock, settings(approval), { mode: 0o600 })
      f.transport.proveAbsent = async (_repo, path, at) => {
        expect(at).toBe(head)
        expect(["boards", "receipts", "board.json"]).toContain(path)
        expect([...f.files.keys()].some(key => key === path || key.startsWith(`${path}/`))).toBe(false)
      }
      const clock = workerClock()
      const start = (key = scope.projectID) => setupProjectSync(key, f.store, { emit() {}, changed() {} }, undefined, {
        file, persistent, transport: f.transport, sleep: clock.sleep, now: clock.now, jitter: () => 0, log() {},
      })
      const identityPath = join(home, (await readdir(home)).find(name => name.startsWith("identity-"))!)
      const original = await readFile(identityPath, "utf8")
      await rm(identityPath)
      const readsBeforeStart = f.calls.reads.length
      for (const contents of [undefined, JSON.stringify({ ...JSON.parse(original), replicaId: randomUUID() })]) {
        if (contents) await writeFile(identityPath, contents, { mode: 0o600 })
        const refused = start()
        try {
          await refused.idle()
          expect(refused.status().state).toBe("needs-attention")
          await expect(refused.layout()).rejects.toThrow()
          expect(f.calls.reads.length).toBe(readsBeforeStart)
          expect((await f.value())?.sync?.config).toEqual(saved)
          if (contents) expect(await readFile(identityPath, "utf8")).toBe(contents)
          else expect((await readdir(home)).some(name => name.startsWith("identity-"))).toBe(false)
        } finally { await refused.release() }
      }
      await writeFile(identityPath, original)
      const pending = { head, version: bound.version }
      for (const bad of ["remote", "receipt", "mode", "owner approval", "saved approval"]) {
        const copy = structuredClone(bound)
        if (bad === "remote") delete copy.sync!.remote
        if (bad === "receipt") copy.sync!.receipt.head = null
        if (bad === "saved approval") copy.sync!.config!.approval = pending
        await f.store.set(scope.projectID, copy)
        await writeFile(file, settings(bad === "mode" ? mismatch : bad === "owner approval" ? { ...owner, approval: pending } : owner))
        const refused = start()
        try {
          await refused.idle()
          expect(refused.status().state).toBe("needs-attention")
          await expect(refused.layout()).rejects.toThrow()
          await expect(refused.bind()).rejects.toThrow()
          expect(f.calls.reads.length).toBe(readsBeforeStart)
          expect(f.calls.commits).toEqual([])
          expect(await f.store.get()).toEqual(copy)
        } finally { await refused.release() }
      }
      await f.store.set(scope.projectID, bound)
      await writeFile(file, settings({ ...mismatch, paused: true }))
      const paused = start()
      try {
        await paused.idle()
        expect(paused.status().state).toBe("paused")
        expect((await f.value())?.sync?.config?.mode).toBe(mode)
        await writeFile(file, settings(mismatch))
        paused.reload()
        await paused.idle()
        expect(paused.status().state).toBe("needs-attention")
        expect(f.calls.reads.length).toBe(readsBeforeStart)
      } finally { await paused.release() }
      await writeFile(file, settings(owner))
      const sync = start()
      try {
        await sync.idle()
        expect(sync.status().state).toBe("connected")
        expect(await sync.layout()).toMatchObject({ registered: true, file: f.boardPath, branch: "main" })
        expect((await f.value())?.sync?.config).toEqual(saved)
        await expect(sync.preview()).rejects.toThrow()
        await expect(sync.bind()).rejects.toThrow()
        await expect(sync.register()).rejects.toThrow()
        await expect(sync.migrateLegacy()).rejects.toThrow()
        const current = (await f.value())!
        const edited = createCard(current.board, { title: "Queued edit" }, defaultEnv("Fixture")).board
        await write(f.store, scope.projectID, edited, current.version)
        f.transport.commit = async (_repo, request) => {
          f.calls.commits.push(request.expectedHead)
          expect(request.branch).toBe("main")
          expect(request.files?.map(item => item.path)).toEqual([`.kanban/${f.boardPath}`])
          expect(request.files?.[0]?.text).toContain("Queued edit")
          return { head: published }
        }
        sync.now()
        await sync.idle()
        expect(f.calls.commits).toEqual([head])
        expect((await f.value())?.sync).toMatchObject({ config: saved, pending: [], receipt: { head: published } })
        for (const bad of ["{", settings({ ...approval, boardId: "other-board" }), settings({ ...approval, migrationCommit: published })]) {
          await writeFile(moved, bad)
          await expect(sync.layout()).rejects.toThrow()
        }
        await writeFile(moved, settings(approval))
        await writeFile(file, settings(mismatch))
        await expect(sync.layout()).rejects.toThrow()
        await writeFile(file, settings(owner))
        await rm(moved)
        await expect(sync.layout()).rejects.toThrow()
        expect(f.calls.commits).toEqual([head])
      } finally { await sync.release() }
      const reads = f.calls.reads.length
      const blockedRestart = async () => {
        const restarted = start()
        try {
          await restarted.idle()
          expect(restarted.status().state).toBe("needs-attention")
          await expect(restarted.layout()).rejects.toThrow()
          await expect(restarted.bind()).rejects.toThrow()
          expect(f.calls.reads.length).toBe(reads)
        } finally { await restarted.release() }
      }
      await blockedRestart()
      await writeFile(moved, settings(approval), { mode: 0o600 })
      await rm(lock)
      await blockedRestart()
      await writeFile(lock, "{", { mode: 0o600 })
      await blockedRestart()
      await writeFile(lock, settings({ ...approval, migrationCommit: published }))
      await blockedRestart()
      await writeFile(lock, settings(approval))
      const duplicate = (paused: boolean) => JSON.stringify({ version: 1, projects: {
        [scope.projectID]: owner, duplicate: { ...owner, paused },
      } })
      await writeFile(file, duplicate(true))
      const other = start("duplicate")
      try {
        await other.idle()
        expect(other.status().state).toBe("paused")
        await expect(other.layout()).rejects.toThrow()
        await writeFile(file, duplicate(false))
        other.reload()
        await other.idle()
        expect(other.status().state).toBe("needs-attention")
        await expect(other.bind()).rejects.toThrow()
        expect(f.calls.reads.length).toBe(reads)
        expect(f.calls.commits).toEqual([head])
      } finally { await other.release() }
    } finally { await rm(home, { recursive: true, force: true }) }
  }
})

test("a missing settings entry never displaces the current moved approval through server wiring", async () => {
  const home = await tempDir("kanban-moved-probe-")
  const file = join(home, "sync.json")
  const missing = join(home, "missing.json")
  const owner = config("join")
  const f = fixture(owner, true)
  const settings = (value: unknown) => JSON.stringify({ version: 1, projects: { [scope.projectID]: value } })
  const clock = workerClock()
  const seen: string[] = []
  try {
    await f.actions.bind()
    const bound = (await f.store.get())!
    const saved = bound.sync!.config!
    const head = bound.sync!.receipt.head!
    await identityStore(scope.projectID, home)({ legacyId: saved.replica.id, name: saved.replica.name, used: new Set() })
    for (const [path, text] of [...f.files]) {
      f.files.delete(path)
      f.files.set(`.kanban/${path}`, text)
    }
    const approval = { boardId: owner.boardId, repo: owner.repo, branch: "main", migrationCommit: head }
    for (const name of ["moved-layout.json", "moved-layout.lock.json"]) {
      await writeFile(join(home, name), settings(approval), { mode: 0o600 })
    }
    await writeFile(file, settings(owner))
    // The second location has no project entry: its settings read resolves
    // undefined, which the old usability check accepted as current.
    await writeFile(missing, JSON.stringify({ version: 1, projects: {} }))
    f.transport.proveAbsent = async (_repo, path, at) => {
      expect(at).toBe(head)
      expect(["boards", "receipts", "board.json"]).toContain(path)
    }
    const currentStore: ServerStore = {
      get: async (key) => { seen.push("current"); return f.store.get(key) },
      set: async (key, value) => { await f.store.set(key, value) },
    }
    const staleStore: ServerStore = {
      get: async () => { seen.push("stale"); return undefined },
      set: async () => { throw new Error("the stale location must never write") },
    }
    const start = (store: ServerStore, settingsFile: string) => setupProjectSync(scope.projectID, store,
      { emit() {}, changed() {} }, undefined, {
        file: settingsFile, transport: f.transport, sleep: clock.sleep, now: clock.now, jitter: () => 0, log() {},
      })
    const current = start(currentStore, file)
    try {
      await current.idle()
      const stale = start(staleStore, missing)
      try {
        await stale.idle()
        clock.advance(30_000)
        await stale.idle()
        // The strict probe rejected the newer location's missing settings entry,
        // so the worker keeps reading through the older, current owner.
        expect(seen).toContain("current")
        expect(seen).not.toContain("stale")
      } finally { await stale.release() }
    } finally { await current.release() }
  } finally { await rm(home, { recursive: true, force: true }) }
})

test("a moved join never creates or replaces a missing, conflicting or already-used installation identity", async () => {
  const home = await tempDir("kanban-identity-")
  try {
    const readOnly = existingIdentityStore(scope.projectID, home)
    const request = { name: "Fixture", boundId: randomUUID(), used: new Set<string>() }
    await expect(readOnly(request)).rejects.toThrow()
    expect(await readdir(home)).toEqual([])
    const other = await identityStore(scope.projectID, home)(request)
    const path = join(home, (await readdir(home))[0]!)
    const original = await readFile(path, "utf8")
    await expect(readOnly(request)).rejects.toThrow()
    request.used.add(other.replicaId)
    await expect(readOnly(request)).rejects.toThrow()
    expect(await readOnly({ ...request, boundId: other.replicaId })).toEqual(other)
    expect(await readFile(path, "utf8")).toBe(original)
    expect(await readdir(home)).toHaveLength(1)
  } finally { await rm(home, { recursive: true, force: true }) }
})

test("a pre-move queue follows the migration, honours accepted IDs and checks pause after the final head read", async () => {
  for (const scenario of ["publish", "accepted", "pause"]) {
    const home = await tempDir("kanban-queue-")
    const owner = config()
    const file = join(home, "sync.json")
    const f = fixture(owner, true)
    const settings = (value: unknown) => JSON.stringify({ version: 1, projects: { [scope.projectID]: value } })
    try {
      await f.actions.bind()
      const prior = (await f.value())!
      const saved = prior.sync!.config!
      const edited = createCard(prior.board, { title: "Before migration" }, defaultEnv("Fixture")).board
      await write(f.store, scope.projectID, edited, prior.version)
      const queued = (await f.value())!.sync!
      const ids = queued.pending.map(op => op.id)
      expect(ids.length).toBeGreaterThan(0)
      expect(queued.receipt.head).toBe(firstHead)
      await identityStore(scope.projectID, home)({ legacyId: saved.replica.id, name: saved.replica.name, used: new Set() })
      if (scenario === "accepted") {
        const board = JSON.parse(f.files.get(f.boardPath)!)
        f.files.set(f.boardPath, JSON.stringify({ ...board, board: projectBoard(edited).board,
          accepted: { [saved.replica.id!]: { ids } } }))
      }
      for (const [path, text] of [...f.files]) {
        f.files.delete(path)
        f.files.set(`.kanban/${path}`, text)
      }
      const approval = settings({ boardId: owner.boardId, repo: owner.repo, branch: "main", migrationCommit: secondHead })
      for (const path of ["moved-layout.json", "moved-layout.lock.json"]) {
        await writeFile(join(home, path), approval, { mode: 0o600 })
      }
      await writeFile(file, settings(owner))
      const ancestry: string[][] = []
      let heads = 0
      const published = "c".repeat(40)
      const transport: GitHubTransport = {
        ...f.transport,
        async head() {
          if (++heads === 2 && scenario === "pause") await writeFile(file, settings({ ...owner, paused: true }))
          return secondHead
        },
        async assertDescendant(_repo, from, to) { ancestry.push([from, to]) },
        async proveAbsent(_repo, path, at) {
          expect(at).toBe(secondHead)
          expect(["boards", "receipts", "board.json"]).toContain(path)
        },
        async read(repo, branch, path, at) {
          expect(at).toBe(secondHead)
          return { ...await f.transport.read(repo, branch, path, at), commit: secondHead }
        },
        async commit(_repo, request) {
          f.calls.commits.push(request.expectedHead)
          expect(request.files?.map(item => item.path)).toEqual([`.kanban/${f.boardPath}`])
          expect(JSON.parse(request.files![0]!.text).accepted[saved.replica.id!].ids).toEqual(ids)
          return { head: published }
        },
      }
      const clock = workerClock()
      const sync = setupProjectSync(scope.projectID, f.store, { emit() {}, changed() {} }, undefined, {
        file, transport, sleep: clock.sleep, now: clock.now, jitter: () => 0, log() {},
      })
      try {
        await sync.idle()
        expect(ancestry).toEqual([[firstHead, secondHead]])
        const after = (await f.value())!
        expect(after.sync!.config!.replica.id).toBe(saved.replica.id)
        expect(after.board.cards.filter(card => card.title === "Before migration")).toHaveLength(1)
        expect(f.calls.commits).toEqual(scenario === "publish" ? [secondHead] : [])
        expect(after.sync!.receipt.head).toBe(scenario === "publish" ? published : secondHead)
        if (scenario === "pause") {
          expect((await readConfigFile(file))[scope.projectID]?.paused).toBe(true)
          expect(after.sync!.pending.map(op => op.id)).toEqual(ids)
          sync.reload()
          await sync.idle()
          expect(sync.status().state).toBe("paused")
          expect(f.calls.commits).toEqual([])
        } else {
          expect(after.sync!.pending).toEqual([])
          expect(after.sync!.receipt.opIds).toEqual(ids)
        }
      } finally { await sync.release() }
    } finally { await rm(home, { recursive: true, force: true }) }
  }
})

/**
 * Registry fixture: each owner gets its own server store that only records
 * which owner the active worker reads through. No remote call is possible, so
 * the recorded sequence is exactly the worker ownership over time.
 */
function registryFixture() {
  const seen: string[] = []
  const clock = workerClock()
  const ownerStore = (label: string): ServerStore => ({
    get: async () => { seen.push(`${label}:get`); return undefined },
    set: async () => { seen.push(`${label}:set`) },
  })
  const start = (label: string, options: {
    file: string; repoLocal?: RepoLocalSync; persistent?: boolean; store?: ServerStore
  }) => {
    const sync = setupProjectSync(scope.projectID, options.store ?? ownerStore(label),
      { emit: () => {}, changed: () => {} }, cwd, {
        file: options.file, transport: {} as GitHubTransport, repoLocal: options.repoLocal,
        persistent: options.persistent, now: clock.now, sleep: clock.sleep, jitter: () => 0, log: () => {},
      })
    clock.track(sync)
    return sync
  }
  return { seen, clock, start }
}

test("separate Desktop module loads share one project worker and wake it from either location", async () => {
  const background = await import("../src/sync/registry")
  const checkout = await import("../src/sync/registry.ts?checkout")
  expect(checkout.registerWorker).not.toBe(background.registerWorker)
  const clock = workerClock()
  const seen: string[] = []
  const deps = (label: string) => ({
    now: clock.now, sleep: clock.sleep, transport: {} as GitHubTransport,
    readConfig: async () => undefined, emit() {}, changed() {}, log() {},
    store: workerStore({ get: async () => { seen.push(label); return undefined }, set: async () => {} }, scope.projectID),
  })
  const a = background.registerWorker(scope.projectID, { ...deps("background"), persistent: true })
  const b = checkout.registerWorker(scope.projectID, deps("checkout"))
  try {
    await Promise.all([a.idle(), b.idle()])
    expect(seen).toEqual(["background"])
    checkout.wakeProjectWorker(scope.projectID)
    clock.advance(2_001)
    await a.idle()
    expect(seen).toEqual(["background", "background"])
    await a.release()
    b.now()
    await b.idle()
    expect(seen).toEqual(["background", "background", "checkout"])
  } finally {
    await Promise.all([a.release(), b.release()])
  }
})

test("independent store modules serialize competing writes at one starting version", async () => {
  const second = await import("../src/server-store.ts?checkout")
  expect(second.write).not.toBe(write)
  const { store } = memoryServerStore()
  let enter!: () => void, resume!: () => void
  const started = new Promise<void>(resolve => { enter = resolve })
  const gate = new Promise<void>(resolve => { resume = resolve })
  const first = write({ ...store, async set(key, value) {
    enter()
    await gate
    await store.set(key, value)
  } }, scope.projectID, cardBoard("First"), 0)
  await started
  const other = second.write(store, scope.projectID, cardBoard("Second"), 0)
  const results = Promise.allSettled([first, other])
  await new Promise(resolve => setTimeout(resolve, 0))
  resume()
  const [winner, loser] = await results
  expect(winner.status).toBe("fulfilled")
  expect(loser.status).toBe("rejected")
  if (loser.status === "rejected") expect(loser.reason).toBeInstanceOf(second.BoardConflict)
  expect((await read(store, scope.projectID))?.board.cards[0]?.title).toBe("First")
})

test("background reconciliation starts the approved checkout's own module graph and regains control on release", async () => {
  const home = await tempDir("kanban-module-scope-")
  const background = await import("../src/sync/registry")
  const clock = workerClock()
  const f = repoFixture({ remote: true })
  const seen: string[] = []
  const defaults = { now: clock.now, sleep: clock.sleep, emit() {}, changed() {}, log() {} }
  let a, b
  try {
    await cp(fileURLToPath(new URL("../src/", import.meta.url)), home, { recursive: true })
    const load = (name: string) => import(pathToFileURL(join(home, "sync", `${name}.ts`)).href)
    const checkout = await load("registry")
    const remote = await load("repo-local-remote")
    expect(remote.repoLocalTransport).not.toBe(repoLocalTransport)
    await f.local("Local card")
    const preview = await f.actions.preview({ repository: "", branch: dataBranch })
    f.setConfig({ ...preview.config, mode: "join", approval: { head: preview.head, version: preview.version } })
    await f.actions.bind()
    const owner = (await f.value())!.sync!.config!
    f.reads.length = 0
    // The first registration's microtask selects the second module's transport.
    a = background.registerWorker(scope.projectID, { ...defaults, persistent: true, transport: f.transport,
      readConfig: async () => undefined, store: workerStore({
        get: async () => { seen.push("background"); return undefined }, set: async () => {},
      }, scope.projectID) })
    b = checkout.registerWorker(scope.projectID, { ...defaults, checkout: cwd, store: f.bound,
      transport: remote.repoLocalTransport({ transport: f.transport, repo: approvedRepo, branch: dataBranch }),
      readConfig: async () => owner })
    await b.idle()
    expect(seen).toEqual([])
    expect(b.status().state).toBe("connected")
    expect(f.reads.length).toBeGreaterThan(0)
    expect(f.reads.every(r => r.branch === dataBranch && r.path.startsWith(".kanban/"))).toBe(true)
    await b.release()
    await a.idle()
    expect(seen).toEqual(["background"])
  } finally {
    await b?.release()
    await a?.release()
    await rm(home, { recursive: true, force: true })
  }
})

test("a blocked location claims no worker ownership and cannot starve the approved checkout", async () => {
  const home = await tempDir("kanban-registry-blocked-")
  const f = registryFixture()
  const blocked = f.start("blocked", { file: join(home, "sync.json"),
    repoLocal: { mode: "blocked", reason: "No approved repository for this checkout." } })
  const scoped = f.start("scoped", { file: join(home, "sync.json"), repoLocal: scopedMode() })
  try {
    await scoped.idle()
    // The blocked location never registered, so the approved worker owns the
    // project from its first cycle instead of joining a poisoned entry.
    expect(f.seen).toEqual(["scoped:get"])
    expect((await scoped.info()).approvedDataBranch).toBe(dataBranch)
    expect((await blocked.info()).approvedDataBranch).toBeUndefined()
  } finally {
    await blocked.release()
    await scoped.release()
    await rm(home, { recursive: true, force: true })
  }
})

test("a nonapproved default location first is replaced by the exact approved checkout", async () => {
  const home = await tempDir("kanban-registry-alias-")
  const f = registryFixture()
  const alias = f.start("alias", { file: join(home, "sync.json"), repoLocal: { mode: "default" } })
  try {
    await alias.idle()
    expect(f.seen).toEqual(["alias:get"])
    const scoped = f.start("scoped", { file: join(home, "sync.json"), repoLocal: scopedMode() })
    await scoped.idle()
    // The exact scope takes the worker over from the wrong checkout.
    expect(f.seen).toEqual(["alias:get", "scoped:get"])
    await scoped.release()
    await alias.idle()
    expect(f.seen).toEqual(["alias:get", "scoped:get", "alias:get"])
  } finally {
    await alias.release()
    await rm(home, { recursive: true, force: true })
  }
})

test("an approved worker keeps ownership while invalid locations open and close", async () => {  const home = await tempDir("kanban-registry-invalid-")
  const f = registryFixture()
  const scoped = f.start("scoped", { file: join(home, "sync.json"), repoLocal: scopedMode() })
  try {
    await scoped.idle()
    const invalid = f.start("invalid", { file: join(home, "sync.json"),
      repoLocal: { mode: "blocked", reason: "Wrong checkout." } })
    await invalid.idle()
    f.clock.advance(60_000)
    await scoped.idle()
    // One check per interval: the invalid location added no second worker.
    expect(f.seen).toEqual(["scoped:get", "scoped:get"])
    await invalid.release()
    f.clock.advance(120_000)
    await scoped.idle()
    expect(f.seen).toEqual(["scoped:get", "scoped:get", "scoped:get"])
  } finally {
    await scoped.release()
    await rm(home, { recursive: true, force: true })
  }
})

test("a scoped owner takes over from a persistent default owner and gives it back", async () => {
  const home = await tempDir("kanban-registry-persistent-")
  const f = registryFixture()
  const persistent = f.start("default", { file: join(home, "sync.json"), persistent: true })
  try {
    await persistent.idle()
    expect(f.seen).toEqual(["default:get"])
    const scoped = f.start("scoped", { file: join(home, "sync.json"), repoLocal: scopedMode() })
    await scoped.idle()
    expect(f.seen).toEqual(["default:get", "scoped:get"])
    await scoped.release()
    await persistent.idle()
    // The persistent default owner resumes after the exact scope unloads.
    expect(f.seen).toEqual(["default:get", "scoped:get", "default:get"])
  } finally {
    await persistent.release()
    await rm(home, { recursive: true, force: true })
  }
})

test("a switch waits for the old worker's in-flight work before the next one acts", async () => {
  const home = await tempDir("kanban-registry-drain-")
  const seen: string[] = []
  let releaseGate!: () => void
  const gate = new Promise<void>((resolve) => { releaseGate = resolve })
  const gated: ServerStore = {
    get: async () => { seen.push("default:get"); await gate; return undefined },
    set: async () => { seen.push("default:set") },
  }
  const clock = workerClock()
  const start = (label: string, options: { repoLocal?: RepoLocalSync; store?: ServerStore }) => {
    const sync = setupProjectSync(scope.projectID, options.store ?? {
      get: async () => { seen.push(`${label}:get`); return undefined },
      set: async () => { seen.push(`${label}:set`) },
    }, { emit: () => {}, changed: () => {} }, cwd, {
      file: join(home, "sync.json"), transport: {} as GitHubTransport, repoLocal: options.repoLocal,
      now: clock.now, sleep: clock.sleep, jitter: () => 0, log: () => {},
    })
    clock.track(sync)
    return sync
  }
  const first = start("default", { store: gated })
  let scoped: ReturnType<typeof start> | undefined
  try {
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(seen).toEqual(["default:get"])
    scoped = start("scoped", { repoLocal: scopedMode() })
    // The old cycle is still held: the scoped worker must not read yet.
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(seen).toEqual(["default:get"])
    releaseGate()
    await scoped.idle()
    // Exactly one pending read finished and exactly one scoped check started:
    // no duplicate request and no overlapping worker.
    expect(seen).toEqual(["default:get", "scoped:get"])
  } finally {
    releaseGate()
    await first.release()
    await scoped?.release()
    await rm(home, { recursive: true, force: true })
  }
})

test("a different approved scope switches transport instead of reusing the old one", async () => {
  const home = await tempDir("kanban-registry-approval-")
  const f = registryFixture()
  const other = { id: "999999", nameWithOwner: "acme/other" }
  const first = f.start("first", { file: join(home, "sync.json"), repoLocal: scopedMode() })
  try {
    await first.idle()
    expect(f.seen).toEqual(["first:get"])
    const second = f.start("second", { file: join(home, "sync.json"), repoLocal: scopedMode(other) })
    await second.idle()
    expect(f.seen).toEqual(["first:get", "second:get"])
    await second.release()
    await first.idle()
    // The old approval is usable again only as its own fresh worker.
    expect(f.seen).toEqual(["first:get", "second:get", "first:get"])
  } finally {
    await first.release()
    await rm(home, { recursive: true, force: true })
  }
})
