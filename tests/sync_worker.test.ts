import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { Effect } from "effect"
import { createCard, defaultEnv, deleteCard, updateCard } from "../src/board"
import { defineServerPlugin } from "../src/index"
import { emptyBoard } from "../src/model"
import { preparePublish, read, setConfig, write, type StoredBoard } from "../src/server-store"
import { bindingKey, type SyncConfig } from "../src/sync/config"
import { encodeRemote, GitHubError, MAX_REMOTE_CONFLICTS, publish, validateRemote, type GitHubTransport } from "../src/sync/github"
import { identityStore } from "../src/sync/identity"
import { addProject, emptyIndex, encodeIndex, INDEX_PATH } from "../src/sync/layout"
import { projectBoard, stableStringify } from "../src/sync/projection"
import { diffBoards } from "../src/sync/changes"
import { setupProjectSync } from "../src/sync/server"
import { listProjects, readConfigFile, removeProject, writeProject } from "../src/sync/settings-store"
import type { SyncStatus } from "../src/sync/status"
import { startWorker, workerStore, type WorkerDependencies } from "../src/sync/worker"

const config: SyncConfig = {
  version: 1, boardId: "board-id1", repo: { id: "123", nameWithOwner: "test/board" }, branch: "main", path: "board.json",
  intervalMs: 30_000, paused: false, mode: "join", replica: { id: "replica-a", name: "Server A" },
}
const key = "project-for-g4"
const drain = () => new Promise<void>((resolve) => setImmediate(resolve))
const ASYNC_TIMEOUT_MS = 4_000
async function bounded(promise: Promise<unknown>, message: string) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ASYNC_TIMEOUT_MS)
    })])
  } finally { if (timer !== undefined) clearTimeout(timer) }
}
async function waitFor(read: () => boolean, message: string) {
  const deadline = Date.now() + ASYNC_TIMEOUT_MS
  while (!read()) {
    if (Date.now() >= deadline) throw new Error(message)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}
function clock() {
  let time = 0
  const sleepers = new Map<() => void, number>()
  const workers = new Set<{ idle: () => Promise<void> }>()
  const advance = (next: number) => {
    time = next
    for (const [wake, due] of sleepers) if (due <= time) wake()
  }
  const track = <T extends { idle: () => Promise<void> }>(worker: T) => {
    workers.add(worker)
    return worker
  }
  return {
    now: () => time,
    sleep: (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
      const wakeFn = () => { signal.removeEventListener("abort", wakeFn); sleepers.delete(wakeFn); resolve() }
      sleepers.set(wakeFn, time + ms)
      if (signal.aborted) wakeFn()
      else signal.addEventListener("abort", wakeFn, { once: true })
    }),
    advance,
    async at(next: number) {
      advance(next)
      await bounded(Promise.all([...workers].map((worker) => worker.idle())),
        `Fake clock at ${next} ms did not reach worker idle within ${ASYNC_TIMEOUT_MS} ms.`)
    },
    track,
    start(deps: WorkerDependencies) { return track(startWorker(deps)) },
  }
}

/**
 * An in-memory repository that speaks the multi-project layout: `boards/index.json`
 * plus this project's `boards/<slug>.json`. `document()` still exposes the wire
 * document, so every existing assertion about the shared board is unchanged.
 */
function fixtureTransport(now: () => number) {
  const projectId = config.boardId
  const projectName = "Fixture board"
  const boardPath = "boards/fixture-board.json"
  const stamp = "1970-01-01T00:00:00.000Z"
  let headNumber = 1
  const head = () => headNumber.toString(16).padStart(40, "0")
  const emptyWire = JSON.parse(encodeRemote(config.boardId, projectBoard(emptyBoard()).board, {}, [])) as
    { updatedAt: string; board: ReturnType<typeof projectBoard>["board"] }
  const created = addProject(emptyIndex(stamp), { id: projectId, name: projectName }, stamp)
  if ("error" in created) throw new Error(created.error)
  let indexText = encodeIndex(created.index)
  let boardText = JSON.stringify({ schema: 2, projectId, projectName, version: 1, updatedAt: emptyWire.updatedAt,
    boardId: projectId, board: emptyWire.board, accepted: {}, conflicts: [] })
  const extra = new Map<string, string>()
  const calls = { repo: [] as number[], head: [] as number[], commit: [] as number[], read: [] as string[],
    single: [] as string[] }
  let blocked: (() => Promise<void>) | undefined
  let fault: GitHubError | undefined
  let loseReply = false, contend = false
  let metadata = { id: "123", private: true, defaultBranch: "main" }
  // A scripted read race: the next N reads answer as a momentary disagreement
  // between the branch head and the document, never as a durable fault.
  let raced = 0
  let raceKind: "head" | "document" = "document"
  const parsed = () => JSON.parse(boardText) as Record<string, unknown>
  const wire = () => {
    const doc = parsed()
    if (doc.schema !== 2 || typeof doc.projectId !== "string" || !doc.board) return boardText
    return stableStringify({ schema: 2, boardId: doc.boardId, board: doc.board, accepted: doc.accepted,
      conflicts: doc.conflicts, updatedAt: doc.updatedAt })
  }
  const setWire = (text: string) => {
    const checked = validateRemote(text, { boardId: config.boardId })
    if ("error" in checked) throw new Error("Invalid fixture")
    const current = parsed()
    boardText = JSON.stringify({ ...current, version: Number(current.version) + 1, updatedAt: checked.value.updatedAt,
      boardId: checked.value.boardId, board: checked.value.board, accepted: checked.value.accepted,
      conflicts: checked.value.conflicts })
    headNumber++
  }
  const racedBoard = () => JSON.stringify({ ...parsed(), extra: true })
  const peer = (title: string, changeID?: string) => {
    const checked = validateRemote(wire(), config)
    if ("error" in checked) throw new Error("Invalid fixture")
    const { board, accepted, conflicts } = checked.value
    const local = { ...board, cards: board.cards.map((c) => ({ ...c, sessions: [] })), notifications: [] }
    const env = defaultEnv("Peer")
    const next = changeID ? updateCard(local, changeID, { title }, env) : createCard(local, { title }, env).board
    setWire(encodeRemote(config.boardId, projectBoard(next).board, accepted, conflicts))
  }
  const transport: GitHubTransport = {
    async repo() { calls.repo.push(now()); if (fault) throw fault; return { ...metadata } },
    async head() { calls.head.push(now()); await blocked?.(); if (fault) throw fault; return head() },
    async read(_ref, _branch, path, commit) {
      calls.read.push(commit!)
      if (path === "board.json") throw new GitHubError("missing")
      if (raced > 0 && (raceKind === "head" || path === boardPath)) {
        raced--
        return raceKind === "head"
          ? { text: path === INDEX_PATH ? indexText : boardText,
            commit: (headNumber + 1).toString(16).padStart(40, "0"), blob: "fixture" }
          : { text: racedBoard(), commit: commit!, blob: "fixture" }
      }
      const text = path === INDEX_PATH ? indexText : path === boardPath ? boardText : extra.get(path)
      if (text === undefined) throw new GitHubError("missing")
      return { text, commit: commit ?? head(), blob: "fixture" }
    },
    async commit(_ref, request) {
      calls.commit.push(now())
      expect(request.expectedHead).toBe(head())
      if (contend) { contend = false; peer("Concurrent"); throw new GitHubError("conflict") }
      if (!request.files) {
        // Test-only peer simulation through the old codec. The wiring below is
        // asserted to send `files` only; this branch exists for these fixtures.
        calls.single.push(request.path)
        setWire(request.text)
        if (loseReply) { loseReply = false; throw new GitHubError("timeout") }
        return { head: head() }
      }
      for (const file of request.files) {
        if (file.path === INDEX_PATH) indexText = file.text
        else if (file.path === boardPath) boardText = file.text
        else extra.set(file.path, file.text)
      }
      headNumber++
      if (loseReply) { loseReply = false; throw new GitHubError("timeout") }
      return { head: head() }
    },
    async proveAbsent(_ref, path, at) {
      expect(at).toBe(head())
      if (path === INDEX_PATH || path === boardPath || extra.has(path)) throw new GitHubError("unsafe")
    },
    async assertDescendant(_ref, previous, current) { expect(previous < current).toBe(true) },
    async check() { return { connected: true, private: true, account: "fixture", writeAccess: "verified" } },
  }
  return { calls, transport, peer, document: wire,
    advance: (text: string) => {
      if (!("error" in validateRemote(text, { boardId: config.boardId }))) { setWire(text); return head() }
      // Model an incompatible or corrupt board file: the index still lists it,
      // and the file carries the schema or keys a real writer would leave.
      let doc: Record<string, unknown> = {}
      try { doc = JSON.parse(text) as Record<string, unknown> } catch { /* keep the raw text */ }
      if (doc.boardId !== undefined || doc.projectId !== undefined) {
        const current = parsed()
        boardText = JSON.stringify({ ...current, ...doc, version: Number(current.version) + 1 })
      } else boardText = text
      headNumber++
      return head()
    },
    file: (path: string) => path === INDEX_PATH ? indexText : path === boardPath ? boardText : extra.get(path),
    boardPath: () => boardPath,
    fail: (error?: GitHubError) => { fault = error },
    block: (fn?: () => Promise<void>) => { blocked = fn },
    wobble: (count = 1, kind: "head" | "document" = "document") => { raced = count; raceKind = kind },
    repository: (next: typeof metadata) => { metadata = next },
    race: () => { contend = true }, loseReply: () => { loseReply = true },
  }
}

