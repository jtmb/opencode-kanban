import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { createCard, defaultEnv } from "../src/board"
import { emptyBoard } from "../src/model"
import { read, write, type StoredBoard } from "../src/server-store"
import type { SyncConfig } from "../src/sync/config"
import { encodeRemote, GitHubError, validateRemote, type CommitRequest, type GitHubTransport } from "../src/sync/github"
import { INDEX_PATH, parseIndex } from "../src/sync/layout"
import { layoutStatus, layoutTransport } from "../src/sync/layout-remote"
import { boardLibrary, BoardLibraryError, repoLocalBranchPolicy, validateBoardFile } from "../src/sync/library"
import { projectBoard } from "../src/sync/projection"
import { KANBAN_DATA_BRANCH, KANBAN_ROOT, repoLocalTransport } from "../src/sync/repo-local-remote"
import { setupProjectSync } from "../src/sync/server"
import { writeProject } from "../src/sync/settings-store"

const repo = { id: "123", nameWithOwner: "test/wired" }
const key = "wired-project"
const config: SyncConfig = {
  version: 1, boardId: "wired-board-1", repo, branch: "main", path: "board.json",
  intervalMs: 30_000, paused: false, mode: "join", replica: { name: "Wired" },
}

/**
 * A branch repository with one immutable tree per head and a compare-and-set
 * commit. Reading an old head still works (as Git does), so a stale write is
 * refused by the head check rather than by a missing read.
 */
function wiredRepository() {
  let generation = 0
  const sha = () => (++generation).toString(16).padStart(40, "0")
  const heads = new Map<string, string>()
  const trees = new Map<string, Map<string, string>>()
  const commits: { message: string; files: string[]; legacy: boolean; branch: string; expectedHead: string }[] = []
  let beforeCommit: (() => void) | undefined
  const current = (branch: string) => {
    if (!heads.has(branch)) { const head = sha(); heads.set(branch, head); trees.set(head, new Map()) }
    return trees.get(heads.get(branch)!)!
  }
  const transport: GitHubTransport = {
    async repo() { return { id: repo.id, private: true, defaultBranch: "main" } },
    async locate() { return { repo, defaultBranch: "main" } },
    async check() { return { connected: true, private: true, account: "fixture", writeAccess: "verified" } },
    async head(_ref, branch) { current(branch); return heads.get(branch)! },
    async read(_ref, branch, path, at) {
      const files = at === undefined ? trees.get(heads.get(branch) ?? "") : trees.get(at)
      if (!files) throw new GitHubError("missing")
      const text = files.get(path)
      if (text === undefined) throw new GitHubError("missing")
      return { text, commit: at ?? heads.get(branch)!, blob: "fixture" }
    },
    async list(_ref, branch, dir) {
      const files = trees.get(heads.get(branch) ?? "") ?? new Map<string, string>()
      const names = new Set<string>()
      for (const path of files.keys()) {
        if (!path.startsWith(`${dir}/`)) continue
        const name = path.slice(dir.length + 1).split("/")[0]
        if (name) names.add(name)
      }
      return { entries: [...names].map((name) => ({
        path: `${dir}/${name}`,
        type: [...files.keys()].some((path) => path.startsWith(`${dir}/${name}/`)) ? "dir" as const : "file" as const,
      })), commit: heads.get(branch) ?? sha() }
    },
    async proveAbsent(_ref, path, at) {
      const files = trees.get(at)
      if (!files) return
      if (files.has(path) || [...files.keys()].some((file) => file.startsWith(`${path}/`))) throw new GitHubError("unsafe")
    },
    async commit(_ref, request: CommitRequest) {
      if (request.expectedHead !== heads.get(request.branch)) throw new GitHubError("conflict")
      const prior = trees.get(request.expectedHead)
      if (!prior) throw new GitHubError("conflict")
      beforeCommit?.()
      beforeCommit = undefined
      if (request.expectedHead !== heads.get(request.branch)) throw new GitHubError("conflict")
      if (!request.files) {
        commits.push({ message: request.message, files: [request.path], legacy: true,
          branch: request.branch, expectedHead: request.expectedHead })
        throw new Error("the old single-file publish reached the wired transport")
      }
      const next = new Map(prior)
      for (const file of request.files) next.set(file.path, file.text)
      const head = sha()
      trees.set(head, next)
      heads.set(request.branch, head)
      commits.push({ message: request.message, files: request.files.map((file) => file.path), legacy: false,
        branch: request.branch, expectedHead: request.expectedHead })
      return { head }
    },
    async assertDescendant() {},
  }
  const head = (branch = "main") => heads.get(branch)!
  return {
    transport,
    commits,
    head,
    file: (path: string, branch = "main") => trees.get(head(branch))?.get(path),
    paths: (branch = "main") => [...trees.get(head(branch))?.keys() ?? []].sort(),
    write(path: string, text: string, branch = "main") { current(branch).set(path, text) },
    commitTree(path: string, text: string, branch = "main") {
      const next = new Map(current(branch))
      next.set(path, text)
      const id = sha()
      trees.set(id, next)
      heads.set(branch, id)
    },
    at(path: string, branch = "main") {
      const text = trees.get(head(branch))?.get(path)
      return text === undefined ? undefined : JSON.parse(text) as Record<string, unknown>
    },
    beforeNextCommit(hook: () => void) { beforeCommit = hook },
  }
}

