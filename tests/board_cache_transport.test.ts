import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { addComment, createCard } from "../src/board"
import { emptyBoard, type Board } from "../src/model"
import { read, setConfig, write, type ServerStore, type StoredBoard } from "../src/server-store"
import type { SyncConfig } from "../src/sync/config"
import { createGitHubTransport, GitHubError, type CommandRunner } from "../src/sync/github"
import type { IdentityStore } from "../src/sync/identity"
import { addProject, emptyIndex, encodeIndex, type BoardIndex } from "../src/sync/layout"
import { encodeBoardFile } from "../src/sync/library"
import { projectBoard } from "../src/sync/projection"
import type { Accepted } from "../src/sync/receipts"
import type { SyncStatus } from "../src/sync/status"
import { startWorker, workerStore } from "../src/sync/worker"

const key = "cache-transport-project"
const name = "Transport Board"
const stamp = "2026-01-01T00:00:00.000Z"
const config: SyncConfig = {
  version: 1, boardId: "cache-transport-board", repo: { id: "123", nameWithOwner: "fixture/board" },
  branch: "main", path: "board.json", mode: "join", intervalMs: 30_000, paused: false,
  replica: { id: "local-replica", name: "Local" },
}
const replica = "local-replica"
const repo = "repos/fixture/board"
const indexPath = "boards/index.json"
const boardPath = "boards/transport-board.json"
const movedPath = "boards/transport-board-renamed.json"
const rawMedia = "application/vnd.github.raw+json"
const objectMedia = "application/vnd.github.object+json"
const blobMedia = "application/vnd.github+json"
const oid = (n: number) => n.toString(16).repeat(40)