async function withFile(fn: (file: string) => Promise<void>) {
  const dir = fileURLToPath(new URL("../../../artifacts/temp/", import.meta.url))
  await mkdir(dir, { recursive: true })
  const temp = await mkdtemp(join(dir, "kanban-g4-"))
  try { await fn(join(temp, "sync.json")) } finally { await rm(temp, { force: true, recursive: true }) }
}

function memoryStore() {
  let record: StoredBoard | undefined
  return {
    async get(_key: string) { return structuredClone(record) },
    async set(_key: string, next: StoredBoard) { record = structuredClone(next) },
  }
}

function observeStartup(time: ReturnType<typeof clock>, deps: Omit<WorkerDependencies, "emit">) {
  let finish!: (status: SyncStatus) => void
  const settled = new Promise<SyncStatus>((resolve) => { finish = resolve })
  return { ...time.start({ ...deps, emit: (status) => {
    if (status.state !== "syncing") finish(status)
  } }), settled }
}

test("copied store rebinds to its installation and republishes its reserved edit after losing a stale-head race", async () => withFile(async (file) => {
  const time = clock(), github = fixtureTransport(time.now)
  const a = memoryStore(), b = memoryStore()
  const homeA = join(dirname(file), "left"), homeB = join(dirname(file), "right")
  const identityA = identityStore(key, homeA), identityB = identityStore(key, homeB)
  const seed = "1".padStart(40, "0")
  const snapshot = { head: seed, board: projectBoard(emptyBoard()).board, accepted: {} }
  const left = await setConfig(a, key, config, { expectedVersion: 0, join: snapshot }, identityA)
  const right = await setConfig(b, key, config, { expectedVersion: 0, join: snapshot }, identityB)
  expect(left.replica.id).not.toBe(right.replica.id)
  await b.set(key, (await a.get(key))!) // Only the board store was copied.
  const reserve = async (store: typeof a, title: string) => {
    const prior = (await read(store, key))!
    await write(store, key, createCard(prior.board, { title }, defaultEnv(title)).board, prior.version)
    return preparePublish(store, key, bindingKey(left), seed)
  }
  const leftOps = await reserve(a, "Left edit"), rightOps = await reserve(b, "Right edit")
  expect(leftOps.map((op) => op.seq)).toEqual(rightOps.map((op) => op.seq))
  expect(leftOps[0]!.id).not.toBe(rightOps[0]!.id)
  const attempts: string[] = []
  const transport = { ...github.transport, async commit(ref: SyncConfig["repo"], request: Parameters<GitHubTransport["commit"]>[1]) {
    attempts.push(request.expectedHead)
    const state = (await read(b, key))!.sync!
    expect(state.config?.replica.id).toBe(right.replica.id)
    expect(state.nextSeq).toBe(3)
    expect(state.pending.map(({ id, ...payload }) => {
      expect(id.startsWith(`${right.replica.id}:`)).toBe(true)
      return payload
    })).toEqual(rightOps.map(({ id: _, ...payload }) => payload))
    if (attempts.length === 1) {
      const original = validateRemote(github.document(), config)
      if ("error" in original) throw new Error("Invalid fixture")
      await publish(github.transport, left, leftOps, { value: original.value, commit: seed })
      throw new GitHubError("conflict")
    }
    return github.transport.commit(ref, request)
  } }
  const start = (store: typeof a, identity: typeof identityA, fake: GitHubTransport) =>
    observeStartup(time, { ...time, transport: fake, store: workerStore(store, key, identity),
      readConfig: async () => config, changed: () => {}, log: () => {},
    })
  const loser = start(b, identityB, transport)
  let winner: ReturnType<typeof start> | undefined
  try {
    expect((await loser.settled).state).toBe("connected")
    expect(attempts).toEqual([seed, "2".padStart(40, "0")])
    winner = start(a, identityA, github.transport)
    expect((await winner.settled).state).toBe("connected")
    const shared = validateRemote(github.document(), config)
    if ("error" in shared) throw new Error("Invalid fixture")
    expect(shared.value.board.cards.map((card) => card.title).sort()).toEqual(["Left edit", "Right edit"])
    for (const store of [a, b]) {
      const state = (await read(store, key))!
      expect(state.sync?.pending).toEqual([])
      expect(projectBoard(state.board).fingerprint).toBe(projectBoard(shared.value.board).fingerprint)
    }
    expect(github.calls.commit).toHaveLength(2)
  } finally { await loser.stop(); await winner?.stop() }
}))

test("a legacy saved identity is adopted atomically with pending IDs intact; a join never reuses accepted history", async () => withFile(async (file) => {
  const store = memoryStore()
  const home = dirname(file)
  const installation = identityStore(key, home)
  const replicaId = "fixture-legacy-id"
  const bound = await setConfig(store, key, config, undefined, async ({ name }) => ({
    version: 1, replicaId, name, createdAt: new Date(0).toISOString(),
  }))
  const before = (await read(store, key))!
  await write(store, key, createCard(before.board, { title: "Pending" }, defaultEnv("Fixture")).board, before.version)
  const legacy = (await store.get(key))!
  delete legacy.sync!.installIdentity
  legacy.sync!.pending = legacy.sync!.pending.map((op) => ({ ...op, id: `${replicaId}:${op.seq}` }))
  await store.set(key, legacy)
  const migrated = await setConfig(store, key, config, undefined, installation)
  expect(migrated.replica.id).toBe(bound.replica.id)
  expect((await read(store, key))?.sync?.pending).toEqual(legacy.sync?.pending)
  const [name] = await readdir(home)
  expect(name).toMatch(/^identity-[a-f0-9]{16}\.json$/)
  const path = join(home, name!)
  expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ version: 1, replicaId, name: config.replica.name })
  if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600)
  const other = await setConfig(memoryStore(), key, config, { expectedVersion: 0, join: {
    head: "a".repeat(40), board: projectBoard(emptyBoard()).board, accepted: { [replicaId]: { ids: [`${replicaId}:1`] } },
  } }, installation)
  expect(other.replica.id).not.toBe(replicaId)
}))