function memoryStore() {
  let record: StoredBoard | undefined
  return {
    async get(_key: string) { return structuredClone(record) },
    async set(_key: string, next: StoredBoard) { record = structuredClone(next) },
  }
}

/** A controllable clock: sleeps resolve only when time is advanced. */
function clock() {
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
    async at(next: number) {
      advance(next)
      await Promise.all([...workers].map((worker) => worker.idle()))
    },
    track<T extends { idle: () => Promise<void> }>(worker: T) { workers.add(worker); return worker },
  }
}

async function withFile(fn: (file: string) => Promise<void>) {
  const dir = fileURLToPath(new URL("../../../artifacts/temp/", import.meta.url))
  await mkdir(dir, { recursive: true })
  const temp = await mkdtemp(join(dir, "kanban-wiring-"))
  try { await fn(join(temp, "sync.json")) } finally { await rm(temp, { force: true, recursive: true }) }
}

async function start(file: string, repository: ReturnType<typeof wiredRepository>, store = memoryStore()) {
  await writeProject(file, key, config)
  const time = clock()
  const worker = time.track(setupProjectSync(key, store, { emit: () => {}, changed: () => {} }, "/wired", {
    ...time, file, transport: repository.transport, jitter: () => 0, log: () => {},
    backup: async () => "fixture.json",
  }))
  return { time, worker, store }
}

/** The wire document inside a board file, as the old single-file format saw it. */
const wireOf = (file: Record<string, unknown>) => ({
  schema: 2, boardId: file.boardId, board: file.board, accepted: file.accepted,
  conflicts: file.conflicts, updatedAt: file.updatedAt,
})

