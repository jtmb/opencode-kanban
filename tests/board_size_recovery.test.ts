import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { addComment, createCard, updateCard, type Env } from "../src/board"
import { emptyBoard } from "../src/model"
import { read, setConfig, write, type ServerStore } from "../src/server-store"
import { diffBoards } from "../src/sync/changes"
import type { SyncConfig } from "../src/sync/config"
import { GitHubError, type CommitRequest } from "../src/sync/github"
import { identityStore } from "../src/sync/identity"
import { addProject, emptyIndex, encodeIndex, INDEX_PATH } from "../src/sync/layout"
import { BOARD_FILE_MAX, encodeBoardFile, validateBoardFile, type BoardFile } from "../src/sync/library"
import { order, projectBoard, type SharedBoard } from "../src/sync/projection"
import type { SyncStatus } from "../src/sync/status"
import { startWorker, workerStore, type WorkerDependencies } from "../src/sync/worker"

const key = "size-recovery-project"
const projectName = "Size Recovery"
const config: SyncConfig = {
  version: 1, boardId: "size-recovery-board", repo: { id: "123", nameWithOwner: "fixture/board" },
  branch: "main", path: "board.json", mode: "join", intervalMs: 30_000, paused: false, replica: { name: "Local" },
}
const sizeMessage = "This board is larger than the sync size limit. Nothing was published; queued edits are still saved locally."

function clock() {
  let now = 0
  const sleeping = new Map<() => void, number>()
  return {
    now: () => now,
    stamp: () => new Date(now).toISOString(),
    sleep: (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
      const wake = () => {
        sleeping.delete(wake)
        signal.removeEventListener("abort", wake)
        resolve()
      }
      if (signal.aborted) wake()
      else {
        sleeping.set(wake, now + ms)
        signal.addEventListener("abort", wake, { once: true })
      }
    }),
    async at(next: number, worker: ReturnType<typeof startWorker>) {
      now = next
      for (const [wake, due] of sleeping) if (due <= now) wake()
      await worker.idle()
    },
  }
}

function repository(indexText: string, path: string, beforeCommit: () => Promise<void>) {
  const revisions = new Map<string, { parent: string | undefined; text: string }>()
  let tip: string | undefined
  const advance = (text: string) => {
    const head = (revisions.size + 1).toString(16).padStart(40, "0")
    revisions.set(head, { parent: tip, text })
    return tip = head
  }
  const attempts: CommitRequest[] = []
  const reads: string[] = []
  const polls: string[] = []
  const transport: WorkerDependencies["transport"] = {
    async repo() { return { id: config.repo.id, private: true, defaultBranch: config.branch } },
    async head() { polls.push(tip!); return tip ?? null },
    async read(_ref, _branch, file, at) {
      if (!at) throw new GitHubError("missing")
      const revision = revisions.get(at)
      if (!revision || (file !== INDEX_PATH && file !== path)) throw new GitHubError("missing")
      if (file === path) reads.push(at)
      return { text: file === INDEX_PATH ? indexText : revision.text, commit: at, blob: "fixture" }
    },
    async assertDescendant(_ref, previous, current) {
      let ancestor = revisions.get(current)?.parent
      while (ancestor && ancestor !== previous) ancestor = revisions.get(ancestor)?.parent
      if (!ancestor) throw new GitHubError("unsafe")
    },
    async commit(_ref, request) {
      attempts.push(request)
      if (request.expectedHead !== tip) throw new GitHubError("conflict")
      if (request.files?.length !== 1 || request.files[0]?.path !== path) throw new GitHubError("unsafe")
      await beforeCommit()
      if (request.expectedHead !== tip) throw new GitHubError("conflict")
      return { head: advance(request.files[0].text) }
    },
  }
  return { advance, transport, attempts, reads, polls, tip: () => tip!, text: (head: string) => revisions.get(head)!.text }
}

function boardContents(board: SharedBoard) {
  const byId = (left: { id: string }, right: { id: string }) => order(left.id, right.id)
  return {
    ...board,
    cards: board.cards.toSorted(byId),
    comments: board.comments.toSorted(byId),
    activity: board.activity.toSorted(byId),
  }
}

