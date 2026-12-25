/**
 * Two-replica integration fixture for the `.kanban/` remote namespace.
 *
 * Everything here is source-only and in memory: two independent host stores,
 * one fake exact-head transport modelling a private repository with a `main`
 * code branch and a dedicated `kanban/data` data branch, the real
 * `repoLocalTransport` boundary, the real multi-project layout and the real
 * receipt merge, driven by two actually scheduled sync workers on manual
 * clocks. The explicit repo-local branch policy comes from the real
 * `repoLocalBranchPolicy`, never from a branch name.
 *
 * No real GitHub request, credential, settings file or board is touched, and
 * the repository under test is never written to.
 */
import { describe, expect, test } from "bun:test"
import { createCard, defaultEnv, deleteCard, updateCard } from "../src/board"
import { emptyBoard, type Board } from "../src/model"
import {
  read as readStore, setConfig, write as writeStore, type ServerStore, type StoredBoard,
} from "../src/server-store"
import type { SyncConfig } from "../src/sync/config"
import { encodeRemote, GitHubError, validateRemote, type GitHubTransport } from "../src/sync/github"
import { layoutTransport } from "../src/sync/layout-remote"
import { repoLocalBranchPolicy } from "../src/sync/library"
import { projectBoard } from "../src/sync/projection"
import { KANBAN_DATA_BRANCH, repoLocalScope, repoLocalTransport } from "../src/sync/repo-local-remote"
import type { SyncStatus } from "../src/sync/status"
import { startWorker, workerStore, type WorkerDependencies } from "../src/sync/worker"

const APPROVED = { id: "12345", nameWithOwner: "acme/boards" }
const FOREIGN = { id: "99999", nameWithOwner: "acme/other" }
const BOARD_ID = "board-two-1"
const PROJECT = "project-two"
const DATA = KANBAN_DATA_BRANCH
const CODE = "main"
const BOARD_FILE = "boards/two-replica-board.json"
const INDEX_FILE = "boards/index.json"

/** The same save/load shape the host KV provides, kept entirely in memory. */
function memoryStore(): ServerStore {
  const entries = new Map<string, StoredBoard>()
  return {
    get: async (key) => structuredClone(entries.get(key)),
    set: async (key, value) => { entries.set(key, structuredClone(value)) },
  }
}

/** A fixed installation identity so two stores can be two distinct replicas. */
const installation = (replicaId: string) => async ({ name }: { name: string }) => ({
  version: 1 as const, replicaId, name, createdAt: "2026-01-01T00:00:00.000Z",
})

const settings = (name: string): SyncConfig => ({
  version: 1, boardId: BOARD_ID, repo: APPROVED, branch: DATA, path: "board.json", repoLocal: true,
  intervalMs: 30_000, paused: false, mode: "join", replica: { name },
})

type RecordedCommit = { branch: string; expectedHead: string; head: string; paths: string[] }

/**
 * One private repository with two branches and exact-head compare-and-set.
 * Every commit records the branch, the expected head, the produced head and
 * the paths it changed, so the test can inspect what crossed the boundary.
 */