test("register, publish, rename and archive round trip through the server entry points", async () => withFile(async (file) => {
  const repository = wiredRepository()
  const { time, worker, store } = await start(file, repository)
  try {
    const registered = await worker.register("Wired Project")
    expect(registered.created).toBe(true)
    expect(registered.entry).toEqual({ id: config.boardId, name: "Wired Project", file: "boards/wired-project.json" })
    // The index and the board file are one atomic commit.
    expect(repository.commits.at(-1)).toMatchObject({
      files: [INDEX_PATH, "boards/wired-project.json"], legacy: false, message: "Create Kanban board for Wired Project",
    })

    // Join the registered project and publish a local card through the worker.
    expect(await worker.preview()).toMatchObject({ remotePresent: true })
    await worker.bind()
    const saved = (await read(store, key))!
    await write(store, key, createCard(saved.board, { title: "Wired card" }, defaultEnv("Wired")).board, saved.version)
    worker.localWrite()
    await time.at(2_000)
    const published = repository.at("boards/wired-project.json")!
    expect(validateBoardFile(JSON.stringify(published), { projectId: config.boardId })).toMatchObject({
      value: { projectId: config.boardId, projectName: "Wired Project", version: 2 },
    })
    expect((published.board as { cards: { title: string }[] }).cards.map((card) => card.title)).toContain("Wired card")
    expect(repository.commits.at(-1)!.files).toEqual(["boards/wired-project.json"])

    // Rename keeps the slug and moves the index and the board document together.
    const renamed = await worker.rename("Renamed Project")
    expect(renamed.entry.file).toBe("boards/wired-project.json")
    expect(repository.commits.at(-1)!.files).toEqual([INDEX_PATH, "boards/wired-project.json"])
    expect(repository.at("boards/wired-project.json")).toMatchObject({ projectName: "Renamed Project", version: 3 })
    const index = repository.at(INDEX_PATH)!
    expect((index.projects as { name: string }[])[0]!.name).toBe("Renamed Project")

    // Deletion archives: the index and the archive copy commit together; the
    // original file and its history are left in place.
    const archived = await worker.archive()
    expect(archived.entry.archive).toStartWith("boards/archive/wired-project-")
    expect(repository.commits.at(-1)!.files).toEqual([INDEX_PATH, archived.entry.archive])
    expect(repository.file("boards/wired-project.json")).toBeDefined()
    expect(repository.file(archived.entry.archive)).toBeDefined()

    const layout = await worker.layout()
    expect(layout).toMatchObject({ registered: false, file: null, legacy: false, problems: [],
      index: { present: true, projects: 0, archived: 1 } })
    expect(layout.archived).toMatchObject([{ id: config.boardId, name: "Renamed Project", file: "boards/wired-project.json",
      archive: archived.entry.archive, present: true, updatedAt: expect.any(String) }])

    // A file the index does not name is reported, not adopted.
    repository.write("boards/stray.json", "{}")
    expect((await worker.layout()).unregistered).toEqual(["boards/stray.json"])

    // No write in the whole round trip used the old single-file shape, and the
    // old path was never created.
    expect(repository.commits.every((commit) => !commit.legacy)).toBe(true)
    expect(repository.paths()).not.toContain("board.json")
  } finally { await worker.release() }
}))

test("a stale head refuses the wired publish and the peer's board survives", async () => withFile(async (file) => {
  const repository = wiredRepository()
  const { time, worker, store } = await start(file, repository)
  try {
    await worker.register("Wired Project")
    await worker.preview()
    await worker.bind()
    const saved = (await read(store, key))!
    await write(store, key, createCard(saved.board, { title: "Mine" }, defaultEnv("Wired")).board, saved.version)
    // A peer lands a board write after our read and before our commit. Only the
    // index and the board file move; our expected head is now stale.
    repository.beforeNextCommit(() => {
      const current = repository.at("boards/wired-project.json")!
      const peer = projectBoard(createCard(emptyBoard(), { title: "Peer" }, defaultEnv("Peer")).board).board
      repository.commitTree("boards/wired-project.json", JSON.stringify({
        ...current, version: Number(current.version) + 1, board: peer,
      }))
    })
    worker.localWrite()
    await time.at(2_000)
    await time.at(2_250)
    const shared = repository.at("boards/wired-project.json")!
    // Refusal is not loss: the worker re-read the newer board and re-applied its
    // own queued change on top instead of overwriting the peer's.
    expect((shared.board as { cards: { title: string }[] }).cards.map((card) => card.title).sort()).toEqual(["Mine", "Peer"])
    expect(Number(shared.version)).toBeGreaterThan(2)
  } finally { await worker.release() }
}))