test("a restored queue reconciles the lost creation and its accepted conflicts before changing IDs", async () => withFile(async (file) => {
  const time = clock(), github = fixtureTransport(time.now)
  const original = memoryStore(), restored = memoryStore()
  const identityA = identityStore(key, join(dirname(file), "original"))
  const identityB = identityStore(key, join(dirname(file), "restore"))
  const document = () => {
    const decoded = validateRemote(github.document(), config)
    if ("error" in decoded) throw new Error("Invalid fixture")
    return decoded.value
  }
  github.peer("Initial")
  const head = await github.transport.head(config.repo, config.branch) as string
  const bound = await setConfig(original, key, config, { expectedVersion: 0, join: { head, ...document() } }, identityA)
  const local = (await read(original, key))!
  const edited = updateCard(local.board, local.board.cards[0]!.id, { title: "Local attempt" }, defaultEnv("Original"))
  const created = createCard(edited, { title: "Do not resurrect" }, defaultEnv("Original"))
  await write(original, key, created.board, local.version)
  const pending = await preparePublish(original, key, bindingKey(bound), head)
  await restored.set(key, (await original.get(key))!)
  const copied = await restored.get(key)
  github.peer("Peer title", local.board.cards[0]!.id)
  const advanced = await github.transport.head(config.repo, config.branch) as string
  github.loseReply()
  await expect(publish(github.transport, bound, pending, { value: document(), commit: advanced })).rejects.toThrow("timed out")
  expect(document().board.cards.map((c) => c.id)).toContain(created.card.id)
  const acceptedHead = await github.transport.head(config.repo, config.branch) as string
  const beforeDelete = document()
  const deleted = deleteCard({ ...beforeDelete.board, cards: beforeDelete.board.cards.map((card) => ({ ...card, sessions: [] })), notifications: [] },
    created.card.id)
  const peer = { ...bound, replica: { id: "fixture-peer", name: "Peer" } }
  const peerOps = diffBoards(beforeDelete.board, projectBoard(deleted).board).map((op, i) =>
    ({ ...op, seq: i + 1, id: `fixture-peer:${i + 1}:peer-token`, actor: "Peer", createdAt: new Date(0).toISOString() }))
  const remote = await publish(github.transport, peer, peerOps, { value: beforeDelete, commit: acceptedHead })

  const start = (transport: GitHubTransport) => observeStartup(time, {
    ...time, store: workerStore(restored, key, identityB), transport, readConfig: async () => config,
    changed: () => {}, log: () => {},
  })
  for (const transport of [
    { ...github.transport, async read() { throw new GitHubError("timeout") } },
    { ...github.transport, async repo() { return { id: "wrong", private: true, defaultBranch: "main" } } },
  ]) {
    const worker = start(transport)
    try {
      expect(await worker.settled).toMatchObject({ state: "needs-attention", pending: pending.length, message: expect.any(String) })
      expect(await restored.get(key)).toEqual(copied)
      expect(github.calls.commit).toHaveLength(2)
    } finally { await worker.stop() }
  }
  const worker = start(github.transport)
  try {
    expect(await worker.settled).toMatchObject({ state: "connected", pending: 0, conflicts: 1 })
    const after = (await read(restored, key))!
    expect(after.sync?.config?.replica.id).not.toBe(bound.replica.id)
    expect(after.sync?.receipt.opIds).toEqual(pending.map((op) => op.id))
    expect(after.sync?.pending).toEqual([])
    expect(after.sync?.recovery.map((op) => op.id)).toEqual(remote.nextDocument.conflicts.map((c) => c.opId))
    expect(projectBoard(after.board).board).toEqual(remote.nextDocument.board)
    expect(document().board.cards.map((c) => c.id)).not.toContain(created.card.id)
    expect(github.calls.commit).toHaveLength(2)
  } finally { await worker.stop() }
}))

test("rekeyed queue still recognizes an original request that lands after the first read", async () => withFile(async (file) => {
  const time = clock(), github = fixtureTransport(time.now)
  const a = memoryStore(), b = memoryStore()
  const head = "1".padStart(40, "0")
  const bound = await setConfig(a, key, config, { expectedVersion: 0,
    join: { head, board: projectBoard(emptyBoard()).board, accepted: {} } }, identityStore(key, join(dirname(file), "a")))
  const prior = (await read(a, key))!
  await write(a, key, createCard(prior.board, { title: "Already in flight" }, defaultEnv("Fixture")).board, prior.version)
  const pending = await preparePublish(a, key, bindingKey(bound), head)
  await b.set(key, (await a.get(key))!)
  let attempts = 0
  const transport = { ...github.transport, async commit() {
    attempts++
    const decoded = validateRemote(github.document(), config)
    if ("error" in decoded) throw new Error("Invalid fixture")
    await publish(github.transport, bound, pending, { value: decoded.value, commit: head })
    throw new GitHubError("conflict")
  } }
  const worker = observeStartup(time, { ...time, transport, store: workerStore(b, key, identityStore(key, join(dirname(file), "b"))),
    readConfig: async () => config, changed: () => {}, log: () => {} })
  try {
    expect(await worker.settled).toMatchObject({ state: "connected", pending: 0 })
    const restored = (await read(b, key))!
    expect(restored.sync?.receipt.opIds).toEqual(pending.map((op) => op.id))
    expect(restored.sync?.pending).toEqual([])
    expect(restored.board.cards.map((c) => c.title)).toEqual(["Already in flight"])
    expect(attempts).toBe(1)
    expect(github.calls.commit).toHaveLength(1)
  } finally { await worker.stop() }
}))

test("a retained queue whose settings name another target reports it and never spins", async () => withFile(async (file) => {
  // The first case is a persistent difference. The second models owner settings
  // that keep naming a different repository while the worker is running (for
  // example, a rewrites race); that used to re-arm an immediate cycle each pass.
  const other: SyncConfig = { ...config, repo: { id: "456", nameWithOwner: "test/other" } }
  const variants = [
    { label: "other-repo", rewrite: false },
    { label: "settings-rewritten", rewrite: true },
  ]
  for (const variant of variants) {
    const time = clock(), github = fixtureTransport(time.now)
    const store = memoryStore()
    const identity = identityStore(key, join(dirname(file), variant.label))
    const bound = await setConfig(store, key, config, { expectedVersion: 0, join: {
      head: "1".padStart(40, "0"), board: projectBoard(emptyBoard()).board, accepted: {},
    } }, identity)
    const saved = (await read(store, key))!
    await write(store, key, createCard(saved.board, { title: "Retained edit" }, defaultEnv("Fixture")).board, saved.version)
    const queue = (await read(store, key))!.sync!.pending
    expect(queue.length).toBeGreaterThan(0)
    let calls = 0, reads = 0
    const counted = {
      async get(id: string) { calls++; return store.get(id) },
      async set(id: string, value: StoredBoard) { calls++; return store.set(id, value) },
    }
    const worker = time.start({ ...time, transport: github.transport, store: workerStore(counted, key, identity),
      readConfig: async () => (variant.rewrite ? (reads++ % 2 ? other : config) : other),
      emit: () => {}, changed: () => {}, log: () => {} })
    try {
      await time.at(0)
      const status = worker.status()
      expect(status).toMatchObject({ state: "needs-attention", pending: queue.length })
      expect(status.message).toContain("different target")
      expect(status.message).toContain("cannot be redirected")
      expect(status.message).toContain("Disconnect and reconnect")
      expect(github.calls.head).toEqual([])
      expect(github.calls.commit).toEqual([])
      // Idle is CPU-free: no clock movement must produce no further store calls.
      const first = calls
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(calls).toBe(first)
      await time.at(29_999)
      expect(calls).toBe(first)
      // Exactly one more cycle when the normal interval is due, and no publish.
      await time.at(30_000)
      expect(calls - first).toBeGreaterThan(0)
      expect(calls - first).toBeLessThanOrEqual(4)
      expect(github.calls.head).toEqual([])
      expect(github.calls.commit).toEqual([])
      expect((await read(store, key))!.sync!.pending).toEqual(queue)
      expect((await read(store, key))!.sync!.config!.replica.id).toBe(bound.replica.id)
    } finally { await worker.stop() }
  }
}))

