import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { createCard, defaultEnv } from "../src/board"
import { emptyBoard } from "../src/model"
import { read, type StoredBoard } from "../src/server-store"
import type { SyncConfig } from "../src/sync/config"
import { GitHubError, type CommitRequest, type GitHubTransport } from "../src/sync/github"
import { addProject, emptyIndex, encodeIndex, INDEX_PATH, parseIndex } from "../src/sync/layout"
import { projectBoard } from "../src/sync/projection"
import { setupProjectSync } from "../src/sync/server"
import { writeProject } from "../src/sync/settings-store"

/**
 * Choosing a project on a second machine.
 *
 * These tests drive the wired entry point (`setupProjectSync`) rather than the
 * layout library, because the defect was in the flow: a fresh draft preview with
 * no configured board ID saw no remote and would Seed a duplicate beside the
 * projects `boards/index.json` already registers.
 */
const repo = { id: "123", nameWithOwner: "test/shared" }
const key = "selection-project"
const stamp = "2026-11-01T08:30:00.000Z"

const config = (patch: Partial<SyncConfig> = {}): SyncConfig => ({
  version: 1, boardId: "board-fixture-1", repo, branch: "main", path: "board.json",
  intervalMs: 30_000, paused: false, mode: "join", replica: { name: "Selection" }, ...patch,
})

type ProjectSeed = { id: string; name: string; updatedAt?: string; card?: string }

const sharedBoard = (card?: string) => projectBoard(card
  ? createCard(emptyBoard(), { title: card }, defaultEnv("Fixture")).board
  : emptyBoard()).board

const boardFile = (project: ProjectSeed) => JSON.stringify({
  schema: 2, projectId: project.id, projectName: project.name, version: 1,
  updatedAt: project.updatedAt ?? stamp, boardId: project.id, board: sharedBoard(project.card),
  accepted: {}, conflicts: [],
})

/**
 * A branch repository with one immutable tree per head and a compare-and-set
 * commit. The index and the board files are written before the first read, like
 * a repository another machine has already seeded.
 */
function sharedRepository(options: { projects?: ProjectSeed[]; corruptIndex?: string; emptyIndex?: boolean } = {}) {
  let generation = 0
  const sha = () => (++generation).toString(16).padStart(40, "0")
  const heads = new Map<string, string>([["main", sha()]])
  const trees = new Map<string, Map<string, string>>()
  const first = new Map<string, string>()
  trees.set(heads.get("main")!, first)
  const commits: { message: string; files: string[] }[] = []
  if (options.corruptIndex !== undefined) {
    first.set(INDEX_PATH, options.corruptIndex)
  } else if (options.emptyIndex || options.projects?.length) {
    let index = emptyIndex(stamp)
    for (const project of options.projects ?? []) {
      const added = addProject(index, { id: project.id, name: project.name }, stamp)
      if ("error" in added) throw new Error(added.error)
      index = added.index
      first.set(added.entry.file, boardFile(project))
    }
    first.set(INDEX_PATH, encodeIndex(index))
  }
  const transport: GitHubTransport = {
    async repo() { return { id: repo.id, private: true, defaultBranch: "main" } },
    async locate() { return { repo, defaultBranch: "main" } },
    async check() { return { connected: true, private: true, account: "fixture", writeAccess: "verified" } },
    async head() { return heads.get("main")! },
    async read(_ref, _branch, path, at) {
      const tree = at === undefined ? trees.get(heads.get("main")!) : trees.get(at)
      const text = tree?.get(path)
      if (text === undefined) throw new GitHubError("missing")
      return { text, commit: at ?? heads.get("main")!, blob: "fixture" }
    },
    async proveAbsent(_ref, path, at) {
      const tree = trees.get(at) ?? new Map<string, string>()
      if (tree.has(path) || [...tree.keys()].some((file) => file.startsWith(`${path}/`))) throw new GitHubError("unsafe")
    },
    async commit(_ref, request: CommitRequest) {
      if (request.expectedHead !== heads.get("main")) throw new GitHubError("conflict")
      const prior = trees.get(request.expectedHead)
      if (!prior) throw new GitHubError("conflict")
      if (!request.files) throw new Error("the old single-file publish reached the wired transport")
      const next = new Map(prior)
      for (const file of request.files) next.set(file.path, file.text)
      const head = sha()
      trees.set(head, next)
      heads.set("main", head)
      commits.push({ message: request.message, files: request.files.map((file) => file.path) })
      return { head }
    },
    async assertDescendant() {},
  }
  const current = () => trees.get(heads.get("main")!)!
  return {
    transport, commits,
    paths: () => [...current().keys()].sort(),
    file: (path: string) => current().get(path),
    index() {
      const parsed = parseIndex(current().get(INDEX_PATH) ?? "")
      if ("error" in parsed) throw new Error(parsed.error)
      return parsed.value
    },
    /** A file another writer left at the branch head (no commit record here). */
    write(path: string, text: string) { current().set(path, text) },
  }
}