test("a version conflict refuses without writing, and every write carries the head it read", async () => withFile(async (file) => {
  const repository = wiredRepository()
  const { worker } = await start(file, repository)
  try {
    await worker.register("Wired Project")
    const head = repository.head()
    const library = boardLibrary({ transport: repository.transport, repo, branch: "main", defaultBranch: "main" })
    const before = await library.read(config.boardId)
    expect(before.file.version).toBe(1)

    // A peer moves the branch and the board file to revision 2.
    repository.commitTree("boards/wired-project.json", JSON.stringify({
      ...repository.at("boards/wired-project.json")!, version: 2,
    }))
    expect(repository.head()).not.toBe(head)
    const conflict = await library.publish(config.boardId, { board: projectBoard(emptyBoard()).board }, before.file.version)
      .then(() => undefined, (error: unknown) => error)
    expect(conflict).toBeInstanceOf(BoardLibraryError)
    expect((conflict as BoardLibraryError).code).toBe("version_conflict")
    expect(repository.at("boards/wired-project.json")).toMatchObject({ version: 2 })

    // The wired adapter always commits against the head it read; a stale head is
    // refused by compare-and-set and nothing is written.
    const layout = layoutTransport({ transport: repository.transport, repo, branch: "main", projectId: config.boardId,
      defaultBranch: "main", legacyPath: config.path })
    const stale = await layout.commit(repo, { branch: "main", expectedHead: head, path: config.path, message: "Stale",
      text: encodeRemote(config.boardId, projectBoard(emptyBoard()).board, {}, []) })
      .then(() => undefined, (error: unknown) => error)
    expect(stale).toBeInstanceOf(GitHubError)
    expect((stale as GitHubError).code).toBe("conflict")
    expect(repository.at("boards/wired-project.json")).toMatchObject({ version: 2 })
    expect(repository.commits.every((commit) => !commit.legacy)).toBe(true)
  } finally { await worker.release() }
}))

test("a non-default branch is refused by the wired connection", async () => withFile(async (file) => {
  const repository = wiredRepository()
  await writeProject(file, key, { ...config, branch: "feature/alpha" })
  const time = clock()
  const worker = time.track(setupProjectSync(key, memoryStore(), { emit: () => {}, changed: () => {} }, "/wired", {
    ...time, file, transport: repository.transport, jitter: () => 0, log: () => {}, backup: async () => "fixture.json",
  }))
  try {
    const refused = await worker.preview().then(() => undefined, (error: unknown) => error)
    expect(refused).toBeInstanceOf(GitHubError)
    expect((refused as GitHubError).code).toBe("not_default_branch")
    expect(repository.paths()).toEqual([])
  } finally { await worker.release() }
}))

test("a legacy board is reported and migrated explicitly through the wired path", async () => withFile(async (file) => {
  const repository = wiredRepository()
  const { worker } = await start(file, repository)
  try {
    const legacy = projectBoard(createCard(emptyBoard(), { title: "Legacy" }, defaultEnv("Old")).board).board
    const legacyText = encodeRemote(config.boardId, legacy, {}, [], new Date(0).toISOString())
    repository.write("board.json", legacyText)

    const report = await worker.layout()
    expect(report).toMatchObject({ legacy: true, index: { present: false }, registered: false, problems: ["legacy_layout"] })
    const refused = await worker.register("Legacy").then(() => undefined, (error: unknown) => error)
    expect(refused).toBeInstanceOf(BoardLibraryError)
    expect((refused as BoardLibraryError).code).toBe("legacy_layout")
    expect(repository.paths()).toEqual(["board.json"])

    const migrated = await worker.migrateLegacy()
    expect(migrated.migrated).toBe(true)
    expect(migrated.entry.file).toBe("boards/wired-project.json")
    expect(repository.commits.at(-1)!.files).toEqual([INDEX_PATH, "boards/wired-project.json"])
    expect(repository.file("board.json")).toBe(legacyText)
    const file = repository.at("boards/wired-project.json")!
    expect(file).toMatchObject({ projectId: config.boardId, projectName: "wired-project", version: 1 })
    expect(validateRemote(JSON.stringify(wireOf(file)), { boardId: config.boardId }))
      .toMatchObject({ value: { board: { cards: [{ title: "Legacy" }] } } })
    expect((await worker.layout()).registered).toBe(true)

    // Calling migration again is safe and writes nothing new.
    const commits = repository.commits.length
    expect((await worker.migrateLegacy()).migrated).toBe(false)
    expect(repository.commits).toHaveLength(commits)
    const index = parseIndex(repository.file(INDEX_PATH)!)
    if ("error" in index) throw new Error(index.error)
    expect(index.value.projects).toHaveLength(1)
  } finally { await worker.release() }
}))