test("a 120-operation backlog drains in bounded publish batches, separate from the conflict cap", async () => withFile(async (file) => {
  const time = clock(), github = fixtureTransport(time.now)
  const store = memoryStore()
  const identity = identityStore(key, dirname(file))
  const bound = await setConfig(store, key, config, { expectedVersion: 0, join: {
    head: "1".padStart(40, "0"), board: projectBoard(emptyBoard()).board, accepted: {},
  } }, identity)
  const before = (await read(store, key))!
  let board = before.board
  // One created card queues its creation and its activity entry: 120 operations.
  for (let i = 1; i <= 60; i++) board = createCard(board, { title: `Backlog ${i}` }, defaultEnv("Fixture")).board
  await write(store, key, board, before.version)
  expect((await read(store, key))!.sync!.pending).toHaveLength(120)
  const document = () => {
    const decoded = validateRemote(github.document(), config)
    if ("error" in decoded) throw new Error("Invalid fixture")
    return decoded.value
  }
  const acknowledged = () => document().accepted[bound.replica.id!]?.ids.length ?? 0
  const batches: number[] = []
  const transport: GitHubTransport = { ...github.transport, async commit(ref, request) {
    const prior = acknowledged()
    const result = await github.transport.commit(ref, request)
    batches.push(acknowledged() - prior)
    return result
  } }
  const worker = observeStartup(time, { ...time, transport, store: workerStore(store, key, identity),
    readConfig: async () => config, changed: () => {}, log: () => {} })
  try {
    expect((await worker.settled).state).toBe("connected")
    expect(MAX_REMOTE_CONFLICTS).toBe(100)
    expect(batches).toEqual([50, 50, 20])
    const shared = document()
    expect(shared.board.cards).toHaveLength(60)
    expect(shared.conflicts).toEqual([])
    const after = (await read(store, key))!
    expect(after.sync!.pending).toEqual([])
    expect(projectBoard(after.board).fingerprint).toBe(projectBoard(shared.board).fingerprint)
  } finally { await worker.stop() }
}))

async function withServer(fn: (values: Awaited<ReturnType<typeof fixtureServer>>) => Promise<void>) {
  await withFile(async (file) => {
    const server = await fixtureServer(file)
    try { await fn(server) } finally { await server.close() }
  })
}

async function fixtureServer(file: string) {
  await writeProject(file, key, config)
  const time = clock()
  const github = fixtureTransport(time.now)
  const records = new Map<string, StoredBoard>()
  const store = {
    get: async (id: string) => records.get(id),
    set: async (id: string, value: StoredBoard) => { records.set(id, structuredClone(value)) },
  }
  // A previously confirmed join. Startup must resume it without an open panel,
  // not silently join a remote simply because a new settings entry appeared.
  await setConfig(store, key, config, { expectedVersion: 0, checkout: "/fixture/main", join: {
    head: "1".padStart(40, "0"), board: projectBoard(emptyBoard()).board, accepted: {},
  } }, identityStore(key, dirname(file)))
  type Handlers = Record<string, (input: any, rpc: any) => Effect.Effect<any, any>>
  type Event = { name: string; data: { projectID: string; version?: number; status?: SyncStatus } }
  type Host = Parameters<ReturnType<typeof defineServerPlugin>["effect"]>[0]
  const logs: string[] = []
  const locations: Array<{ close: () => void; ended: Promise<void> }> = []
  const plugin = defineServerPlugin((project, kv, callbacks, checkout) => {
    const worker = setupProjectSync(project, kv, callbacks, checkout,
      { ...time, file, jitter: () => 0, transport: github.transport, log: (line) => logs.push(line) })
    time.track(worker)
    return worker
  })
  async function open(label: string, project = key) {
    const events: Event[] = []
    const tools = new Map<string, any>()
    const subscribers = new Set<(event: Event) => void>()
    let handlers!: Handlers
    let close!: () => void, ready!: () => void
    const directory = `/fixture/${label}`
    const started = new Promise<void>((r) => { ready = r })
    const end = new Promise<void>((r) => { close = r })
    const ctx = {
      options: { planning: false },
      location: { directory, project: { id: project, directory } },
      storage: {
        get: (id: string) => Effect.promise(() => store.get(id)),
        set: (id: string, value: StoredBoard) => Effect.promise(() => store.set(id, value)),
      },
      session: {
        get: ({ sessionID }: { sessionID: string }) => Effect.succeed({
          // A genuinely foreign session: another project and another directory. A session with another id but this
          // same directory is the host's duplicate-id case, accepted by the canonical-directory comparison.
          projectID: sessionID === "foreign" ? "foreign-project" : project, title: "Local | fixture",
          location: { directory: sessionID === "foreign" ? "/fixture/foreign" : directory },
        }),
      },
      permission: { assert: () => Effect.void },
      rpc: { register: (_definition: unknown, routes: Handlers) => Effect.sync(() => {
        handlers = routes
        return { events: { emit: (name: string, data: Event["data"]) => Effect.sync(() => {
          const event = { name, data }
          events.push(event)
          for (const receive of subscribers) receive(event)
        }) } }
      }) },
      tool: { transform: (fn: (editor: any) => void) => Effect.sync(() => fn({
        namespace: () => {}, add: (tool: any) => tools.set(tool.name, tool),
      })) },
    } as unknown as Host
    const ended = Effect.runPromise(Effect.scoped(plugin.effect(ctx).pipe(Effect.andThen(Effect.promise(() => { ready(); return end })))))
    const location = { close, ended }
    locations.push(location)
    await started
    return { events, tools, subscribers, async close() { close(); await ended },
      rpc: (name: string, input: object = {}) => Effect.runPromise(handlers[name]!({ sessionID: "fixture", ...input }, {
        error: (_kind: string, message: string) => new Error(message),
      })),
    }
  }
  return { file, time, github, logs, open, store,
    current: () => read(store, key),
    async close() { for (const x of locations) { x.close(); await x.ended }; await drain() },
  }
}