function fakeRemote() {
  let counter = 0
  const nextOid = () => (++counter).toString(16).padStart(40, "0")
  type Snapshot = { oid: string; files: Map<string, string> }
  const branches = new Map<string, Snapshot[]>()
  const create = (name: string, files: Record<string, string> = {}) => {
    branches.set(name, [{ oid: nextOid(), files: new Map(Object.entries(files)) }])
  }
  create(CODE, { "README.md": "# Boards\n", "src/app.ts": "export const app = 1\n" })
  create(DATA)
  const commits: RecordedCommit[] = []
  const reads: { branch: string; path: string; at: string | undefined }[] = []
  const repoCalls: string[] = []
  const history = (branch: string) => {
    const found = branches.get(branch)
    if (!found) throw new GitHubError("missing")
    return found
  }
  const head = (branch: string) => history(branch).at(-1)!.oid
  const at = (branch: string, oid?: string) => {
    const list = history(branch)
    return oid === undefined ? list.at(-1)! : list.find((snapshot) => snapshot.oid === oid)
  }
  const transport: GitHubTransport = {
    async repo(ref) {
      repoCalls.push(ref.id)
      if (ref.id !== APPROVED.id || ref.nameWithOwner !== APPROVED.nameWithOwner) throw new GitHubError("missing")
      return { id: ref.id, private: true, defaultBranch: CODE }
    },
    async head(_ref, branch) { return head(branch) },
    async read(_ref, branch, path, commit) {
      reads.push({ branch, path, at: commit })
      const snapshot = at(branch, commit)
      if (!snapshot) throw new GitHubError("missing")
      const text = snapshot.files.get(path)
      if (text === undefined) throw new GitHubError("missing")
      return { text, commit: snapshot.oid, blob: `blob:${path}` }
    },
    async commit(_ref, request) {
      const list = history(request.branch)
      const current = list.at(-1)!
      // Exact head: a stale writer is a conflict, never a silent overwrite.
      if (request.expectedHead !== current.oid) throw new GitHubError("conflict")
      const files = request.files ?? [{ path: request.path, text: request.text }]
      if (!files.length || new Set(files.map((file) => file.path)).size !== files.length) {
        throw new GitHubError("unsafe")
      }
      const next = new Map(current.files)
      for (const file of files) next.set(file.path, file.text)
      const snapshot = { oid: nextOid(), files: next }
      list.push(snapshot)
      commits.push({
        branch: request.branch, expectedHead: request.expectedHead, head: snapshot.oid,
        paths: files.map((file) => file.path),
      })
      return { head: snapshot.oid }
    },
    async check() {
      return { connected: true, private: true, account: "fixture", writeAccess: "verified" }
    },
    async assertDescendant(_ref, previous, current) {
      if (previous === current) return
      for (const list of branches.values()) {
        const index = list.findIndex((snapshot) => snapshot.oid === current)
        if (index < 0) continue
        if (!list.slice(0, index).some((snapshot) => snapshot.oid === previous)) throw new GitHubError("unsafe")
        return
      }
      throw new GitHubError("unsafe")
    },
  }
  return {
    transport, commits, reads, repoCalls, head,
    files: (branch: string) => new Map(at(branch)!.files),
  }
}

/** Manual clock and sleeper queue: a scheduled worker never waits on a real timer. */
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
      const wake = () => { signal.removeEventListener("abort", wake); sleepers.delete(wake); resolve() }
      sleepers.set(wake, time + ms)
      if (signal.aborted) wake()
      else signal.addEventListener("abort", wake, { once: true })
    }),
    advance,
    /** Move time forward, then wait until every tracked worker is idle again. */
    async at(next: number) {
      advance(next)
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          Promise.all([...workers].map((worker) => worker.idle())),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`The worker did not idle at ${next} ms.`)), 4_000)
          }),
        ])
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    },
    start(deps: WorkerDependencies) { return track(startWorker(deps)) },
  }
}

async function errorCode(run: () => Promise<unknown>) {
  try {
    await run()
  } catch (error) {
    if (error instanceof GitHubError) return error.code
    throw error
  }
  return undefined
}

const titles = (board: Board) => board.cards.map((card) => card.title).sort()