test("an outgoing board over the size cap is refused as oversize by the publish codec", async () => {
  const repository = wiredRepository()
  const library = boardLibrary({ transport: repository.transport, repo, branch: "main",
    legacyPath: "board.json", defaultBranch: "main" })
  const board = projectBoard(createCard(emptyBoard(), {
    title: "Too big", description: "x".repeat(8 * 1024 * 1024 + 1),
  }, defaultEnv("Me")).board).board
  const error = await library.create({ project: { id: config.boardId, name: "Too Big" }, board, boardId: config.boardId })
    .then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(BoardLibraryError)
  expect((error as BoardLibraryError).code).toBe("oversize")
})

test("a commit that reads an existing oversized board file reports oversize", async () => {
  const repository = wiredRepository()
  const library = boardLibrary({ transport: repository.transport, repo, branch: "main",
    legacyPath: "board.json", defaultBranch: "main" })
  const created = await library.create({ project: { id: config.boardId, name: "Existing" },
    board: projectBoard(emptyBoard()).board, boardId: config.boardId })
  const big = projectBoard(createCard(emptyBoard(), {
    title: "Existing big board", description: "x".repeat(8 * 1024 * 1024 + 1),
  }, defaultEnv("Me")).board).board
  // A valid board file that is over the cap, already at the head being read.
  repository.write(created.entry.file, JSON.stringify({
    schema: 2, projectId: config.boardId, projectName: "Existing", version: 1,
    updatedAt: new Date(0).toISOString(), boardId: config.boardId, board: big, accepted: {}, conflicts: [],
  }))
  const layout = layoutTransport({ transport: repository.transport, repo, branch: "main",
    projectId: config.boardId, defaultBranch: "main" })
  const wire = encodeRemote(config.boardId, projectBoard(emptyBoard()).board, {}, [])
  const error = await layout.commit(repo, { branch: "main", expectedHead: repository.head(),
    message: "Update shared Kanban board", path: "board.json", text: wire }, [])
    .then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(GitHubError)
  expect((error as GitHubError).code).toBe("oversize")
})

test("a 3.6 MB board file reads and validates through the wired layout", async () => {
  // Regression for the 2026-12-10 sync stall: the real board is 3.6 MB, above
  // the old 2 MiB file/document/stdout caps. The wired read must return it and
  // the wire validator must accept it, not report `unsafe`.
  const repository = wiredRepository()
  const library = boardLibrary({ transport: repository.transport, repo, branch: "main",
    legacyPath: "board.json", defaultBranch: "main" })
  const board = projectBoard(createCard(emptyBoard(), {
    title: "Large board", description: "A large but safe description. ".repeat(110_000),
  }, defaultEnv("Me")).board).board
  const created = await library.create({ project: { id: config.boardId, name: "Large Board" }, board, boardId: config.boardId })
  expect(created.created).toBe(true)
  const createdFile = repository.file(created.entry.file)!
  expect(Buffer.byteLength(createdFile)).toBeGreaterThan(3_000_000)

  const layout = layoutTransport({ transport: repository.transport, repo, branch: "main",
    projectId: config.boardId, defaultBranch: "main" })
  const readBack = await layout.read(repo, "main", "board.json", repository.head())
  expect(Buffer.byteLength(readBack.text)).toBeGreaterThan(3_000_000)
  expect(validateRemote(readBack.text, { boardId: config.boardId })).not.toHaveProperty("error")
})

/** A synchronous refusal, for constructors that throw. */
function thrown(run: () => unknown): unknown {
  try { run() } catch (error) { return error }
  throw new Error("expected the call to be refused")
}

/** An asynchronous refusal, as the error itself. */
const asyncRefusal = (run: () => Promise<unknown>) => run().then(() => undefined, (error: unknown) => error)

test("the default branch rule is unchanged and the repo-local branch needs the explicit policy", async () => {
  const repository = wiredRepository()
  // No policy: the existing default-branch-only rule, exactly as before.
  expect(() => boardLibrary({ transport: repository.transport, repo, branch: "main", defaultBranch: "main" })).not.toThrow()
  expect((thrown(() => boardLibrary({ transport: repository.transport, repo, branch: KANBAN_DATA_BRANCH,
    defaultBranch: "main" })) as BoardLibraryError).code).toBe("not_default_branch")
  expect((thrown(() => layoutTransport({ transport: repository.transport, repo, branch: KANBAN_DATA_BRANCH,
    projectId: config.boardId, defaultBranch: "main" })) as GitHubError).code).toBe("not_default_branch")
})