function memoryStore() {
  let record: StoredBoard | undefined
  let writes = 0
  return {
    async get() { return structuredClone(record) },
    async set(_key: string, next: StoredBoard) { record = structuredClone(next); writes++ },
    writes: () => writes,
  }
}

/** A fake clock: the worker's sleepers wake only when time is advanced or the worker is released. */
function clock() {
  let time = 0
  const sleepers = new Map<() => void, number>()
  return {
    now: () => time,
    sleep: (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
      const wake = () => { signal.removeEventListener("abort", wake); sleepers.delete(wake); resolve() }
      sleepers.set(wake, time + ms)
      if (signal.aborted) wake()
      else signal.addEventListener("abort", wake, { once: true })
    }),
  }
}

async function withFile(fn: (file: string) => Promise<void>) {
  const dir = fileURLToPath(new URL("../../../artifacts/temp/", import.meta.url))
  await mkdir(dir, { recursive: true })
  const temp = await mkdtemp(join(dir, "kanban-selection-"))
  try { await fn(join(temp, "sync.json")) } finally { await rm(temp, { force: true, recursive: true }) }
}

function start(file: string, repository: ReturnType<typeof sharedRepository>, store = memoryStore()) {
  return setupProjectSync(key, store, { emit: () => {}, changed: () => {} }, "/shared", {
    ...clock(), file, transport: repository.transport, jitter: () => 0, log: () => {},
    backup: async () => "fixture.json",
  })
}

const failure = (promise: Promise<unknown>) => promise.then(() => undefined, (error: unknown) => error as Error)

test("preview lists the registered projects, their files and last updated, and offers no Seed", async () => withFile(async (file) => {
  const repository = sharedRepository({ projects: [
    { id: "board-crazy-racer", name: "Crazy Racer" },
    { id: "board-xbox-revival", name: "Xbox Revival", updatedAt: "2026-11-02T09:00:00.000Z" },
  ] })
  const store = memoryStore()
  const worker = start(file, repository, store)
  try {
    const preview = await worker.preview({ repository: "test/shared", branch: "main" })
    expect(preview.selection).toEqual({
      required: true,
      reason: expect.stringContaining("already registers 2 projects"),
      projects: [
        { id: "board-crazy-racer", name: "Crazy Racer", file: "boards/crazy-racer.json", present: true, updatedAt: stamp },
        { id: "board-xbox-revival", name: "Xbox Revival", file: "boards/xbox-revival.json", present: true,
          updatedAt: "2026-11-02T09:00:00.000Z" },
      ],
    })
    expect(preview.remotePresent).toBe(false)
    // The local board still sees neither project's document; it must choose.
    expect(preview.remote).toBeUndefined()
    // A board ID that is not in the index is refused and names the choices.
    const refused = await failure(worker.preview({ repository: "test/shared", branch: "main", boardId: "board-unknown-99" }))
    expect(refused?.message).toContain("not registered")
    expect(refused?.message).toContain("Crazy Racer")
    expect(repository.commits).toEqual([])
    expect(store.writes()).toBe(0)
  } finally { await worker.release() }
}))

test("one verified board suggests Join on the default branch without binding or publishing", async () => withFile(async (file) => {
  const project = { id: "board-other-team", name: "Other Team", card: "Shared work" }
  const repository = sharedRepository({ projects: [project] })
  const store = memoryStore()
  const worker = start(file, repository, store)
  const draft = { repository: "test/shared", branch: "" }
  try {
    const preview = await worker.preview(draft)
    expect(preview.selection).toMatchObject({ required: false, projects: [{ id: project.id }] })
    expect(preview.config).toMatchObject({ boardId: project.id, branch: "main" })
    expect(preview.remote?.cards).toBe(1)
    expect(store.writes()).toBe(0)
    expect(repository.commits).toEqual([])
    await expect(worker.preview({ ...draft, boardId: "board-missing" })).rejects.toThrow("not registered")
    repository.write(preview.selection!.projects[0]!.file, "{}")
    await expect(worker.preview(draft)).rejects.toThrow("missing or inconsistent")
    expect(store.writes()).toBe(0)
    expect(repository.commits).toEqual([])
  } finally { await worker.release() }
}))

