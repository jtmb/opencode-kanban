import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { addComment, createCard } from "../src/board"
import { emptyBoard, type Board } from "../src/model"
import { read, setConfig, type ServerStore } from "../src/server-store"
import type { SyncConfig } from "../src/sync/config"
import { GitHubError, MAX_REMOTE_BYTES, createGitHubTransport, type CommandRunner } from "../src/sync/github"
import type { IdentityStore } from "../src/sync/identity"
import { addProject, emptyIndex, encodeIndex, INDEX_PATH } from "../src/sync/layout"
import { encodeBoardFile } from "../src/sync/library"
import { projectBoard } from "../src/sync/projection"
import type { SyncStatus } from "../src/sync/status"
import { startWorker, workerStore } from "../src/sync/worker"

const key = "cache-idle-fixture"
const boardName = "Idle Board"
const stamp = "2026-01-01T00:00:00.000Z"
const interval = 30_000
const config: SyncConfig = {
  version: 1, boardId: "cache-idle-board", repo: { id: "123", nameWithOwner: "fixture/idle" },
  branch: "main", path: "board.json", mode: "join", intervalMs: interval, paused: false, replica: { name: "Idle" },
}
const repo = "repos/fixture/idle"
const branchRef = `${repo}/git/ref/heads/main`
const first = "1".repeat(40), second = "2".repeat(40), third = "3".repeat(40)
const raw = "Accept: application/vnd.github.raw+json"
const object = "Accept: application/vnd.github.object+json"
const peerBody = "Peer comment hidden by the stale document response"