test("owner-private settings are atomic, strict and never replace a malformed file", async () => withFile(async (file) => {
  expect(await readConfigFile(file)).toEqual({})
  await Promise.all([writeProject(file, "one", config), writeProject(file, "two", config)])
  expect(await listProjects(file)).toEqual(["one", "two"])
  if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600)
  await removeProject(file, "one")
  expect(await readConfigFile(file)).toEqual({ two: { ...config, replica: { name: config.replica.name } } })
  await expect(writeProject(file, "three", { ...config, intervalMs: 100 })).rejects.toThrow("Invalid")
  await writeFile(file, '{"version":2,"projects":{}}')
  await expect(writeProject(file, "two", config)).rejects.toThrow("unreadable or invalid")
  await expect(readConfigFile(file)).rejects.toThrow("unreadable or invalid")
}))

test("normal setup syncs without a panel; two worktrees share a job and panel/agent writes wake it", async () => withServer(async (s) => {
  s.github.peer("Startup card")
  const a = await s.open("main")
  const b = await s.open("linked")
  await s.time.at(0)
  expect(s.github.calls.head).toEqual([0])
  expect((await s.current())?.board.cards.map((card) => card.title)).toEqual(["Startup card"])
  expect(a.events.some((e) => e.name === "changed")).toBe(true)
  expect(b.events.some((e) => e.name === "syncChanged" && e.data.status?.state === "connected")).toBe(true)
  await expect(a.rpc("syncNow", { sessionID: "foreign" })).rejects.toThrow("destination project")
  const local = await a.rpc("read")
  await a.rpc("mutate", { op: { version: local.version, actor: "Panel", change: { kind: "create", input: { title: "Panel card" } } } })
  await s.time.at(1999)
  expect(s.github.calls.commit).toEqual([])
  await s.time.at(2000)
  expect(s.github.calls.commit).toEqual([2000])
  expect(s.github.document()).toContain("Panel card")
  const savedId = (await s.current())?.sync?.config?.replica.id
  expect(savedId).toMatch(/^[a-f0-9-]{36}$/)
  expect(savedId).not.toBe(config.replica.id)
  const published = validateRemote(s.github.document(), config)
  expect(published).toMatchObject({ value: { accepted: { [savedId!]: { ids: [expect.stringContaining(`${savedId}:1:`),
    expect.stringContaining(`${savedId}:2:`)] } } } })
  await Effect.runPromise(b.tools.get("create").execute({ title: "Agent card" }, { sessionID: "fixture" }))
  await a.close()
  await s.time.at(4000)
  expect(s.github.calls.commit).toEqual([2000, 4000])
  expect(s.github.document()).toContain("Agent card")
  expect((await s.current())?.sync?.pending).toEqual([])
  expect(s.github.calls.repo).toEqual([0])
  await b.close()
  await s.time.at(35_000)
  expect(s.github.calls.head).toEqual([0, 2000, 4000])
}))

test("disconnect requires owner file removal and preserves queued board history without a restart", async () => withServer(async (s) => {
  const a = await s.open("main")
  await s.time.at(0)
  const local = await a.rpc("read")
  await a.rpc("mutate", { op: { version: local.version, actor: "Panel", change: { kind: "create", input: { title: "Keep pending" } } } })
  await expect(a.rpc("syncDisconnect")).rejects.toThrow("owner settings")
  await expect(a.rpc("syncBind", { sessionID: "foreign" })).rejects.toThrow("destination project")
  const before = await s.current()
  await removeProject(s.file, key)
  await a.rpc("syncDisconnect")
  await expect(a.rpc("syncBind")).rejects.toThrow("Save owner settings")
  await s.time.at(30_000)
  expect((await a.rpc("syncStatus")).status).toMatchObject({ state: "off", pending: before?.sync?.pending.length })
  expect(await s.current()).toEqual(before)
  expect(s.github.calls.head).toEqual([0])
  expect(s.github.calls.commit).toEqual([])
}))

test("the layout verify surface reports the registered project and its file", async () => withServer(async (s) => {
  const a = await s.open("layout")
  await s.time.at(0)
  const result = await a.rpc("syncLayout")
  expect(result.layout).toMatchObject({ branch: "main", index: { present: true, projects: 1, archived: 0 },
    registered: true, file: "boards/fixture-board.json", legacy: false, problems: [], unregistered: null })
  expect(result.layout.projects).toEqual([{ id: config.boardId, name: "Fixture board",
    file: "boards/fixture-board.json", present: true, updatedAt: "1970-01-01T00:00:00.000Z" }])
}))

test("a fresh settings entry never auto-joins; only the selected project's bind RPC joins it", async () => withServer(async (s) => {
  const other = "project-for-explicit-bind"
  await writeProject(s.file, other, config)
  const a = await s.open("explicit", other)
  await s.time.at(0)
  expect(s.github.calls.head).toEqual([])
  expect((await a.rpc("syncStatus")).status.state).toBe("needs-attention")
  expect(await a.rpc("read")).toEqual({ projectID: other, doc: null })
  const checked = await a.rpc("syncPreview")
  expect(checked).toMatchObject({ projectID: other, preview: { remotePresent: true } })
  expect(await a.rpc("read")).toEqual({ projectID: other, doc: null })
  await a.rpc("syncBind")
  expect(await a.rpc("read")).toMatchObject({ projectID: other, version: 1 })
  await s.time.at(1)
  expect((await a.rpc("syncStatus")).status.state).toBe("connected")
  expect(s.github.calls.commit).toEqual([])
}))

test("30s idle check; 60s reload reschedules; pause, resume, single Sync now, and rate limit floor", async () => withServer(async (s) => {
  const a = await s.open("main")
  await s.time.at(0)
  const original = (await s.current())?.version
  await s.time.at(29_999)
  expect(s.github.calls.head).toEqual([0])
  await s.time.at(30_000)
  expect(s.github.calls.head).toEqual([0, 30_000])
  expect((await s.current())?.version).toBe(original!)
  await writeProject(s.file, key, { ...config, intervalMs: 60_000 })
  await a.rpc("syncReload")
  await s.time.at(31_000)
  await s.time.at(60_000)
  expect(s.github.calls.head).toEqual([0, 30_000])
  await s.time.at(90_000)
  expect(s.github.calls.head).toEqual([0, 30_000, 90_000])
  await writeProject(s.file, key, { ...config, paused: true })
  await a.rpc("syncReload")
  await s.time.at(91_000)
  expect((await a.rpc("syncStatus")).status.state).toBe("paused")
  await a.rpc("syncNow")
  await s.time.at(92_000)
  expect(s.github.calls.head).toHaveLength(3)
  await writeProject(s.file, key, config)
  let unblock!: () => void
  const blocked = new Promise<void>((r) => { unblock = r })
  s.github.block(() => blocked)
  s.time.advance(93_000)
  await a.rpc("syncReload")
  await waitFor(() => s.github.calls.head.length === 4, "The blocked reload did not start its GitHub head read.")
  expect(s.github.calls.head).toHaveLength(4)
  await Promise.all([a.rpc("syncNow"), a.rpc("syncNow"), a.rpc("syncNow")])
  s.github.block()
  unblock()
  await s.time.at(94_000)
  expect(s.github.calls.head).toHaveLength(4)
  s.github.fail(new GitHubError("rate_limit", 42_000))
  await a.rpc("syncNow")
  await s.time.at(94_000)
  expect((await a.rpc("syncStatus")).status.nextRetryAt).toBe(136_000)
  s.github.fail()
  await a.close()
  const reopened = await s.open("reload")
  await reopened.rpc("syncNow")
  await reopened.rpc("syncReload")
  await s.time.at(135_999)
  expect(s.github.calls.head).toHaveLength(5)
  await s.time.at(136_000)
  expect(s.github.calls.head).toHaveLength(6)
  expect(s.github.calls.commit).toEqual([])
}))