test("selecting a registered project binds to its board and writes nothing to the repository", async () => withFile(async (file) => {
  const repository = sharedRepository({ projects: [
    { id: "board-crazy-racer", name: "Crazy Racer", card: "Crazy Racer board" },
    { id: "board-xbox-revival", name: "Xbox Revival", card: "Xbox Revival board" },
  ] })
  const store = memoryStore()
  const worker = start(file, repository, store)
  try {
    const before = repository.paths()
    const preview = await worker.preview({ repository: "test/shared", branch: "main", boardId: "board-xbox-revival" })
    expect(preview.remotePresent).toBe(true)
    expect(preview.selection?.required).toBe(false)
    expect(preview.selection?.projects.find(p => p.id === preview.config.boardId)).toMatchObject({
      name: "Xbox Revival", file: "boards/xbox-revival.json", present: true,
    })
    expect(preview.config.boardId).toBe("board-xbox-revival")
    expect(preview.config.path).toBe("board.json")
    // The setup flow persists the previewed config, then binds.
    await writeProject(file, key, { ...preview.config, mode: "join", approval: { head: preview.head, version: preview.version } })
    await worker.bind()
    expect(repository.commits).toEqual([])
    expect(repository.paths()).toEqual(before)
    const saved = await read(store, key)
    expect(saved?.sync?.config?.boardId).toBe("board-xbox-revival")
    expect(saved?.board.cards.map((card) => card.title)).toEqual(["Xbox Revival board"])
  } finally { await worker.release() }
}))

test("a Seed with no binding never creates a duplicate beside a registered project", async () => withFile(async (file) => {
  const repository = sharedRepository({ projects: [
    { id: "board-crazy-racer", name: "Crazy Racer" },
  ] })
  await writeProject(file, key, config({ mode: "seed", boardId: "board-fresh-0001" }))
  const store = memoryStore()
  const worker = start(file, repository, store)
  try {
    const preview = await worker.preview()
    expect(preview.remotePresent).toBe(false)
    // A configured ID is used silently, without a selection prompt.
    expect(preview.selection).toBeUndefined()
    const refused = await failure(worker.bind())
    expect(refused?.message).toContain("already registers 1 project")
    expect(refused?.message).toContain("Crazy Racer")
    expect(refused?.message).toContain("Choose one to join")
    expect(repository.commits).toEqual([])
    expect(await read(store, key)).toBeUndefined()
  } finally { await worker.release() }
}))

test("a configured board ID bypasses selection and joins its own project", async () => withFile(async (file) => {
  const repository = sharedRepository({ projects: [
    { id: "board-crazy-racer", name: "Crazy Racer", card: "Crazy Racer board" },
    { id: "board-xbox-revival", name: "Xbox Revival", card: "Xbox Revival board" },
  ] })
  await writeProject(file, key, config({ boardId: "board-crazy-racer" }))
  const store = memoryStore()
  const worker = start(file, repository, store)
  try {
    const preview = await worker.preview()
    expect(preview.selection).toBeUndefined()
    expect(preview.remotePresent).toBe(true)
    expect(preview.config.boardId).toBe("board-crazy-racer")
    await worker.bind()
    expect(repository.commits).toEqual([])
    const saved = await read(store, key)
    expect(saved?.board.cards.map((card) => card.title)).toEqual(["Crazy Racer board"])
  } finally { await worker.release() }
}))

test("an empty index still Seeds, and preview states why", async () => withFile(async (file) => {
  const repository = sharedRepository({ emptyIndex: true })
  const store = memoryStore()
  const worker = start(file, repository, store)
  try {
    await expect(worker.preview({ repository: "test/shared", branch: "main", boardId: "board-removed" }))
      .rejects.toThrow("no longer registered")
    expect(repository.commits).toEqual([])
    const preview = await worker.preview({ repository: "test/shared", branch: "main" })
    expect(preview.selection).toMatchObject({ required: false, projects: [] })
    expect(preview.selection?.reason).toContain("registers no projects")
    expect(preview.remotePresent).toBe(false)
    await writeProject(file, key, { ...preview.config, mode: "seed", approval: { head: preview.head, version: preview.version } })
    await worker.bind()
    expect(repository.commits).toHaveLength(1)
    expect(repository.commits[0]!.files).toEqual([INDEX_PATH, "boards/selection-project.json"])
    expect(repository.index().projects).toEqual([
      { id: preview.config.boardId, name: key, file: "boards/selection-project.json" },
    ])
    expect((await read(store, key))?.sync?.config?.boardId).toBe(preview.config.boardId)
  } finally { await worker.release() }
}))

test("an unreadable index refuses instead of seeding, in preview and in bind", async () => withFile(async (file) => {
  const repository = sharedRepository({ corruptIndex: '{"schema":2,"projects":[' })
  const store = memoryStore()
  const worker = start(file, repository, store)
  try {
    const refusedPreview = await failure(worker.preview({ repository: "test/shared", branch: "main" }))
    expect(refusedPreview?.message).toContain("unreadable")
    expect(repository.commits).toEqual([])
    await writeProject(file, key, config({ mode: "seed", boardId: "board-fresh-0002" }))
    const refusedBind = await failure(worker.bind())
    expect(refusedBind?.message).toContain("unreadable")
    expect(repository.commits).toEqual([])
    expect(await read(store, key)).toBeUndefined()
  } finally { await worker.release() }
}))