function blob(text: string) {
  const content = Buffer.from(text, "utf8")
  return { size: content.length, sha: createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex") }
}

function http(status: 200 | 304 | 404, text = "", etag?: string) {
  const reason = { 200: "OK", 304: "Not Modified", 404: "Not Found" }
  return { code: 0, stderr: "", stdout: `HTTP/2.0 ${status} ${reason[status]}\r\n` +
    `${etag ? `ETag: ${etag}\r\n` : ""}\r\n${text}` }
}

type Call = { argv: string[]; input?: string; time: number; type?: string; status?: number; tag?: string; sha?: string }

type MetadataFault = "missing" | "wrong-path" | "oversize" | "changed-again"

async function fixture(fault: boolean, metadataFault?: MetadataFault, invalidBoard = false) {
  const registered = addProject(emptyIndex(stamp), { id: config.boardId, name: boardName }, stamp)
  if ("error" in registered) throw new Error(registered.error)
  const index = encodeIndex(registered.index)
  const file = registered.entry.file
  let id = 0
  const env = { actor: "Peer fixture", now: () => stamp, id: () => `fixture-${++id}` }
  const seed = createCard(emptyBoard(), { title: "Existing card" }, env)
  const peer = addComment(seed.board, seed.card.id, peerBody, env)
  const accepted = { "peer-fixture": { ids: ["peer-fixture:1:initial-token"] } }
  const encode = (board: Board, version: number) => encodeBoardFile({
    schema: 2, projectId: config.boardId, boardId: config.boardId, projectName: boardName,
    version, updatedAt: stamp, board: projectBoard(board).board, accepted, conflicts: [],
  })
  const oldFile = encode(seed.board, 1), peerFile = `${encode(peer.board, 2)}\n`
  const oldBlob = blob(oldFile).sha, newBlob = blob(peerFile).sha
  expect(oldBlob).not.toBe(newBlob)
  const tree = new Map([[first, oldFile], [second, invalidBoard ? "{" : peerFile], [third, peerFile]])
  let tip = first
  let refTag = '"ref-first"'
  let unsolicitedRef304 = false
  let documentMetadataCount = 0
  let remainingBad304 = fault ? 1 : 0
  const calls: Call[] = []
  let now = 0
  const run: CommandRunner = async (argv, input, cap) => {
    const call: Call = { argv: [...argv], input, time: now }
    calls.push(call) // Any attempted write or unexpected request remains visible even when the worker catches the error.
    if (input !== undefined || argv.includes("--method")) throw new Error("No outgoing mutation is allowed")
    if (argv.slice(0, 4).join(" ") !== "api --hostname github.com --include") throw new Error("Unexpected command")
    if (cap !== MAX_REMOTE_BYTES + 64 * 1024) throw new Error("Unexpected response cap")
    const endpoint = argv.at(-1)!
    const tag = argv.find((arg) => arg.startsWith("If-None-Match: "))?.slice("If-None-Match: ".length)
    call.tag = tag
    const reply = (type: string, status: 200 | 304 | 404, body = "", responseTag?: string, sha?: string) => {
      Object.assign(call, { type, status, sha })
      return http(status, body, responseTag)
    }
    if (endpoint === repo) return reply("repo", 200, JSON.stringify({
      id: 123, node_id: "R_fixture", full_name: "fixture/idle", default_branch: "main", private: true, visibility: "private",
    }))
    if (endpoint === branchRef) {
      if (unsolicitedRef304) {
        unsolicitedRef304 = false
        return reply("unsolicited-ref", 304)
      }
      return tag === refTag ? reply("ref", 304)
        : reply("ref", 200, JSON.stringify({ ref: "refs/heads/main", object: { type: "commit", sha: tip } }), refTag)
    }
    for (const [ancestor, descendant] of [[first, second], [second, third]]) {
      if (endpoint === `${repo}/compare/${ancestor}...${descendant}?per_page=1`) {
        return reply("ancestry", 200, JSON.stringify({ status: "ahead", merge_base_commit: { sha: ancestor } }))
      }
    }
    for (const [at, content] of tree) {
      for (const [type, path, text] of [["index", INDEX_PATH, index], ["document", file, content]]) {
        if (endpoint !== `${repo}/contents/${path}?ref=${at}`) continue
        if (argv.includes(object)) {
          if (tag !== undefined) throw new Error("Metadata verification must be exact and unconditional")
          const entry = { type: "file", path, ...blob(text) }
          if (type === "document" && at === second) {
            documentMetadataCount++
            if (documentMetadataCount === 1) {
              if (metadataFault === "missing") return reply("missing-document-object", 404)
              if (metadataFault === "wrong-path") Object.assign(entry, blob(oldFile), { path: "boards/wrong.json" })
              if (metadataFault === "oversize") Object.assign(entry, { sha: oldBlob, size: MAX_REMOTE_BYTES + 1 })
            }
            if (metadataFault === "changed-again" && documentMetadataCount === 2) Object.assign(entry, blob(oldFile))
          }
          return reply(`${type}-object`, 200, JSON.stringify(entry), undefined, entry.sha)
        }
        if (!argv.includes(raw)) throw new Error("Expected raw contents")
        if (type === "index") return reply("index-raw", 200, text)
        const currentTag = at === first ? '"old-document"' : '"peer-document"'
        if (at === second && tag === '"old-document"' && remainingBad304 > 0) {
          remainingBad304--
          return reply("fault-document-304", 304)
        }
        if (at === second && !tag && metadataFault === "changed-again" && documentMetadataCount === 1) {
          return reply("contradictory-document-raw", 200, oldFile, '"inconsistent"')
        }
        return tag === currentTag ? reply("document-raw", 304) : reply("document-raw", 200, text, currentTag)
      }
    }
    throw new Error(`Unexpected fixture endpoint ${endpoint}`)
  }

  let row: string | undefined
  let saves = 0
  const open = (): ServerStore => ({
    async get() { return row === undefined ? undefined : JSON.parse(row) },
    async set(id, value) {
      if (id !== `board.${key}`) throw new Error("Unexpected storage key")
      row = JSON.stringify(value)
      saves++
    },
  })
  const identity: IdentityStore = async ({ name }) => ({ version: 1, replicaId: "idle-replica", name, createdAt: stamp })
  let store = open()
  await setConfig(store, key, config, {
    expectedVersion: 0, join: { head: first, board: projectBoard(seed.board).board, accepted },
  }, identity)
  const events: SyncStatus[] = []
  const changes: number[] = []
  const logs: string[] = []
  const sleepers = new Map<() => void, number>()
  const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
    const wake = () => {
      sleepers.delete(wake)
      signal.removeEventListener("abort", wake)
      resolve()
    }
    if (signal.aborted) wake()
    else {
      sleepers.set(wake, now + ms)
      signal.addEventListener("abort", wake, { once: true })
    }
  })
  const start = () => startWorker({
    now: () => now, sleep, readConfig: async () => config, emitDelay: 60_000,
    store: workerStore(store, key, identity), transport: createGitHubTransport(run, () => now),
    emit: (event) => events.push(event), changed: (version) => changes.push(version), log: (message) => logs.push(message),
  })
  let worker = start()

  async function tick(label: string, time: number) {
    const offset = calls.length
    now = time
    for (const [wake, due] of sleepers) if (due <= time) wake()
    await worker.idle()
    const attempted = calls.slice(offset)
    const state = (await read(store, key))!
    expect(attempted.every((call) => call.type && call.input === undefined && !call.argv.includes("--method")), label).toBe(true)
    expect(state.sync?.pending, label).toEqual([])
    const summary = {
      label, time, head: state.sync!.receipt.head, comments: state.board.comments.map(({ body }) => body),
      status: worker.status(), saves, changed: changes.length, events: events.map(({ state }) => state), messages: [...logs],
      calls: attempted.map(({ type, status, argv, tag, sha }) => ({ type, status, endpoint: argv.at(-1), tag, sha })),
    }
    console.log("idle-check", JSON.stringify(summary))
    return { ...summary, savedRow: row, due: [...sleepers.values()] }
  }

  return {
    tick, oldBlob, newBlob,
    second() { tip = second; refTag = '"ref-second"' },
    third() { tip = third; refTag = '"ref-third"' },
    sameHeadNewTag() { refTag = '"ref-second-new-tag"' },
    forceUnsolicitedRef304() { unsolicitedRef304 = true },
    async restart() {
      await worker.stop()
      store = open() // A new store adapter reads only the serialized row; the worker starts with no validators.
      worker = start()
    },
    stop: () => worker.stop(),
  }
}