describe("two replicas over the .kanban remote", () => {
  test("two scheduled workers exchange a parent, its subtask, an edit and a deletion", async () => {
    const remote = fakeRemote()
    const wrapped = repoLocalTransport({
      transport: remote.transport, repo: APPROVED, branch: DATA, defaultBranch: CODE,
    })
    expect(repoLocalScope(wrapped)).toMatchObject({ repo: APPROVED, branch: DATA, defaultBranch: CODE })
    const policy = await repoLocalBranchPolicy({ transport: wrapped, repo: APPROVED, branch: DATA })
    const layout = layoutTransport({
      transport: wrapped, repo: APPROVED, branch: DATA, projectId: BOARD_ID,
      name: "Two replica board", legacyPath: "board.json", branchPolicy: policy,
    })
    const codeBefore = { head: remote.head(CODE), files: Object.fromEntries(remote.files(CODE)) }
    const dataStart = remote.head(DATA)
    const seedHead = (await layout.commit(APPROVED, {
      branch: DATA, expectedHead: dataStart, path: "board.json",
      text: encodeRemote(BOARD_ID, projectBoard(emptyBoard()).board, {}, []), message: "Seed board",
    })).head
    const seeded = remote.commits.length

    const storeA = memoryStore()
    const storeB = memoryStore()
    const join = { head: seedHead, board: projectBoard(emptyBoard()).board, accepted: {} }
    await setConfig(storeA, PROJECT, settings("Replica A"), { expectedVersion: 0, join }, installation("replica-a"))
    await setConfig(storeB, PROJECT, settings("Replica B"), { expectedVersion: 0, join }, installation("replica-b"))

    // One manual clock per replica keeps the schedule deterministic while both
    // workers are real, already-started automatic workers.
    const launch = (store: ServerStore, replicaId: string) => {
      const time = clock()
      const events: SyncStatus[] = []
      const worker = time.start({
        ...time, transport: wrapped, store: workerStore(store, PROJECT, installation(replicaId)),
        readConfig: async () => settings("Owner"), emit: (status) => events.push(status),
        changed: () => {}, log: () => {},
      })
      return { time, worker, events }
    }
    const a = launch(storeA, "replica-a")
    const b = launch(storeB, "replica-b")
    try {
      await a.time.at(0)
      await b.time.at(0)
      expect(a.worker.status().state).toBe("connected")
      expect(b.worker.status().state).toBe("connected")
      expect(remote.commits).toHaveLength(seeded)

      // Replica A creates a parent and its subtask with ordinary storage writes.
      const first = (await readStore(storeA, PROJECT))!
      const parent = createCard(first.board, { title: "Parent task" }, defaultEnv("Replica A"))
      await writeStore(storeA, PROJECT, parent.board, first.version)
      const second = (await readStore(storeA, PROJECT))!
      const subtask = createCard(second.board, { title: "Subtask", issueType: "subtask", parentId: parent.card.id },
        defaultEnv("Replica A"))
      await writeStore(storeA, PROJECT, subtask.board, second.version)

      // Only the scheduled check runs: no Sync now and no manual transport call.
      await a.time.at(30_000)
      expect(remote.commits).toHaveLength(seeded + 1)
      await b.time.at(30_000)
      const boardB1 = (await readStore(storeB, PROJECT))!.board
      expect(titles(boardB1)).toEqual(["Parent task", "Subtask"])
      expect(boardB1.cards.find((card) => card.id === subtask.card.id)?.parentId).toBe(parent.card.id)

      // A later edit from A crosses on the next scheduled rounds.
      const beforeEdit = (await readStore(storeA, PROJECT))!
      await writeStore(storeA, PROJECT,
        updateCard(beforeEdit.board, subtask.card.id, { title: "Subtask edited" }, defaultEnv("Replica A")), beforeEdit.version)
      await a.time.at(60_000)
      expect(remote.commits).toHaveLength(seeded + 2)
      await b.time.at(60_000)
      expect((await readStore(storeB, PROJECT))!.board.cards.find((card) => card.id === subtask.card.id)?.title)
        .toBe("Subtask edited")

      // A deletion from the other replica crosses back B -> A.
      const beforeDelete = (await readStore(storeB, PROJECT))!
      await writeStore(storeB, PROJECT, deleteCard(beforeDelete.board, parent.card.id), beforeDelete.version)
      await b.time.at(90_000)
      expect(remote.commits).toHaveLength(seeded + 3)
      await a.time.at(90_000)

      const finalA = (await readStore(storeA, PROJECT))!.board
      const finalB = (await readStore(storeB, PROJECT))!.board
      for (const board of [finalA, finalB]) {
        expect(board.cards.some((card) => card.id === parent.card.id)).toBe(false)
        expect(board.cards.find((card) => card.id === subtask.card.id)?.parentId).toBeNull()
      }
      expect(projectBoard(finalA).fingerprint).toBe(projectBoard(finalB).fingerprint)
      const finalWire = await layout.read(APPROVED, DATA, "board.json", remote.head(DATA))
      const finalRemote = validateRemote(finalWire.text, { boardId: BOARD_ID })
      if ("error" in finalRemote) throw new Error(finalRemote.error)
      expect(projectBoard(finalA).fingerprint).toBe(projectBoard(finalRemote.value.board).fingerprint)

      // Every automatic commit stayed inside `.kanban/` on the data branch, in
      // an exact expected-head chain, and the code branch was never written.
      expect(remote.commits[0]!.expectedHead).toBe(dataStart)
      expect(remote.commits.map((commit) => commit.expectedHead))
        .toEqual([dataStart, ...remote.commits.slice(0, -1).map((commit) => commit.head)])
      expect(remote.commits.every((commit) => commit.branch === DATA)).toBe(true)
      expect(remote.commits.flatMap((commit) => commit.paths).every((path) => path.startsWith(".kanban/"))).toBe(true)
      expect(remote.commits.slice(seeded).flatMap((commit) => commit.paths))
        .toEqual([`.kanban/${BOARD_FILE}`, `.kanban/${BOARD_FILE}`, `.kanban/${BOARD_FILE}`])
      expect([...remote.files(DATA).keys()].every((path) => path.startsWith(".kanban/"))).toBe(true)
      expect(remote.head(CODE)).toBe(codeBefore.head)
      expect(Object.fromEntries(remote.files(CODE))).toEqual(codeBefore.files)
      expect([...a.events, ...b.events].some((event) => event.state === "needs-attention" || event.state === "error"))
        .toBe(false)
    } finally {
      await a.worker.stop()
      await b.worker.stop()
    }
  })

  test("the worker still refuses kanban/data for anything but the exact scoped transport", async () => {
    const remote = fakeRemote()
    const wrapped = repoLocalTransport({
      transport: remote.transport, repo: APPROVED, branch: DATA, defaultBranch: CODE,
    })
    // A plain transport and a structurally identical copy are both unscoped:
    // the policy is bound to the exact object, never to behaviour.
    const transports: [string, GitHubTransport][] = [["plain", remote.transport], ["imitation", { ...wrapped }]]
    for (const [label, transport] of transports) {
      const store = memoryStore()
      await setConfig(store, PROJECT, settings(`Replica ${label}`), {
        expectedVersion: 0,
        join: { head: remote.head(DATA), board: projectBoard(emptyBoard()).board, accepted: {} },
      }, installation("replica-a"))
      const time = clock()
      const events: SyncStatus[] = []
      const worker = time.start({
        ...time, transport, store: workerStore(store, PROJECT, installation("replica-a")),
        readConfig: async () => settings("Owner"), emit: (status) => events.push(status),
        changed: () => {}, log: () => {},
      })
      try {
        await time.at(0)
        expect(worker.status()).toMatchObject({
          state: "needs-attention",
          message: new GitHubError("not_default_branch").message,
        })
        expect(events.map((event) => event.state)).toEqual(["needs-attention"])
      } finally {
        await worker.stop()
      }
    }
    expect(remote.reads).toEqual([])
    expect(remote.commits).toEqual([])
  })

  test("stale heads, foreign repositories and the code branch are refused at the .kanban boundary", async () => {
    const remote = fakeRemote()
    const wrapped = repoLocalTransport({
      transport: remote.transport, repo: APPROVED, branch: DATA, defaultBranch: CODE,
    })
    const policy = await repoLocalBranchPolicy({ transport: wrapped, repo: APPROVED, branch: DATA })
    const layout = layoutTransport({
      transport: wrapped, repo: APPROVED, branch: DATA, projectId: BOARD_ID,
      name: "Two replica board", legacyPath: "board.json", branchPolicy: policy,
    })
    const dataStart = remote.head(DATA)
    const seedHead = (await layout.commit(APPROVED, {
      branch: DATA, expectedHead: dataStart, path: "board.json",
      text: encodeRemote(BOARD_ID, projectBoard(emptyBoard()).board, {}, []), message: "Seed board",
    })).head
    const seed = await layout.read(APPROVED, DATA, "board.json", seedHead)
    const head = (await layout.commit(APPROVED, {
      branch: DATA, expectedHead: seedHead, path: "board.json", text: seed.text, message: "Advance board",
    })).head
    const commitsBefore = remote.commits.length

    // Stale expected head: the exact-head transport answers conflict and
    // records nothing.
    expect(await errorCode(() => layout.commit(APPROVED, {
      branch: DATA, expectedHead: seedHead, path: "board.json", text: seed.text, message: "Stale write",
    }))).toBe("conflict")
    expect(remote.commits).toHaveLength(commitsBefore)
    expect(remote.head(DATA)).toBe(head)

    // A foreign repository is refused before any transport access.
    const readsBefore = remote.reads.length
    expect(await errorCode(() => wrapped.read(FOREIGN, DATA, INDEX_FILE, head))).toBe("unsafe")
    expect(await errorCode(() => wrapped.commit(FOREIGN, {
      branch: DATA, expectedHead: head, message: "Foreign", path: INDEX_FILE, text: "{}",
    }))).toBe("unsafe")
    expect(remote.reads).toHaveLength(readsBefore)
    expect(remote.commits).toHaveLength(commitsBefore)

    // The code/default branch is refused before forwarding.
    expect(await errorCode(() => wrapped.commit(APPROVED, {
      branch: CODE, expectedHead: remote.head(CODE), message: "Code write", path: INDEX_FILE, text: "{}",
    }))).toBe("unsafe")
    expect(remote.commits).toHaveLength(commitsBefore)

    // Descendant proof follows the exact data history in one direction only.
    await wrapped.assertDescendant(APPROVED, seedHead, head)
    expect(await errorCode(() => wrapped.assertDescendant(APPROVED, head, seedHead))).toBe("unsafe")
  })
})