function fingerprint(text: string) {
  const bytes = Buffer.from(text, "utf8")
  return { size: bytes.length, sha: createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") }
}

type Reply = Awaited<ReturnType<CommandRunner>>
function http(status: number, body: string, tag?: string): Reply {
  return {
    code: 0, stderr: "",
    stdout: `HTTP/2.0 ${status} ${status === 304 ? "Not Modified" : "OK"}\r\n${tag ? `ETag: ${tag}\r\n` : ""}\r\n${body}`,
  }
}
const json = (value: unknown) => http(200, JSON.stringify(value))
const gh304: Reply = { code: 1, stdout: "", stderr: "gh: HTTP 304\n" }

function request(endpoint: string, reply: Reply, options: { accept?: string; tag?: string } = {}) {
  return {
    argv: ["api", "--hostname", "github.com", "--include",
      ...(options.tag ? ["-H", `If-None-Match: ${options.tag}`] : []),
      ...(options.accept ? ["-H", `Accept: ${options.accept}`] : []),
      `${repo}${endpoint}`],
    reply,
  }
}
type Request = ReturnType<typeof request>
const metadata = () => request("", json({
  id: 123, full_name: "fixture/board", default_branch: "main", private: true, visibility: "private",
}))
const head = (reply: Reply, tag?: string) => [metadata(), request("/git/ref/heads/main", reply, { tag })]
const tip = (at: string, responseTag: string, sentTag?: string) => head(http(200, JSON.stringify({
  ref: "refs/heads/main", object: { type: "commit", sha: at },
}), responseTag), sentTag)
const ahead = (previous: string, at: string) => [metadata(),
  request(`/compare/${previous}...${at}?per_page=1`, json({ status: "ahead", merge_base_commit: { sha: previous } }))]

const contents = (path: string, at: string) => `/contents/${path}?ref=${at}`
const raw = (path: string, at: string, reply: Reply, tag?: string) =>
  [metadata(), request(contents(path, at), reply, { accept: rawMedia, tag })]
const fileObject = (path: string, at: string, text: string) =>
  request(contents(path, at), json({ type: "file", path, ...fingerprint(text) }), { accept: objectMedia })
const verified = (path: string, at: string, text: string, responseTag?: string, sentTag?: string) =>
  [...raw(path, at, http(200, text, responseTag), sentTag), fileObject(path, at, text)]
const gitBlob = (text: string, delivered = text) => request(`/git/blobs/${fingerprint(text).sha}`,
  json({ ...fingerprint(text), encoding: "base64", content: Buffer.from(delivered).toString("base64") }),
  { accept: blobMedia })

function writeBoard(board: Board, version: number, accepted: Accepted = {}) {
  return encodeBoardFile({
    schema: 2, projectId: config.boardId, boardId: config.boardId, projectName: name,
    version, updatedAt: stamp, board: projectBoard(board).board, accepted, conflicts: [],
  })
}

test("the worker only caches verified board representations at exact GitHub commits", async () => {
  const registered = addProject(emptyIndex(stamp), { id: config.boardId, name }, stamp)
  if ("error" in registered) throw new Error(registered.error)
  expect(registered.entry.file).toBe(boardPath)
  const index = encodeIndex(registered.index)
  const moved: BoardIndex = { ...registered.index, projects: [{ ...registered.entry, file: movedPath }] }
  const at = (ref: string, indexText = index) => verified(indexPath, ref, indexText)
  let nextId = 0
  const env = { actor: "Fixture", now: () => stamp, id: () => `fixture-${++nextId}` }
  const seed = createCard(emptyBoard(), { title: "Seed card" }, env).board
  const changedBoard = createCard(seed, { title: "Changed card" }, env).board
  const blobBoard = createCard(changedBoard, { title: "Verified blob card" }, env).board
  const taglessBoard = createCard(blobBoard, { title: "Tagless card" }, env).board
  const seedText = writeBoard(seed, 1)
  const changedText = writeBoard(changedBoard, 2)
  const blobText = writeBoard(blobBoard, 3)
  const taglessText = writeBoard(taglessBoard, 4)
  const titles = (board: Board) => board.cards.map((card) => card.title).sort()

  let saved: StoredBoard | undefined
  const writes: string[] = []
  const store: ServerStore = {
    async get() { return structuredClone(saved) },
    async set(id, value) {
      writes.push(id)
      saved = structuredClone(value)
    },
  }
  const identity: IdentityStore = async ({ name }) => ({ version: 1, replicaId: replica, name, createdAt: stamp })
  const snapshot = async () => {
    const state = await read(store, key)
    if (!state?.sync || state.error) throw new Error("Missing fixture board or sync state")
    return { board: state.board, version: state.version, sync: state.sync }
  }
  await setConfig(store, key, config, {
    expectedVersion: 0, join: { head: oid(1), board: projectBoard(seed).board, accepted: {} },
  }, identity)

  let now = 0
  const waiting = new Map<() => void, number>()
  const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
    const wake = () => {
      waiting.delete(wake)
      signal.removeEventListener("abort", wake)
      resolve()
    }
    waiting.set(wake, now + ms)
    signal.addEventListener("abort", wake, { once: true })
    if (signal.aborted) wake()
  })

  let replies: Request[] = []
  const attempts: { argv: string[]; input?: string; cap?: number; reply?: Reply }[] = []
  const events: SyncStatus[] = []
  const boardChanges: number[] = []
  const logs: string[] = []
  let totalCalls = 0
  const run: CommandRunner = async (argv, input, cap) => {
    // Record before doing anything that can fail. The worker catches transport errors.
    const attempt: typeof attempts[number] = { argv: [...argv], input, cap }
    const index = attempts.push(attempt) - 1
    const expected = replies[index]
    const reply = input === undefined && expected && JSON.stringify(argv) === JSON.stringify(expected.argv)
      ? expected.reply : { code: 1, stdout: "", stderr: "Unexpected fixture command" }
    attempt.reply = reply
    return reply
  }
  const worker = startWorker({
    now: () => now, sleep, readConfig: async () => config, emitDelay: 60_000,
    transport: createGitHubTransport(run, () => now), store: workerStore(store, key, identity),
    emit: (status) => events.push(status), changed: (version) => boardChanges.push(version),
    log: (line) => logs.push(line),
  })

  async function phase(label: string, expected: Request[], target?: number) {
    replies = expected
    attempts.length = 0
    if (target !== undefined) {
      now = target
      for (const [wake, due] of waiting) if (due <= now) wake()
    }
    await worker.idle()
    expect(attempts.map(({ argv, input }) => ({ argv, input })), label)
      .toEqual(expected.map(({ argv }) => ({ argv, input: undefined })))
    expect(attempts.map(({ reply }) => reply), label).toEqual(expected.map(({ reply }) => reply))
    for (const { argv, cap, reply } of attempts) {
      const endpoint = argv.at(-1)!
      expect(cap).toBeGreaterThanOrEqual(Buffer.byteLength(reply!.stdout))
      if (endpoint.includes("/git/blobs/")) expect(cap).toBeGreaterThan(11_184_812)
      else expect(cap).toBe(8 * 1024 * 1024 + 64 * 1024)
      if (endpoint === repo) continue
      const headers = argv.slice(4, -1).filter((value) => value !== "-H").join("; ")
      const status = reply!.stdout.match(/^HTTP\/[\d.]+ (\d+)/)?.[1] ?? "304 (stderr, exit 1)"
      const tag = reply!.stdout.match(/^ETag: (.+)\r?$/m)?.[1]
      console.log(`${label}: ${endpoint} [${headers}] -> ${status}${tag ? ` ETag: ${tag}` : ""}`)
    }
    totalCalls += attempts.length
  }

  async function connected(ref: string, board: Board) {
    expect(worker.status().state).toBe("connected")
    const current = await snapshot()
    expect(current.sync.receipt.head).toBe(ref)
    expect(titles(current.board)).toEqual(titles(board))
    return current
  }

  try {
    const untagged = await snapshot()
    await phase("startup", [metadata(), ...tip(oid(1), '"head-1"'), ...at(oid(1)),
      ...verified(boardPath, oid(1), seedText, '"board-1"')])
    const seeded = await connected(oid(1), seed)
    expect(seeded.version).toBe(untagged.version)
    const idleCounts = [writes.length, events.length, boardChanges.length]
    await phase("unchanged head", head(http(304, "ignored body"), '"head-1"'), 30_000)
    expect([writes.length, events.length, boardChanges.length]).toEqual(idleCounts)

    await phase("descendant, same mapping, document 304", [
      ...tip(oid(2), '"head-2"', '"head-1"'), ...ahead(oid(1), oid(2)), ...at(oid(2)),
      ...raw(boardPath, oid(2), gh304, '"board-1"'), fileObject(boardPath, oid(2), seedText),
    ], 60_000)
    expect((await connected(oid(2), seed)).version).toBe(seeded.version)
    expect([writes.length, events.length, boardChanges.length]).toEqual([idleCounts[0]! + 1, idleCounts[1], idleCounts[2]])

    await phase("changed board", [...tip(oid(3), '"head-3"', '"head-2"'), ...ahead(oid(2), oid(3)),
      ...at(oid(3)), ...verified(boardPath, oid(3), changedText, '"board-3"', '"board-1"')], 90_000)
    await connected(oid(3), changedBoard)
    expect(boardChanges).toHaveLength(1)

    await phase("stale raw, verified blob", [
      ...tip(oid(4), '"head-4"', '"head-3"'), ...ahead(oid(3), oid(4)), ...at(oid(4)),
      ...raw(boardPath, oid(4), http(200, changedText, '"stale-raw"'), '"board-3"'),
      fileObject(boardPath, oid(4), blobText), gitBlob(blobText),
    ], 120_000)
    await connected(oid(4), blobBoard)

    await phase("verified raw, no response tag", [...tip(oid(5), '"head-5"', '"head-4"'), ...ahead(oid(4), oid(5)),
      ...at(oid(5)), ...verified(boardPath, oid(5), taglessText)], 150_000)
    await connected(oid(5), taglessBoard)
    await phase("retag without sending a rejected or missing tag", [
      ...tip(oid(6), '"head-6"', '"head-5"'), ...ahead(oid(5), oid(6)),
      ...at(oid(6)), ...verified(boardPath, oid(6), taglessText, '"board-6"'),
    ], 180_000)
    const lastGood = await connected(oid(6), taglessBoard)

    const local = createCard(lastGood.board, { title: "Locally queued card" }, env).board
    await write(store, key, local, lastGood.version, stamp)
    const pending = (await snapshot()).sync.pending
    expect(pending.map(({ kind }) => kind)).toEqual(["card.create", "activity.append"])
    const beforeOversize = structuredClone(saved)
    const oversizeCounts = [writes.length, boardChanges.length]
    const bytes = 8 * 1024 * 1024 + 1
    const oversized = taglessText.padEnd(bytes, " ")
    expect(Buffer.byteLength(oversized)).toBe(8_388_609)
    await phase("oversize raw, no metadata or publication", [
      ...tip(oid(7), '"head-7"', '"head-6"'), ...ahead(oid(6), oid(7)), ...at(oid(7)),
      ...raw(boardPath, oid(7), http(200, oversized, '"oversize-7"'), '"board-6"'),
    ], 210_000)
    expect(worker.status()).toMatchObject({
      state: "needs-attention", pending: 2, message: new GitHubError("oversize").message, nextRetryAt: 215_000,
    })
    expect(saved).toEqual(beforeOversize)
    expect([writes.length, boardChanges.length]).toEqual(oversizeCounts)
    console.log(`Rejected ${bytes} bytes; unchanged saved state, receipt and two pending operations; no write.`)

    const recoveredBoard = createCard(local, { title: "Repair from peer" }, env).board
    const ids = pending.map(({ id }) => id)
    const accepted = { [replica]: { ids } }
    const recoveredText = writeBoard(recoveredBoard, 6, accepted)
    await phase("repair, reverify from last applied head with no tags", [
      metadata(), ...tip(oid(8), '"head-8"'), ...ahead(oid(6), oid(8)), ...at(oid(8)),
      ...verified(boardPath, oid(8), recoveredText, '"board-8"'),
    ], 215_000)
    const recovered = await connected(oid(8), recoveredBoard)
    expect(recovered.sync.pending).toEqual([])
    expect(recovered.sync.receipt.opIds).toEqual(ids)
    expect([writes.length, boardChanges.length]).toEqual([oversizeCounts[0]! + 1, oversizeCounts[1]! + 1])

    await phase("changed index mapping drops the old tag", [
      ...tip(oid(9), '"head-9"', '"head-8"'), ...ahead(oid(8), oid(9)), ...at(oid(9), encodeIndex(moved)),
      ...verified(movedPath, oid(9), recoveredText, '"board-9"'),
    ], 245_000)
    expect((await connected(oid(9), recoveredBoard)).version).toBe(recovered.version)

    const beforeCorruption = structuredClone(saved)
    const corruptCounts = [writes.length, boardChanges.length]
    const corruptText = recoveredText.replace("Repair from peer", "Forged by server")
    expect(corruptText).not.toBe(recoveredText)
    expect(fingerprint(corruptText).size).toBe(fingerprint(recoveredText).size)
    const corruptRead = (headTag?: string, boardTag?: string, indexRequests: Request[] = []) => [
      ...tip(oid(10), '"head-10"', headTag), ...ahead(oid(9), oid(10)), ...indexRequests,
      ...raw(movedPath, oid(10), http(200, changedText, '"stale-10"'), boardTag),
      fileObject(movedPath, oid(10), recoveredText), gitBlob(recoveredText, corruptText),
    ]
    await phase("tampered blob", corruptRead('"head-9"', '"board-9"', at(oid(10), encodeIndex(moved))), 275_000)
    // A retry drops both validators but reuses the index already verified at this exact head.
    await phase("tampered blob retry 1, no tags", corruptRead(), 275_250)
    await phase("tampered blob retry 2, no tags", corruptRead(), 275_750)
    expect(worker.status()).toMatchObject({ state: "needs-attention", message: new GitHubError("unsafe").message })
    expect(saved).toEqual(beforeCorruption)
    expect([writes.length, boardChanges.length]).toEqual(corruptCounts)
    expect(logs).toEqual([new GitHubError("oversize").message, new GitHubError("unsafe").message])
    expect(writes.every((id) => id === `board.${key}`)).toBe(true)
    console.log(`Asserted all ${totalCalls} command attempts: zero mutating GitHub commands. Tampered blob left the store unchanged.`)
  } finally {
    await worker.stop()
  }
})