test("read-only liveness: an idle worker makes a hidden peer comment visible without a write or refresh", async () => {
  const f = await fixture(true)
  try {
    await f.tick("idle/start", 0)
    f.second()
    const recovered = await f.tick("idle/contradictory 304 and correction in the same poll", interval)
    expect(recovered.calls.filter(({ type }) => type === "fault-document-304")).toHaveLength(1)
    expect(recovered.comments).toEqual([peerBody])
    expect(recovered.head).toBe(second)
    expect(recovered.changed).toBe(1)
    expect(recovered.calls.filter(({ type }) => type?.includes("document")).map(({ type, tag, sha }) => [type, tag, sha])).toEqual([
      ["fault-document-304", '"old-document"', undefined],
      ["document-object", undefined, f.newBlob],
      ["document-raw", undefined, undefined],
      ["document-object", undefined, f.newBlob],
    ])
    const idle = await f.tick("idle/correct same-head ref 304", 2 * interval)
    f.sameHeadNewTag()
    const latest = await f.tick("idle/correct same-head ref 200 with a new tag", 3 * interval)
    for (const [sample, status] of [[idle, 304], [latest, 200]] as const) {
      expect(sample.calls.map(call => [call.type, call.status])).toEqual([["repo", 200], ["ref", status]])
      expect(sample.comments).toEqual([peerBody])
      expect(sample.savedRow).toBe(recovered.savedRow)
      expect(sample.saves).toBe(recovered.saves)
      expect(sample.changed).toBe(1)
      expect(sample.events).toEqual(["connected"])
    }
  } finally { await f.stop() }
})

for (const fault of ["missing", "wrong-path", "oversize", "changed-again"] as const) {
  test(`refuses ${fault} metadata without saving, then recovers the same head untagged`, async () => {
    const f = await fixture(true, fault)
    try {
      const seeded = await f.tick(`${fault}/start`, 0)
      f.second()
      const rejected = await f.tick(`${fault}/inconsistent document 304 and failed verification`, interval)
      expect(rejected.calls.filter(call => call.type === "fault-document-304")).toHaveLength(1)
      expect(rejected.head).toBe(first)
      expect(rejected.savedRow).toBe(seeded.savedRow)
      expect(rejected.saves).toBe(seeded.saves)
      expect(rejected.changed).toBe(0)
      expect(rejected.comments).toEqual([])
      const firstRetry = interval + (fault === "oversize" ? 5_000 : 250)
      expect(rejected.due).toEqual([firstRetry])
      if (fault === "oversize") {
        expect(rejected.status).toMatchObject({ state: "needs-attention", nextRetryAt: firstRetry,
          message: new GitHubError("oversize").message })
      } else {
        expect(rejected.events).toEqual(["connected"])
        expect(rejected.messages).toEqual([])
      }
      const waiting = await f.tick(`${fault}/before scheduled retry`, firstRetry - 1)
      expect(waiting.calls).toEqual([])
      expect(waiting.savedRow).toBe(seeded.savedRow)
      let recoveryTime = firstRetry
      if (fault === "missing") {
        f.forceUnsolicitedRef304()
        const invalid = await f.tick("missing/untagged ref 304 cannot validate an unapplied head", firstRetry)
        expect(invalid.calls.map(({ type, status, tag }) => [type, status, tag])).toEqual([
          ["repo", 200, undefined], ["unsolicited-ref", 304, undefined],
        ])
        expect(invalid.savedRow).toBe(seeded.savedRow)
        expect(invalid.saves).toBe(seeded.saves)
        expect(invalid.due).toEqual([firstRetry + 500])
        recoveryTime += 500
      }
      const recovered = await f.tick(`${fault}/untagged ref 200 at the same remote head`, recoveryTime)
      expect(recovered.calls.every(({ tag }) => tag === undefined)).toBe(true)
      expect(recovered.calls.filter(call => call.type === "ref").map(call => call.status)).toEqual([200])
      expect(recovered.calls.filter(call => call.type === "document-object").map(call => call.sha)).toEqual([f.newBlob])
      expect(recovered.head).toBe(second)
      expect(recovered.comments).toEqual([peerBody])
      expect(recovered.changed).toBe(1)
      expect(recovered.saves).toBe(seeded.saves + 1)
      const idle = await f.tick(`${fault}/legitimate same-head ref 304 after recovery`, recoveryTime + interval)
      expect(idle.calls.map(call => [call.type, call.status])).toEqual([["repo", 200], ["ref", 304]])
      expect(idle.savedRow).toBe(recovered.savedRow)
      expect(idle.saves).toBe(recovered.saves)
      console.log(`idle recovery ${fault}: fault=${interval} ms, saved=${recoveryTime} ms, elapsed=${recoveryTime - interval} ms`)
    } finally { await f.stop() }
  })
}