test("an explicit repo-local policy syncs kanban/data only through the scoped .kanban transport", async () => {
  const repository = wiredRepository()
  const scoped = repoLocalTransport({ transport: repository.transport, repo, branch: KANBAN_DATA_BRANCH, defaultBranch: "main" })
  const policy = await repoLocalBranchPolicy({ transport: scoped, repo, branch: KANBAN_DATA_BRANCH, defaultBranch: "main" })
  const library = boardLibrary({ transport: scoped, repo, branch: KANBAN_DATA_BRANCH, defaultBranch: "main",
    legacyPath: "board.json", branchPolicy: policy })

  const created = await library.create({ project: { id: config.boardId, name: "Local Project" },
    board: projectBoard(emptyBoard()).board, boardId: config.boardId })
  expect(created.created).toBe(true)
  // Every board byte is under the fixed namespace on the dedicated branch; the
  // repository's default branch is never written.
  expect(repository.file(`${KANBAN_ROOT}/${INDEX_PATH}`, KANBAN_DATA_BRANCH)).toBeDefined()
  expect(repository.file(`${KANBAN_ROOT}/${created.entry.file}`, KANBAN_DATA_BRANCH)).toBeDefined()
  expect(repository.paths("main")).toEqual([])

  // A publish keeps the exact-head compare-and-set: it commits against the head it read.
  const before = await library.read(config.boardId)
  const nextBoard = projectBoard(createCard(emptyBoard(), { title: "Local card" }, defaultEnv("Local")).board).board
  const published = await library.publish(config.boardId, { board: nextBoard }, before.file.version)
  expect(published.head).toBe(repository.head(KANBAN_DATA_BRANCH))
  expect(repository.commits.at(-1)).toMatchObject({ branch: KANBAN_DATA_BRANCH, expectedHead: before.head })
  expect(repository.at(`${KANBAN_ROOT}/${created.entry.file}`, KANBAN_DATA_BRANCH)).toMatchObject({
    version: 2, boardId: config.boardId,
  })

  // The layout adapter accepts the same policy, and the status view agrees.
  const layout = layoutTransport({ transport: scoped, repo, branch: KANBAN_DATA_BRANCH, projectId: config.boardId,
    defaultBranch: "main", branchPolicy: policy, legacyPath: "board.json" })
  const readBack = await layout.read(repo, KANBAN_DATA_BRANCH, "board.json", repository.head(KANBAN_DATA_BRANCH))
  expect(validateRemote(readBack.text, { boardId: config.boardId })).not.toHaveProperty("error")
  const status = await layoutStatus({ transport: scoped, repo, branch: KANBAN_DATA_BRANCH, projectId: config.boardId,
    defaultBranch: "main", branchPolicy: policy, legacyPath: "board.json" })
  expect(status).toMatchObject({ branch: KANBAN_DATA_BRANCH, registered: true, legacy: false, problems: [] })
  expect(status.index).toMatchObject({ present: true, projects: 1 })

  // A stale head is still refused, never merged: the compare-and-set guard is untouched.
  const stale = await asyncRefusal(() => layout.commit(repo, { branch: KANBAN_DATA_BRANCH, expectedHead: before.head,
    message: "Stale", path: "board.json",
    text: encodeRemote(config.boardId, projectBoard(emptyBoard()).board, {}, []) }))
  expect(stale).toBeInstanceOf(GitHubError)
  expect((stale as GitHubError).code).toBe("conflict")
  expect(repository.at(`${KANBAN_ROOT}/${created.entry.file}`, KANBAN_DATA_BRANCH)).toMatchObject({ version: 2 })
})