test("fresh metadata fixes the idle read; a later independent disagreement still refuses publication", async () => {
  const registered = addProject(emptyIndex(stamp), { id: config.boardId, name }, stamp)
  if ("error" in registered) throw new Error(registered.error)
  expect(registered.entry.file).toBe(boardPath)
  const index = encodeIndex(registered.index)
  const first = oid(1), exact = oid(2), published = oid(3)
  const headTag = '"known-head"', exactTag = '"exact-head"', docTag = '"known-board"'
  const peerAccepted = { "peer-replica": { ids: ["peer-replica:1:peer-origin"] } }
  let nextId = 0
  const env = { actor: "Fixture", now: () => stamp, id: () => `stale-${++nextId}` }
  const seed = createCard(emptyBoard(), { title: "Original card" }, env)
  const peer = addComment(seed.board, seed.card.id, "Peer discussion invisible in the stale copy", env).board
  const later = addComment(peer, seed.card.id, "Independent preflight disagreement", env).board
  const seedText = writeBoard(seed.board, 1, peerAccepted)
  const exactText = writeBoard(peer, 2, peerAccepted)
  const laterText = writeBoard(later, 3, peerAccepted)
  expect(peer.cards).toEqual(seed.board.cards) // The receipts and every card agree; the discussion does not.
  expect(exactText).not.toBe(seedText)

  let saved: StoredBoard | undefined
  const store: ServerStore = {
    async get() { return structuredClone(saved) },
    async set(_id, value) { saved = structuredClone(value) },
  }
  const identity: IdentityStore = async ({ name }) => ({ version: 1, replicaId: replica, name, createdAt: stamp })
  await setConfig(store, key, config, {
    expectedVersion: 0, join: { head: first, board: projectBoard(seed.board).board, accepted: peerAccepted },
  }, identity)

  let now = 0
  const waiting = new Map<() => void, number>()
  const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
    const wake = () => {
      waiting.delete(wake)
      signal.removeEventListener("abort", wake)
      resolve()
    }
    if (signal.aborted) wake()
    else {
      waiting.set(wake, now + ms)
      signal.addEventListener("abort", wake, { once: true })
    }
  })
  const metadataWithNode = request("", json({
    id: 123, node_id: "R_fixture", full_name: "fixture/board", default_branch: "main", private: true, visibility: "private",
  }))
  const graphql = { argv: ["api", "--hostname", "github.com", "--include", "--method", "POST", "--input", "-", "graphql"] }
  const attempts: { argv: string[]; input?: string; cap?: number }[] = []
  const submissions: { input: string; saved?: StoredBoard }[] = []
  const changes: number[] = []
  const logs: string[] = []
  let allowPublish = false
  let confirmedText: string | undefined
  let observedHead = first
  let expectedReads: Request[] = []
  let phaseStart = 0
  const run: CommandRunner = async (argv, input, cap) => {
    // Capture every attempt before matching, parsing or throwing: worker errors can be caught and retried.
    attempts.push({ argv: [...argv], input, cap })
    const expected = expectedReads[attempts.length - phaseStart - 1]
    if (JSON.stringify(argv) === JSON.stringify(graphql.argv) && input !== undefined) {
      // Keep the lookup available even during refusal so a premature write reaches the recorder.
      if (input.includes("createCommitOnBranch")) {
        submissions.push({ input, saved: structuredClone(saved) })
        if (!allowPublish) throw new GitHubError("unsafe")
        const addition = JSON.parse(input).variables.input.fileChanges.additions[0]
        confirmedText = Buffer.from(addition.contents, "base64").toString("utf8")
        observedHead = published
        return json({ data: { createCommitOnBranch: { commit: { oid: published } } } })
      }
      return json({ data: { node: {
        id: "R_fixture", nameWithOwner: "fixture/board", isPrivate: true,
        ref: { id: "B_fixture", name: "main", prefix: "refs/heads/", target: { oid: observedHead } },
      } } })
    }
    if (input === undefined && JSON.stringify(argv) === JSON.stringify(metadataWithNode.argv)) return metadataWithNode.reply
    if (input !== undefined || !expected || JSON.stringify(argv) !== JSON.stringify(expected.argv)) {
      throw new Error("Unexpected synthetic transport command")
    }
    return expected.reply
  }
  const worker = startWorker({
    now: () => now, sleep, readConfig: async () => config, emitDelay: 60_000,
    transport: createGitHubTransport(run, () => now), store: workerStore(store, key, identity),
    emit: () => {}, changed: (version) => changes.push(version), log: (line) => logs.push(line),
  })

  async function phase(label: string, time: number, reads: Request[], posted: number = 0) {
    expectedReads = reads
    phaseStart = attempts.length
    now = time
    for (const [wake, due] of waiting) if (due <= now) wake()
    await worker.idle()
    const actual = attempts.slice(phaseStart)
    expect(actual.map(({ argv }) => argv), label).toEqual([...reads, ...Array.from({ length: posted }, () => graphql)].map(({ argv }) => argv))
    expect(actual.map(({ input }) => input !== undefined), label).toEqual([...reads.map(() => false), ...Array.from({ length: posted }, () => true)])
    expect(actual.every(({ cap }) => cap === 8 * 1024 * 1024 + 64 * 1024), label).toBe(true)
    for (const { argv, input } of actual) {
      const endpoint = argv.at(-1)!
      if (endpoint !== repo) console.log(`${label}: ${argv.slice(4).join(" ")}${input ? ` (${input.includes("createCommitOnBranch") ? "mutation" : "lookup"})` : ""}`)
    }
    console.log(`${label}: ${actual.length} command attempts at ${time} ms`)
    return actual
  }

  try {
    await phase("prime exact cached bytes", 0, [
      metadata(), ...tip(first, headTag), ...verified(indexPath, first, index), ...verified(boardPath, first, seedText, docTag),
    ])
    expect(worker.status().state).toBe("connected")
    observedHead = exact
    await phase("idle false 304 corrected by exact metadata and an untagged read", 30_000, [
      ...tip(exact, exactTag, headTag), ...ahead(first, exact), ...verified(indexPath, exact, index),
      ...raw(boardPath, exact, gh304, docTag), fileObject(boardPath, exact, exactText),
      ...verified(boardPath, exact, exactText, '"verified-board"'),
    ])
    const cached = (await read(store, key))!
    expect(cached.sync).toMatchObject({
      receipt: { head: exact, opIds: [] }, pending: [], remote: projectBoard(peer).board, accepted: peerAccepted,
    })
    expect(cached.board.comments).toEqual(peer.comments)
    expect(changes).toEqual([cached.version])
    expect(submissions).toEqual([])

    const local = createCard(cached.board, { title: "Locally queued card" }, env)
    const queued = await write(store, key, local.board, cached.version, stamp)
    const pending = queued.sync!.pending
    expect(pending.map(({ kind }) => kind)).toEqual(["card.create", "activity.append"])
    const ids = pending.map(({ id }) => id)
    worker.localWrite()
    const refused = await phase("publication preflight independently disagrees at the same head", 32_000, [
      ...head(gh304, exactTag), ...verified(indexPath, exact, index), ...verified(boardPath, exact, laterText),
    ])
    expect(refused.filter(({ argv }) => argv.at(-1) === "graphql")).toEqual([])
    expect(submissions).toEqual([])
    expect(confirmedText).toBeUndefined()
    expect(observedHead).toBe(exact)
    expect(worker.status()).toMatchObject({
      state: "needs-attention", pending: 2, message: new GitHubError("unsafe").message, nextRetryAt: 37_000,
    })
    const afterRefusal = (await read(store, key))!
    expect(afterRefusal.doc).toBe(queued.doc)
    expect(afterRefusal.version).toBe(queued.version)
    expect(afterRefusal.sync).toMatchObject({ receipt: { head: exact, opIds: [] }, pending, accepted: peerAccepted })
    expect(changes).toEqual([cached.version])
    await phase("backoff", 36_999, [])

    allowPublish = true
    const recovered = await phase("untagged exact reconciliation and one compare-and-set publish", 37_000, [
      metadata(), ...tip(exact, exactTag), ...verified(indexPath, exact, index),
      ...verified(boardPath, exact, laterText, '"later-board"'), ...verified(boardPath, exact, laterText), metadata(),
    ], 2)
    expect(recovered.every(({ argv }) => !argv.some((part) => part.startsWith("If-None-Match:")))).toBe(true)
    expect(JSON.parse(recovered.at(-2)!.input!)).toMatchObject({ variables: { repo: "R_fixture", ref: "refs/heads/main" } })
    expect(submissions).toHaveLength(1)
    expect(submissions[0]!.saved?.sync).toMatchObject({
      receipt: { head: exact, opIds: [] }, remote: projectBoard(later).board, pending, accepted: peerAccepted,
    })
    const merged: Board = {
      ...later, cards: [...later.cards, local.card],
      activity: [...later.activity, ...local.board.activity.filter(({ cardId }) => cardId === local.card.id)],
    }
    const accepted = { ...peerAccepted, [replica]: { ids } }
    const mergedText = writeBoard(merged, 4, accepted)
    expect(JSON.parse(submissions[0]!.input)).toMatchObject({ variables: { input: {
      branch: { id: "B_fixture" }, expectedHeadOid: exact, message: { headline: "Update shared Kanban board" },
      fileChanges: { additions: [{ path: boardPath, contents: Buffer.from(mergedText).toString("base64") }] },
    } } })
    expect(confirmedText).toBe(mergedText)
    const settled = (await read(store, key))!
    expect(projectBoard(settled.board).board).toEqual(projectBoard(merged).board)
    expect(settled.sync).toMatchObject({ pending: [], receipt: { head: published, opIds: ids }, accepted, conflicts: [] })
    expect(changes).toEqual([cached.version, queued.version + 1])
    expect(logs).toEqual([new GitHubError("unsafe").message])
    expect(worker.status()).toEqual({ state: "connected", pending: 0, conflicts: 0, lastCheckAt: 37_000, nextRetryAt: null })

    await phase("post-publication poll does not retry the mutation", 67_000, tip(published, '"published-head"'))
    expect(submissions).toHaveLength(1)
    expect((await read(store, key))!.sync!.receipt).toEqual(settled.sync!.receipt)
    console.log(`staleAttempts=${refused.filter(({ input }) => input !== undefined).length}; reconciledMutations=${submissions.length}; ` +
      `allAttempts=${attempts.length}; queued=${ids.length}; sameHead=${exact}; publishedHead=${observedHead}`)
  } finally { await worker.stop() }
})