test("a different verified Git blob with malformed board bytes cannot change the saved snapshot", async () => {
  const f = await fixture(true, undefined, true)
  try {
    const seeded = await f.tick("malformed-board/start", 0)
    f.second()
    const rejected = await f.tick("malformed-board/304 followed by invalid verified JSON", interval)
    expect(rejected.calls.filter(call => call.type === "document-raw").map(call => [call.status, call.tag])).toEqual([[200, undefined]])
    expect(rejected.savedRow).toBe(seeded.savedRow)
    for (const time of [interval + 250, interval + 750]) {
      const retry = await f.tick("malformed-board/untagged retry still refuses the invalid board", time)
      expect(retry.calls.every(call => call.tag === undefined)).toBe(true)
      expect(retry.savedRow).toBe(seeded.savedRow)
      expect(retry.saves).toBe(seeded.saves)
      expect(retry.changed).toBe(0)
      expect(retry.head).toBe(first)
    }
    const backingOff = await f.tick("malformed-board/backoff", interval + 751)
    expect(backingOff.status).toMatchObject({ state: "needs-attention", nextRetryAt: interval + 5_750 })
    expect(backingOff.calls).toEqual([])
  } finally { await f.stop() }
})

test("restart verifies the document at an already saved head without changing a correct store", async () => {
  const f = await fixture(false)
  try {
    await f.tick("restart/start", 0)
    f.second()
    const before = await f.tick("restart/correct peer board saved", interval)
    expect(before.head).toBe(second)
    expect(before.comments).toEqual([peerBody])
    await f.tick("restart/pre-restart correct ref 304", 2 * interval)
    await f.restart()
    const recovered = await f.tick("restart/untagged startup at the same saved head", 2 * interval)
    expect(recovered.head).toBe(second)
    expect(recovered.comments).toEqual([peerBody])
    expect(recovered.calls.every(({ tag }) => tag === undefined)).toBe(true)
    expect(recovered.calls.filter(({ type }) => type === "document-object").map(({ sha }) => sha)).toEqual([f.newBlob])
    expect(recovered.changed).toBe(1)
    expect(recovered.saves).toBe(before.saves)
    expect(recovered.savedRow).toBe(before.savedRow)
    expect(recovered.events).toEqual(["connected", "connected"])
    expect(recovered.messages).toEqual([])
  } finally { await f.stop() }
})

test("correct changed-document 200 verifies the peer blob; correct ref and document 304s keep the visible comment", async () => {
  const f = await fixture(false)
  try {
    const seeded = await f.tick("correct/start", 0)
    expect(seeded.calls.filter(({ type }) => type === "document-object").map(({ sha }) => sha)).toEqual([f.oldBlob])
    f.second()
    const visible = await f.tick("correct/changed board 200 and exact blob verification", interval)
    expect(visible.comments).toEqual([peerBody])
    expect(visible.calls.filter(({ type }) => type === "document-object").map(({ sha }) => sha)).toEqual([f.newBlob])
    const idle = await f.tick("correct/unchanged ref 304", 2 * interval)
    expect(idle.calls.map(({ type, status }) => [type, status])).toEqual([["repo", 200], ["ref", 304]])
    expect(idle.saves).toBe(visible.saves)
    expect(idle.comments).toEqual([peerBody])
    f.third()
    const unchanged = await f.tick("correct/new head with true unchanged-document 304", 3 * interval)
    expect(unchanged.head).toBe(third)
    expect(unchanged.calls.filter(({ type }) => type?.startsWith("document")).map(({ type, status, tag, sha }) => [type, status, tag, sha]))
      .toEqual([["document-raw", 304, '"peer-document"', undefined], ["document-object", 200, undefined, f.newBlob]])
    expect(unchanged.comments).toEqual([peerBody])
    expect(unchanged.changed).toBe(1)
    expect(unchanged.saves).toBe(visible.saves + 1)
    expect(unchanged.events).toEqual(["connected"])
    expect(unchanged.messages).toEqual([])
  } finally { await f.stop() }
})