test("an oversized remote preserves pending edits through restart and merges the repaired head exactly once", async () => {
  const scratch = fileURLToPath(new URL("../../../artifacts/temp/", import.meta.url))
  await mkdir(scratch, { recursive: true })
  const dir = await mkdtemp(join(scratch, "board-size-recovery-"))
  const row = join(dir, "board.json")
  const time = clock()
  const workers: ReturnType<typeof startWorker>[] = []
  const notifications: SyncStatus[][] = []
  const changed: number[] = []
  const logs: string[] = []
  const storeWrites: number[] = []
  const openStore = (): ServerStore => ({
    async get(id) {
      expect(id).toBe(`board.${key}`)
      try { return JSON.parse(await readFile(row, "utf8")) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      }
    },
    async set(id, value) {
      expect(id).toBe(`board.${key}`)
      await writeFile(row, JSON.stringify(value))
      storeWrites.push(value.version)
    },
  })
  const env = (actor: string): Env => {
    let id = 0
    return { actor, now: time.stamp, id: () => `${actor.toLowerCase()}-${++id}` }
  }
  const load = async (store: ServerStore) => (await read(store, key))!
  const start = (store: ServerStore, transport: WorkerDependencies["transport"]) => {
    const events: SyncStatus[] = []
    notifications.push(events)
    const worker = startWorker({
      now: time.now, sleep: time.sleep, readConfig: async () => config,
      store: workerStore(store, key, identityStore(key, dir)), transport,
      // Keep the real-time spinner outside this test's simulated schedule.
      emitDelay: 60_000,
      emit: (status) => events.push(status), changed: (version) => changed.push(version), log: (line) => logs.push(line),
    })
    workers.push(worker)
    return worker
  }
  try {
    const registered = addProject(emptyIndex(time.stamp()), { id: config.boardId, name: projectName }, time.stamp())
    if ("error" in registered) throw new Error(registered.error)
    const { entry, index } = registered
    const seedEnv = env("Seed"), peerEnv = env("Peer"), localEnv = env("Local")
    const seed = createCard(emptyBoard(), { title: "Existing card" }, seedEnv)
    const original = addComment(seed.board, seed.card.id, "Existing discussion", seedEnv)
    const seedBoard = projectBoard(original.board).board
    const receipts = (replica: string, count: number) => ({
      ids: Array.from({ length: count }, (_, i) => `${replica}:${i + 1}:fixture-${i + 1}`),
    })
    const seedFile: BoardFile = {
      schema: 2, projectId: entry.id, projectName, boardId: entry.id, version: 1, updatedAt: time.stamp(),
      board: seedBoard,
      accepted: { "seed-replica": receipts("seed-replica", diffBoards(projectBoard(emptyBoard()).board, seedBoard).length) },
      conflicts: [],
    }
    let store = openStore()
    let stateAtPublish: Awaited<ReturnType<typeof load>> | undefined
    const remote = repository(encodeIndex(index), entry.file, async () => { stateAtPublish = await load(store) })
    const seedHead = remote.advance(encodeBoardFile(seedFile))
    const bound = await setConfig(store, key, config, { expectedVersion: 0, join: { ...seedFile, head: seedHead } }, identityStore(key, dir))
    const first = start(store, remote.transport)
    await first.idle()
    expect(first.status().state).toBe("connected")

    const initial = await load(store)
    const local = createCard(initial.board, { title: "Queued before rejection" }, localEnv)
    const saved = await write(store, key, local.board, initial.version, time.stamp())
    expect(saved.sync!.pending.map((op) => op.kind)).toEqual(["card.create", "activity.append"])
    first.localWrite()

    const peer = createCard(original.board, { title: "Peer card" }, peerEnv)
    const reply = addComment(peer.board, seed.card.id, "Peer reply", peerEnv, original.comment.id)
    const peerBoard = projectBoard(reply.board).board
    const peerFile = { ...seedFile, version: 3, board: peerBoard, accepted: {
      ...seedFile.accepted, "peer-replica": receipts("peer-replica", diffBoards(seedBoard, peerBoard).length),
    } }
    // Build valid JSON whose extra description crosses the cap by exactly one byte.
    const headFile = { ...structuredClone(peerFile), version: 2 }
    const padding = BOARD_FILE_MAX + 1 - Buffer.byteLength(JSON.stringify(headFile))
    headFile.board.cards.find((card) => card.id === peer.card.id)!.description += "x".repeat(padding)
    const oversized = JSON.stringify(headFile)
    const oversizeHead = remote.advance(oversized)
    expect(Buffer.byteLength(oversized)).toBe(BOARD_FILE_MAX + 1)
    expect(validateBoardFile(oversized, { projectId: entry.id })).toEqual({ error: "oversize" })

    const beforeRejection = await readFile(row, "utf8")
    const writesBeforeRejection = storeWrites.length
    await time.at(2_000, first)
    const refused = first.status()
    expect(refused).toMatchObject({ message: sizeMessage, pending: 2, conflicts: 0, nextRetryAt: 7_000 })
    expect(remote.reads.filter((head) => head === oversizeHead)).toHaveLength(1)
    expect(remote.attempts).toHaveLength(0)
    expect(remote.tip()).toBe(oversizeHead)
    expect(remote.text(oversizeHead) === oversized).toBe(true)
    expect(storeWrites).toHaveLength(writesBeforeRejection)
    expect(await readFile(row, "utf8")).toBe(beforeRejection)

    const during = await load(store)
    const localBoard = updateCard(during.board, local.card.id, { description: "Also queued while oversized" }, localEnv)
    const queued = await write(store, key, localBoard, during.version, time.stamp())
    const pending = queued.sync!.pending
    expect(pending.slice(0, 2)).toEqual(saved.sync!.pending)
    expect(pending.map((op) => op.seq)).toEqual([1, 2, 3, 4])
    expect(pending.slice(2).map((op) => op.kind)).toEqual(["card.update", "activity.append"])
    const pendingIds = pending.map((op) => op.id)
    expect(new Set(pendingIds).size).toBe(pending.length)
    first.localWrite()
    await time.at(6_999, first)
    expect(remote.reads.filter((head) => head === oversizeHead)).toHaveLength(1)
    await first.stop()

    const queuedBytes = await readFile(row, "utf8")
    const writesBeforeRestart = storeWrites.length
    store = openStore()
    const reopened = await load(store)
    expect(reopened.sync).toMatchObject({ pending, receipt: { head: seedHead, opIds: [] }, config: bound, nextSeq: 5 })
    expect(reopened.doc).toBe(queued.doc)
    expect(reopened.version).toBe(queued.version)
    const restarted = start(store, remote.transport)
    await restarted.idle()
    const refusedAfterRestart = restarted.status()
    expect(refusedAfterRestart).toMatchObject({ message: sizeMessage, pending: 4, conflicts: 0, nextRetryAt: 11_999 })
    expect(logs).toEqual([sizeMessage, sizeMessage])
    expect(remote.reads.filter((head) => head === oversizeHead)).toHaveLength(2)
    expect(remote.attempts).toHaveLength(0)
    expect(remote.tip()).toBe(oversizeHead)
    expect(storeWrites).toHaveLength(writesBeforeRestart)
    expect(await readFile(row, "utf8")).toBe(queuedBytes)
    const commitsWhileOversized = remote.attempts.length

    const repairedText = encodeBoardFile(peerFile)
    const repairedHead = remote.advance(repairedText)
    await time.at(11_998, restarted)
    expect(remote.reads).not.toContain(repairedHead)
    expect(await readFile(row, "utf8")).toBe(queuedBytes)
    await time.at(11_999, restarted)
    const recovered = restarted.status()
    expect(recovered).toEqual({ state: "connected", pending: 0, conflicts: 0, lastCheckAt: 11_999, nextRetryAt: null })
    const merged = projectBoard(localBoard).board
    const expected = boardContents({
      ...peerBoard, cards: [...peerBoard.cards, merged.cards.find((card) => card.id === local.card.id)!],
      activity: [...peerBoard.activity, ...merged.activity.filter((row) => row.cardId === local.card.id)],
    })
    expect(stateAtPublish?.sync).toMatchObject({ pending, receipt: { head: repairedHead, opIds: [] } })
    expect(boardContents(projectBoard(stateAtPublish!.board).board)).toEqual(expected)
    expect(remote.attempts.map((request) => [request.expectedHead, request.files?.map((file) => file.path)]))
      .toEqual([[repairedHead, [entry.file]]])
    const publishedHead = remote.tip()
    const accepted = { ...peerFile.accepted, [bound.replica.id]: { ids: pendingIds } }
    const published = validateBoardFile(remote.text(publishedHead), { projectId: entry.id })
    if ("error" in published) throw new Error(`Invalid publication: ${published.error}`)
    expect(published.value).toMatchObject({ version: 4, accepted, conflicts: [] })
    expect(published.value.accepted).toEqual(accepted)
    expect(boardContents(published.value.board)).toEqual(expected)
    expect(remote.text(oversizeHead) === oversized).toBe(true)
    expect(remote.text(repairedHead)).toBe(repairedText)
    const final = await load(store)
    expect(final.sync).toMatchObject({ pending: [], receipt: { head: publishedHead, opIds: pendingIds },
      accepted, config: bound, nextSeq: 5, conflicts: [], quarantined: [], recovery: [] })
    expect(boardContents(projectBoard(final.board).board)).toEqual(expected)
    expect(final.version).toBe(queued.version + 1)

    const settledBytes = await readFile(row, "utf8")
    const writesAfterRecovery = storeWrites.length
    await time.at(11_999 + config.intervalMs, restarted)
    expect(remote.polls.at(-1)).toBe(publishedHead)
    await restarted.stop()
    const afterRecovery = start(openStore(), remote.transport)
    await afterRecovery.idle()
    expect(remote.reads.at(-1)).toBe(publishedHead)
    expect(afterRecovery.status()).toMatchObject({ state: "connected", pending: 0, conflicts: 0 })
    expect(await readFile(row, "utf8")).toBe(settledBytes)
    expect(storeWrites).toHaveLength(writesAfterRecovery)
    expect(remote.attempts).toHaveLength(1)
    expect(changed).toEqual([queued.version + 1])
    const attentionNotificationsByWorker = notifications.map((events) => events.filter((event) => event.state === "needs-attention").length)
    console.log("size-recovery", JSON.stringify({
      bytes: Buffer.byteLength(oversized), cap: BOARD_FILE_MAX,
      refused, refusedAfterRestart, oversizeReads: remote.reads.filter((head) => head === oversizeHead).length,
      commitsWhileOversized, recovered, seedHead, oversizeHead,
      repairedHead, publishedHead, publicationAttempts: remote.attempts.length, changed, acceptedLocalOps: pendingIds.length,
      cards: expected.cards.length, comments: expected.comments.length, activity: expected.activity.length,
      savesAfterRecovery: storeWrites.length - writesAfterRecovery,
      attentionNotificationsByWorker, notifications,
    }))
    // Keep the documented status assertion after the recovery checks so a label defect cannot mask data loss.
    expect([refused.state, refusedAfterRestart.state]).toEqual(["needs-attention", "needs-attention"])
    // These are worker status events. The connected events must not carry the size warning.
    expect(notifications).toEqual([
      [
        { state: "connected", lastCheckAt: 0, nextRetryAt: null, pending: 0, conflicts: 0 },
        { state: "needs-attention", lastCheckAt: 0, nextRetryAt: 7_000, pending: 2, conflicts: 0, message: sizeMessage },
      ],
      [
        { state: "needs-attention", lastCheckAt: null, nextRetryAt: 11_999, pending: 4, conflicts: 0, message: sizeMessage },
        { state: "connected", lastCheckAt: 11_999, nextRetryAt: null, pending: 0, conflicts: 0 },
      ],
      [{ state: "connected", lastCheckAt: 41_999, nextRetryAt: null, pending: 0, conflicts: 0 }],
    ])
  } finally {
    await Promise.all(workers.map((worker) => worker.stop()))
    await rm(dir, { recursive: true, force: true })
  }
})