test("a rate limit received after the last scope closes is saved and honored by pause, resume and Sync now", async () => withServer(async (s) => {
  const a = await s.open("main")
  await s.time.at(0)
  let unblock!: () => void
  const blocked = new Promise<void>((resolve) => { unblock = resolve })
  s.github.block(() => blocked)
  try {
    s.time.advance(1_000)
    await a.rpc("syncNow")
    await waitFor(() => s.github.calls.head.length === 2, "The blocked Sync now did not start its GitHub head read.")
    expect(s.github.calls.head).toEqual([0, 1_000])
    await a.close()
    const replacement = await s.open("new-location")
    await replacement.rpc("syncNow")
    s.time.advance(2_000)
    expect(s.github.calls.head).toEqual([0, 1_000])
    s.github.fail(new GitHubError("rate_limit", 42_000))
    s.github.block()
    unblock()
    await s.time.at(2_000)
    expect((await s.current())?.sync?.cooldownUntil).toBe(44_000)
    expect((await replacement.rpc("syncStatus")).status.nextRetryAt).toBe(44_000)
    await replacement.close()
    s.github.fail()

    // A fresh worker outside the location registry can only learn the deadline from the saved record.
    const worker = s.time.start({ ...s.time, transport: s.github.transport, store: workerStore(s.store, key, identityStore(key, dirname(s.file))),
      readConfig: async () => (await readConfigFile(s.file))[key], emit: () => {}, changed: () => {}, log: () => {} })
    try {
      await s.time.at(3_000)
      expect(worker.status().nextRetryAt).toBe(44_000)
      await writeProject(s.file, key, { ...config, paused: true })
      worker.reload()
      worker.now()
      await s.time.at(4_000)
      expect(worker.status().state).toBe("paused")
      await writeProject(s.file, key, config)
      worker.reload()
      worker.now()
      await s.time.at(43_999)
      expect(worker.status().nextRetryAt).toBe(44_000)
      expect(s.github.calls.head).toEqual([0, 1_000])
      await s.time.at(44_000)
      expect(s.github.calls.head).toEqual([0, 1_000, 44_000])
      expect(worker.status().state).toBe("connected")
    } finally { await worker.stop() }
  } finally { unblock() }
}))

test("Test connection, bind and worker report the exact unsupported board message without a write", async () => withServer(async (s) => {
  const message = "Unsupported shared-board format. Update the Kanban plugin on every computer. Nothing was published."
  s.github.advance(JSON.stringify({ ...JSON.parse(s.github.document()), schema: 1 }))
  const before = await s.current()
  const a = await s.open("main")
  await s.time.at(0)
  expect((await a.rpc("syncStatus")).status).toMatchObject({ state: "needs-attention", message })
  await expect(a.rpc("syncPreview")).rejects.toHaveProperty("message", message)
  await expect(a.rpc("syncBind")).rejects.toHaveProperty("message", message)
  expect(await s.current()).toEqual(before)
  expect(s.github.calls.commit).toEqual([])
}))

test("a full active receipt window seals history and drains pending edits", async () => withServer(async (s) => {
  const saved = (await s.current())!
  const id = saved.sync!.config!.replica.id!
  const original = projectBoard(saved.board).board
  const prior = Array.from({ length: 2_000 }, (_, i) => `${id}:${i + 1}:test-token`)
  s.github.advance(encodeRemote(config.boardId, original, { [id]: { ids: prior } }, []))
  const a = await s.open("main")
  await s.time.at(0)
  await a.rpc("mutate", { op: { version: saved.version, actor: "Panel", change: { kind: "create", input: { title: "Keep pending" } } } })
  const queue = (await s.current())?.sync?.pending
  expect(queue).toHaveLength(2)
  await s.time.at(2_000)
  expect((await a.rpc("syncStatus")).status).toMatchObject({ state: "connected", pending: 0 })
  expect((await s.current())?.sync?.pending).toEqual([])
  expect((await s.current())?.sync?.accepted?.[id]?.ids).toEqual([...prior, ...queue!.map(({ id }) => id)])
  expect(JSON.parse(s.github.document()).accepted[id].ids).toEqual(queue!.map(({ id }) => id))
  expect(s.github.calls.commit).toEqual([2_000])
}))

test("peer changes reach both subscribers without an echo, and a stale head/lost reply does not duplicate local operations", async () => withServer(async (s) => {
  const a = await s.open("main")
  await s.time.at(0)
  const panels: number[][] = [[], []]
  for (const panel of panels) a.subscribers.add((e) => { if (e.name === "changed") panel.push(e.data.version!) })
  s.github.peer("Peer card")
  await s.time.at(30_000)
  expect(panels).toEqual([[2], [2]])
  expect(s.github.calls.commit).toEqual([])
  await a.rpc("mutate", { op: { version: 2, actor: "Panel", change: { kind: "create", input: { title: "Local card" } } } })
  s.github.race()
  s.github.loseReply()
  await s.time.at(32_000)
  expect(s.github.calls.commit).toEqual([32_000, 32_000])
  expect((await s.current())?.sync?.pending).toEqual([])
  expect((await s.current())?.board.cards.map((c) => c.title).sort()).toEqual(["Concurrent", "Local card", "Peer card"])
  await s.time.at(62_000)
  expect(s.github.calls.commit).toHaveLength(2)
}))