test("the repo-local policy refuses the default branch, a branch mismatch, a foreign transport and a forged approval", async () => {
  const repository = wiredRepository()
  const scoped = repoLocalTransport({ transport: repository.transport, repo, branch: KANBAN_DATA_BRANCH, defaultBranch: "main" })
  const refusal = async (run: () => Promise<unknown>) => (await asyncRefusal(run)) as BoardLibraryError

  // The data branch can never be the repository's default branch.
  expect((await refusal(() => repoLocalBranchPolicy({ transport: scoped, repo, branch: KANBAN_DATA_BRANCH,
    defaultBranch: KANBAN_DATA_BRANCH }))).code).toBe("unsafe")
  // Only the exact dedicated branch is eligible.
  expect((await refusal(() => repoLocalBranchPolicy({ transport: scoped, repo, branch: "main",
    defaultBranch: "main" }))).code).toBe("unsafe")
  // A plain transport is not scoped, even when its read refuses with `unsafe`:
  // approval is identity, never a behaviour the caller can imitate.
  const imitating: GitHubTransport = { ...repository.transport,
    async read() { throw new GitHubError("unsafe") } }
  expect((await refusal(() => repoLocalBranchPolicy({ transport: imitating, repo, branch: KANBAN_DATA_BRANCH }))).code)
    .toBe("unsafe")
  // A declared default branch that disagrees with the repository metadata is refused.
  expect((await refusal(() => repoLocalBranchPolicy({ transport: scoped, repo, branch: KANBAN_DATA_BRANCH,
    defaultBranch: "trunk" }))).code).toBe("unsafe")

  const policy = await repoLocalBranchPolicy({ transport: scoped, repo, branch: KANBAN_DATA_BRANCH, defaultBranch: "main" })
  // The approval is bound to the exact transport it verified.
  expect((thrown(() => boardLibrary({ transport: repository.transport, repo, branch: KANBAN_DATA_BRANCH,
    defaultBranch: "main", branchPolicy: policy })) as BoardLibraryError).code).toBe("unsafe")
  // The policy branch must be the branch actually used.
  expect((thrown(() => boardLibrary({ transport: scoped, repo, branch: "main", defaultBranch: "main",
    branchPolicy: policy })) as BoardLibraryError).code).toBe("unsafe")
  // The caller cannot claim a default branch other than the metadata one.
  expect((thrown(() => boardLibrary({ transport: scoped, repo, branch: KANBAN_DATA_BRANCH, defaultBranch: "trunk",
    branchPolicy: policy })) as BoardLibraryError).code).toBe("unsafe")
  // A policy-shaped object without the internal approval is refused.
  const forged = { kind: "repo-local", transport: scoped, repo, branch: KANBAN_DATA_BRANCH,
    defaultBranch: "main" } as unknown as Parameters<typeof boardLibrary>[0]["branchPolicy"]
  expect((thrown(() => boardLibrary({ transport: scoped, repo, branch: KANBAN_DATA_BRANCH, defaultBranch: "main",
    branchPolicy: forged })) as BoardLibraryError).code).toBe("unsafe")
  // The layout adapter applies the same rules.
  expect((thrown(() => layoutTransport({ transport: scoped, repo, branch: "main", projectId: config.boardId,
    defaultBranch: "main", branchPolicy: policy })) as GitHubError).code).toBe("unsafe")
})

test("a repo-local legacy board is still reported and refused, never migrated implicitly", async () => {
  const repository = wiredRepository()
  const scoped = repoLocalTransport({ transport: repository.transport, repo, branch: KANBAN_DATA_BRANCH, defaultBranch: "main" })
  const policy = await repoLocalBranchPolicy({ transport: scoped, repo, branch: KANBAN_DATA_BRANCH, defaultBranch: "main" })
  repository.write(`${KANBAN_ROOT}/board.json`,
    encodeRemote(config.boardId, projectBoard(emptyBoard()).board, {}, []), KANBAN_DATA_BRANCH)
  const library = boardLibrary({ transport: scoped, repo, branch: KANBAN_DATA_BRANCH, defaultBranch: "main",
    legacyPath: "board.json", branchPolicy: policy })
  const refused = await asyncRefusal(() => library.index())
  expect(refused).toBeInstanceOf(BoardLibraryError)
  expect((refused as BoardLibraryError).code).toBe("legacy_layout")
  expect(repository.commits).toEqual([])
})