test("missing credentials and malformed settings report safely and preserve the durable queue", async () => withServer(async (s) => {
  const a = await s.open("main")
  const other = await s.open("unconfigured", "other-project")
  await s.time.at(0)
  expect((await other.rpc("syncStatus")).status.state).toBe("off")
  const local = await a.rpc("read")
  await a.rpc("mutate", { op: { version: local.version, actor: "Panel", change: { kind: "create", input: { title: "Offline edit" } } } })
  s.github.fail(new GitHubError("auth"))
  await s.time.at(2000)
  const failed = (await a.rpc("syncStatus")).status
  expect(failed).toMatchObject({ state: "needs-attention", pending: 2, message: "GitHub sign-in or repository access is unavailable." })
  expect((await s.current())?.board.cards[0]?.title).toBe("Offline edit")
  expect(s.github.calls.commit).toEqual([])
  await writeFile(s.file, "malformed synthetic-private-sentinel")
  await a.rpc("syncReload")
  await s.time.at(2000)
  expect((await a.rpc("syncStatus")).status.message).toMatch(/owner's settings file/)
  expect((await s.current())?.sync?.pending.length).toBe(failed.pending)
  expect(JSON.stringify(s.logs)).not.toContain("synthetic-private-sentinel")
}))

test("conflict review is versioned; reapplying queues a new change through the normal board route", async () => withServer(async (s) => {
  s.github.peer("Before")
  const a = await s.open("main")
  await s.time.at(0)
  const saved = (await s.current())!
  const id = saved.board.cards[0]!.id
  await a.rpc("mutate", { op: { version: saved.version, actor: "Panel", change: { kind: "update", id, patch: { title: "Second" } } } })
  s.github.peer("First", id)
  await s.time.at(2_000)
  const list = await a.rpc("syncConflicts")
  const conflict = list.conflicts.find((c: { field: string }) => c.field === "title")
  expect(conflict).toMatchObject({ kept: "First", attempted: "Second", canReapply: true })
  const change = { kind: "resolveSyncConflict", id: conflict.id, action: "reapply" }
  await expect(a.rpc("mutate", { op: { version: saved.version, actor: "Panel", change } })).rejects.toThrow("changed")
  await a.rpc("mutate", { op: { version: list.version, actor: "Panel", change } })
  await s.time.at(4_000)
  expect(s.github.calls.commit).toEqual([2_000, 4_000])
  expect((await a.rpc("syncConflicts")).conflicts).toEqual([])
  expect((await s.current())?.board.cards[0]?.title).toBe("Second")
}))

/**
 * A conditional watcher fixture. The branch head and document each have an
 * ETag; `probeHead`/`probeDocument` answer 304 while those match, and the
 * counters record real reads, writes and events separately from idle checks.
 */
async function conditionalFixture(file: string, options: { intervalMs?: number; pollAfterMs?: number } = {}) {
  await writeProject(file, key, { ...config, ...(options.intervalMs && { intervalMs: options.intervalMs as SyncConfig["intervalMs"] }) })
  const time = clock()
  const store = memoryStore()
  const identity = identityStore(key, join(dirname(file), "conditional"))
  const projectId = config.boardId, projectName = "Fixture board", boardPath = "boards/fixture-board.json"
  const stamp = "1970-01-01T00:00:00.000Z"
  let headNumber = 1
  const headValue = () => headNumber.toString(16).padStart(40, "0")
  const created = addProject(emptyIndex(stamp), { id: projectId, name: projectName }, stamp)
  if ("error" in created) throw new Error(created.error)
  const indexText = encodeIndex(created.index)
  const initial = JSON.parse(encodeRemote(config.boardId, projectBoard(emptyBoard()).board, {}, [])) as
    { updatedAt: string; board: ReturnType<typeof projectBoard>["board"] }
  let boardText = JSON.stringify({ schema: 2, projectId, projectName, version: 1, updatedAt: initial.updatedAt,
    boardId: projectId, board: initial.board, accepted: {}, conflicts: [] })
  const state = {
    headEtag: '"head-1"', docEtag: '"doc-1"', pollAfterMs: options.pollAfterMs,
    heads: 0, reads: 0, commits: 0,
  }
  let fault: GitHubError | undefined
  let blocked: (() => Promise<void>) | undefined
  const transport: GitHubTransport = {
    async repo() { return { id: "123", private: true, defaultBranch: "main" } },
    async head() { throw new Error("the conditional watcher must use probeHead") },
    async read(_ref, _branch, path, commit) {
      state.reads++
      const text = path === INDEX_PATH ? indexText : path === boardPath ? boardText : undefined
      if (text === undefined) throw new GitHubError("missing")
      return { text, commit: commit ?? headValue(), blob: "fixture" }
    },
    async commit() { state.commits++; throw new Error("no commit expected") },
    async assertDescendant() {},
    async check() { return { connected: true, private: true, account: "fixture", writeAccess: "verified" } },
    async probeHead(_ref, _branch, etag) {
      state.heads++
      await blocked?.()
      if (fault) throw fault
      if (etag === state.headEtag) return { notModified: true, ...(state.pollAfterMs && { pollAfterMs: state.pollAfterMs }) }
      return { notModified: false, value: { head: headValue() }, etag: state.headEtag,
        ...(state.pollAfterMs && { pollAfterMs: state.pollAfterMs }) }
    },
    async probeDocument(_ref, _branch, path, commit, etag) {
      await blocked?.()
      if (fault) throw fault
      if (etag === state.docEtag) return { notModified: true }
      state.reads++
      const text = path === INDEX_PATH ? indexText : boardText
      return { notModified: false, value: { text, commit: commit!, blob: "fixture" }, etag: state.docEtag }
    },
  }
  await setConfig(store, key, config, { expectedVersion: 0, join: {
    head: headValue(), board: projectBoard(emptyBoard()).board, accepted: {},
  } }, identity)
  const count = { get: 0, set: 0 }
  const counted = {
    async get(id: string) { count.get++; return store.get(id) },
    async set(id: string, value: StoredBoard) { count.set++; return store.set(id, value) },
  }
  const events: SyncStatus[] = [], changed: number[] = []
  const worker = time.start({
    ...time, transport, store: workerStore(counted, key, identity), emitDelay: 60_000,
    readConfig: async () => (await readConfigFile(file))[key],
    emit: (status) => events.push(status), changed: (version) => changed.push(version), log: () => {},
  })
  return { time, state, count, events, changed, worker, store, transport, boardPath: () => boardPath,
    advance(document: string) {
      const checked = validateRemote(document, { boardId: config.boardId })
      if ("error" in checked) throw new Error("Invalid fixture")
      const current = JSON.parse(boardText) as Record<string, unknown>
      boardText = JSON.stringify({ ...current, version: Number(current.version) + 1, updatedAt: checked.value.updatedAt,
        board: checked.value.board, accepted: checked.value.accepted, conflicts: checked.value.conflicts })
      headNumber++
      state.headEtag = `"head-${headNumber}"`
      state.docEtag = `"doc-${headNumber}"`
    },
    fail(error?: GitHubError) { fault = error },
    block(fn?: () => Promise<void>) { blocked = fn },
  }
}

test("a 304 conditional check writes and emits nothing across five idle checks; a changed head/ETag pulls once", async () => withFile(async (file) => {
  const fixture = await conditionalFixture(file)
  try {
    await fixture.time.at(0)
    expect(fixture.events.map((e) => e.state)).toEqual(["connected"])
    const base = { ...fixture.count }, reads = fixture.state.reads
    for (let i = 1; i <= 5; i++) await fixture.time.at(i * 30_000)
    // Five idle checks: every answer was 304, so no store write, no decode, no event.
    expect(fixture.count.set).toBe(base.set)
    expect(fixture.state.reads).toBe(reads)
    expect(fixture.events).toHaveLength(1)
    expect(fixture.changed).toEqual([])
    fixture.advance(encodeRemote(config.boardId,
      projectBoard(createCard(emptyBoard(), { title: "Conditional peer" }, defaultEnv("Peer")).board).board, {}, []))
    await fixture.time.at(180_000)
    // A new head is read as the index plus the project's board file.
    expect(fixture.state.reads).toBe(reads + 2)
    expect(fixture.changed.length).toBeGreaterThan(0)
    expect(fixture.events).toHaveLength(1)
    expect((await read(fixture.store, key))!.board.cards.map((card) => card.title)).toContain("Conditional peer")
  } finally { await fixture.worker.stop() }
}))

test("x-poll-interval raises the idle floor while a local write still wakes the watcher within 2s", async () => withFile(async (file) => {
  const fixture = await conditionalFixture(file, { pollAfterMs: 120_000 })
  try {
    await fixture.time.at(0)
    const heads = fixture.state.heads
    await fixture.time.at(30_000)
    await fixture.time.at(60_000)
    expect(fixture.state.heads).toBe(heads)
    fixture.worker.localWrite()
    await fixture.time.at(61_999)
    expect(fixture.state.heads).toBe(heads)
    await fixture.time.at(62_000)
    expect(fixture.state.heads).toBe(heads + 1)
    // The next idle check waits for the renewed x-poll-interval floor, not 30s.
    await fixture.time.at(181_999)
    expect(fixture.state.heads).toBe(heads + 1)
    await fixture.time.at(182_000)
    expect(fixture.state.heads).toBe(heads + 2)
  } finally { await fixture.worker.stop() }
}))

test("exponential backoff retries with one transition event per state, not one per retry timestamp", async () => withFile(async (file) => {
  const fixture = await conditionalFixture(file)
  try {
    fixture.fail(new GitHubError("timeout"))
    await fixture.time.at(0)
    expect(fixture.events.map((e) => e.state)).toEqual(["needs-attention"])
    const attempts = () => fixture.state.heads
    expect(attempts()).toBe(1)
    await fixture.time.at(4_999)
    expect(attempts()).toBe(1)
    await fixture.time.at(5_000)
    expect(attempts()).toBe(2)
    await fixture.time.at(14_999)
    expect(attempts()).toBe(2)
    await fixture.time.at(15_000)
    expect(attempts()).toBe(3)
    await fixture.time.at(34_999)
    expect(attempts()).toBe(3)
    await fixture.time.at(35_000)
    expect(attempts()).toBe(4)
    // The retry deadline moved three times; the state and message did not.
    expect(fixture.events).toHaveLength(1)
    fixture.fail()
    await fixture.time.at(75_000)
    expect(fixture.events.map((e) => e.state)).toEqual(["needs-attention", "connected"])
    await writeProject(file, key, { ...config, paused: true })
    fixture.worker.reload()
    await fixture.time.at(75_000)
    expect(fixture.events.map((e) => e.state)).toEqual(["needs-attention", "connected", "paused"])
    await writeProject(file, key, config)
    fixture.worker.reload()
    await fixture.time.at(75_000)
    expect(fixture.events.map((e) => e.state)).toEqual(["needs-attention", "connected", "paused", "connected"])
  } finally { await fixture.worker.stop() }
}))

/**
 * A joined binding with no local edits. The worker's only outcome for these
 * fixtures is whether a read race turns into a reported attention state.
 */
async function raceWorker(file: string, label: string) {
  const time = clock(), github = fixtureTransport(time.now)
  const store = memoryStore()
  const identity = identityStore(key, join(dirname(file), label))
  await setConfig(store, key, config, { expectedVersion: 0, join: {
    head: "1".padStart(40, "0"), board: projectBoard(emptyBoard()).board, accepted: {},
  } }, identity)
  const events: SyncStatus[] = [], changed: number[] = []
  const worker = time.start({ ...time, transport: github.transport, store: workerStore(store, key, identity),
    readConfig: async () => config, emit: (status) => events.push(status),
    changed: (version) => changed.push(version), log: () => {},
  })
  return { time, github, store, worker, events, changed }
}

test("one head/digest race during a publish read is retried quietly and reports nothing", async () => withFile(async (file) => {
  const f = await raceWorker(file, "race-one")
  try {
    await f.time.at(0)
    expect(f.events.map((e) => e.state)).toEqual(["connected"])
    const reported = f.events.length
    // A peer publishes while our check runs; the first read of the new head
    // answers with a head that disagrees with the commit we asked for.
    f.github.peer("Peer during race")
    f.github.wobble(1, "head")
    await f.time.at(30_000)
    await f.time.at(30_250)
    const status = f.worker.status()
    expect(status).toMatchObject({ state: "connected", pending: 0, conflicts: 0 })
    expect(status.lastCheckAt).toBe(30_250)
    expect(f.events).toHaveLength(reported)
    expect(f.events.some((e) => e.state === "needs-attention" || e.state === "error" || e.state === "syncing")).toBe(false)
    // Startup reads the index and the board; the raced attempt reads the index
    // only (it is refused before the board is fetched); the retry reads both.
    expect(f.github.calls.read).toHaveLength(5)
    expect(f.github.calls.commit).toEqual([])
    expect(f.changed.length).toBeGreaterThan(0)
    const saved = (await read(f.store, key))!
    expect(saved.board.cards.map((card) => card.title)).toEqual(["Peer during race"])
    expect(saved.sync!.pending).toEqual([])
  } finally { await f.worker.stop() }
}))

test("two consecutive raced reads still recover inside the bounded retry budget without an event", async () => withFile(async (file) => {
  const f = await raceWorker(file, "race-two")
  try {
    await f.time.at(0)
    const reported = f.events.length
    f.github.peer("Peer during two races")
    f.github.wobble(2, "document")
    await f.time.at(30_000)
    await f.time.at(30_250)
    await f.time.at(30_750)
    expect(f.worker.status()).toMatchObject({ state: "connected", pending: 0, conflicts: 0, lastCheckAt: 30_750 })
    expect(f.events).toHaveLength(reported)
    expect(f.events.map((e) => e.state)).toEqual(["connected"])
    // Startup plus three document attempts: the index is read once per head and
    // the board file on each attempt.
    expect(f.github.calls.read).toHaveLength(6)
    expect(f.github.calls.commit).toEqual([])
    expect((await read(f.store, key))!.board.cards.map((card) => card.title)).toEqual(["Peer during two races"])
  } finally { await f.worker.stop() }
}))

test("a document that stays invalid after the bounded retries reports one attention event with the safe message", async () => withFile(async (file) => {
  const f = await raceWorker(file, "race-persistent")
  f.github.wobble(Infinity, "document")
  try {
    await f.time.at(0)
    await f.time.at(250)
    await f.time.at(750)
    expect(f.events.map((e) => e.state)).toEqual(["needs-attention"])
    expect(f.events[0]!.message).toBe(new GitHubError("unsafe").message)
    expect(f.events[0]!.message).toBe("The GitHub binding, history, response, or board is unsafe.")
    // Initial attempt plus exactly two retries, then the existing safe report.
    // The index is read once for this head; each attempt reads the board file.
    expect(f.github.calls.read).toHaveLength(4)
    expect(f.github.calls.head).toHaveLength(3)
    expect(f.github.calls.commit).toEqual([])
    expect((await read(f.store, key))!.sync!.pending).toEqual([])
  } finally { await f.worker.stop() }
}))

test("a wrong repository, a public repository and a newer schema report on the first failure with no retry loop", async () => withFile(async (file) => {
  const variants = ["repo-id", "public", "schema"] as const
  for (const variant of variants) {
    const f = await raceWorker(file, variant)
    try {
      if (variant === "repo-id") f.github.repository({ id: "999", private: true, defaultBranch: "main" })
      if (variant === "public") f.github.repository({ id: "123", private: false, defaultBranch: "main" })
      if (variant === "schema") f.github.advance(JSON.stringify({ ...JSON.parse(f.github.document()), schema: 3 }))
      await f.time.at(0)
      const status = f.worker.status()
      expect(f.events.map((e) => e.state)).toEqual(["needs-attention"])
      expect(status.state).toBe("needs-attention")
      if (variant === "repo-id") {
        expect(status.message).toBe(new GitHubError("unsafe").message)
        expect(f.github.calls.read).toEqual([])
        expect(f.github.calls.head).toEqual([])
      }
      if (variant === "public") {
        expect(status.message).toBe("The GitHub repository must be private.")
        expect(f.github.calls.read).toEqual([])
        expect(f.github.calls.head).toEqual([])
      }
      if (variant === "schema") {
        expect(status.message).toBe("Unsupported shared-board format. Update the Kanban plugin on every computer. Nothing was published.")
        // The index and the incompatible board file: the format is not retried as a read race.
        expect(f.github.calls.read).toHaveLength(2)
      }
      // The first retry deadline is the normal 5-second backoff, not a fast loop.
      const reads = f.github.calls.read.length, heads = f.github.calls.head.length, repos = f.github.calls.repo.length
      await f.time.at(500)
      expect([f.github.calls.read.length, f.github.calls.head.length, f.github.calls.repo.length]).toEqual([reads, heads, repos])
      expect(f.events).toHaveLength(1)
      expect(f.github.calls.commit).toEqual([])
    } finally { await f.worker.stop() }
  }
}))
