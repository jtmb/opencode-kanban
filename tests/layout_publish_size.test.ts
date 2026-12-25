import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { createCard } from "../src/board"
import { emptyBoard } from "../src/model"
import { appendEpochs, type EpochBatch } from "../src/sync/epochs"
import {
  createGitHubTransport, GitHubError, MAX_COMMIT_BYTES, MAX_REMOTE_BYTES, validateRemote,
  type CommandRunner, type CommitRequest, type GitHubTransport,
} from "../src/sync/github"
import { addProject, emptyIndex, encodeIndex, INDEX_PATH } from "../src/sync/layout"
import { layoutTransport } from "../src/sync/layout-remote"
import { BOARD_FILE_MAX, validateBoardFile, wireDocument, type BoardFile } from "../src/sync/library"
import { projectBoard, stableStringify } from "../src/sync/projection"
import { MAX_ACCEPTED_IDS } from "../src/sync/receipts"

const repo = { id: "12345", nameWithOwner: "example/fixture-board" }
const projectId = "board-fixture", name = "Boundary board", branch = "main"
const at = "a".repeat(40), after = "b".repeat(40), now = "2026-12-13T00:00:00.000Z"
const etag = '"fixture-etag"'
let sequence = 0
const constructed = createCard(emptyBoard(), { title: "Fixture card" },
  { actor: "Tester", now: () => now, id: () => `fixture-${++sequence}` })
const shared = projectBoard(constructed.board).board
const registered = addProject(emptyIndex(now), { id: projectId, name }, now)
if ("error" in registered) throw new Error("Could not register synthetic layout")
const boardPath = registered.entry.file
const indexText = encodeIndex(registered.index)
const size = (text: string) => Buffer.byteLength(text, "utf8")
const blob = (text: string) => createHash("sha1").update(`blob ${size(text)}\0`).update(text).digest("hex")

function file(description = "", options: Pick<BoardFile, "version" | "epochCount"> = { version: 1 }): BoardFile {
  return {
    schema: 2, projectId, projectName: name, ...options, updatedAt: now, boardId: projectId,
    board: { ...shared, cards: [{ ...shared.cards[0]!, description }] }, accepted: {}, conflicts: [],
  }
}

function filler(bytes: number, empty: string) {
  const padding = bytes - size(empty)
  if (padding < 0) throw new Error("Boundary fixture is too small")
  // Use multibyte text so the boundary is UTF-8 bytes, not JS string length.
  return "\u00e9".repeat(Math.floor(padding / 2)) + "x".repeat(padding % 2)
}

const wire = (description = "") => stableStringify(wireDocument(file(description)))
const wireBytes = (bytes: number) => wire(filler(bytes, wire()))
const storedBytes = (bytes: number) => stableStringify(file(filler(bytes, stableStringify(file()))))
const wireForStoredBytes = (bytes: number, options?: Pick<BoardFile, "version" | "epochCount">) =>
  wire(filler(bytes, stableStringify(file("", options))))
const request = (text: string): CommitRequest => ({ branch, expectedHead: at, message: "Publish fixture board", path: "board.json", text })

async function code(promise: Promise<unknown>) {
  try {
    await promise
    return "success"
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error
    return error.code
  }
}

function fixture({
  stored, probeDocument, commit,
}: {
  stored?: string
  probeDocument?: GitHubTransport["probeDocument"]
  commit?: GitHubTransport["commit"]
} = {}) {
  const files = new Map<string, string>(stored === undefined ? [] : [[INDEX_PATH, indexText], [boardPath, stored]])
  const reads: string[] = [], checkedAbsent: string[] = [], submitted: CommitRequest[] = []
  let head = at
  const transport: Parameters<typeof layoutTransport>[0]["transport"] = {
    async repo() { return { id: repo.id, private: true, defaultBranch: branch } },
    async head() { return head },
    async assertDescendant() {},
    async read(_repo, _branch, path, commitId) {
      reads.push(path)
      if (commitId !== head || !files.has(path)) throw new GitHubError("missing")
      const text = files.get(path)!
      return { text, commit: head, blob: blob(text) }
    },
    async proveAbsent(_repo, path) {
      checkedAbsent.push(path)
      if (files.has(path)) throw new GitHubError("unsafe")
    },
    async commit(ref, next) {
      submitted.push(next)
      const result = commit ? await commit(ref, next) : { head: after }
      if (!next.files) throw new Error("Fixture was not given an atomic file list")
      for (const { path, text } of next.files) files.set(path, text)
      head = result.head
      return result
    },
    ...(probeDocument && { probeDocument }),
  }
  const layout = layoutTransport({ transport, repo, branch, projectId, name, defaultBranch: branch, now: () => now })
  const snapshot = () => ({ head, files: [...files].map(([path, text]) => [path, blob(text)]) })
  return { layout, reads, checkedAbsent, submitted, snapshot }
}

test("control: the UTF-8 wire boundary is inclusive; cap+1 refuses before reading or publishing", async () => {
  expect(BOARD_FILE_MAX).toBe(MAX_REMOTE_BYTES)
  const exact = wireBytes(MAX_REMOTE_BYTES), larger = wireBytes(MAX_REMOTE_BYTES + 1)
  expect(size(exact)).toBe(MAX_REMOTE_BYTES)
  expect(size(larger)).toBe(MAX_REMOTE_BYTES + 1)
  expect("value" in validateRemote(exact, { boardId: projectId })).toBe(true)
  const remote = fixture()
  const before = remote.snapshot()
  expect(await code(remote.layout.commit(repo, request(larger)))).toBe("oversize")
  expect(remote.reads).toEqual([])
  expect(remote.submitted).toEqual([])
  expect(remote.snapshot()).toEqual(before)
  // An inclusive wire limit does not exempt the larger stored-file envelope.
  expect(await code(remote.layout.commit(repo, request(exact)))).toBe("oversize")
  expect(remote.reads).toEqual([INDEX_PATH, "board.json", ".kanban/boards/index.json", ".kanban/board.json"])
  expect(remote.submitted).toEqual([])
  expect(remote.snapshot()).toEqual(before)
})

test("control: registration uses one index-plus-board publish at cap, nothing at cap+1", async () => {
  for (const bytes of [BOARD_FILE_MAX - 1, BOARD_FILE_MAX, BOARD_FILE_MAX + 1]) {
    const remote = fixture()
    const before = remote.snapshot()
    const input = wireForStoredBytes(bytes)
    expect("value" in validateRemote(input, { boardId: projectId })).toBe(true)
    if (bytes > BOARD_FILE_MAX) {
      expect(await code(remote.layout.commit(repo, request(input)))).toBe("oversize")
      expect(remote.submitted).toEqual([])
      expect(remote.snapshot()).toEqual(before)
    } else {
      expect(await remote.layout.commit(repo, request(input))).toEqual({ head: after })
      expect(remote.submitted).toHaveLength(1)
      const published = remote.submitted[0]!.files!
      expect(published.map(item => item.path)).toEqual([INDEX_PATH, boardPath])
      expect(size(published[1]!.text)).toBe(bytes)
      expect(remote.snapshot().files.map(([path]) => path)).toEqual([INDEX_PATH, boardPath])
    }
  }
})

test("control: an existing board at cap can publish; cap+1 is not overwritten", async () => {
  for (const bytes of [BOARD_FILE_MAX, BOARD_FILE_MAX + 1]) {
    const stored = storedBytes(bytes)
    expect(size(stored)).toBe(bytes)
    const remote = fixture({ stored })
    const before = remote.snapshot()
    const result = await code(remote.layout.commit(repo, request(wire())))
    expect(remote.reads).toEqual([INDEX_PATH, boardPath])
    if (bytes > BOARD_FILE_MAX) {
      expect(result).toBe("oversize")
      expect(remote.submitted).toEqual([])
      expect(remote.snapshot()).toEqual(before)
    } else {
      expect(result).toBe("success")
      expect(remote.submitted).toHaveLength(1)
      expect(remote.submitted[0]!.files?.map(item => item.path)).toEqual([boardPath])
    }
  }
})

test("control: malformed input is unsafe and an unsupported wire schema is schema", async () => {
  const remote = fixture()
  const before = remote.snapshot()
  expect(await code(remote.layout.commit(repo, request("{")))).toBe("unsafe")
  const wrongSchema = stableStringify({ ...wireDocument(file()), schema: 1 })
  expect(await code(remote.layout.commit(repo, request(wrongSchema)))).toBe("schema")
  expect(remote.reads).toEqual([])
  expect(remote.submitted).toEqual([])
  expect(remote.snapshot()).toEqual(before)
})

function conditional(text: string) {
  const probes: unknown[][] = []
  const remote = fixture({ stored: storedBytes(4096), async probeDocument(...args) {
    probes.push(args)
    return { notModified: false, value: { text, commit: at, blob: "fixture-blob" }, etag }
  } })
  return { ...remote, probes }
}

test("control: conditional decoder reads at cap and distinguishes invalid JSON and schema", async () => {
  for (const bytes of [BOARD_FILE_MAX - 1, BOARD_FILE_MAX]) {
    const stored = storedBytes(bytes)
    expect(size(stored)).toBe(bytes)
    const remote = conditional(stored)
    const before = remote.snapshot()
    const result = await remote.layout.probeDocument(repo, branch, "board.json", at, etag)
    expect(result.notModified).toBe(false)
    if (result.notModified) throw new Error("Expected changed fixture")
    expect(result.value.commit).toBe(at)
    expect(result.etag).toBe(etag)
    expect(remote.probes).toEqual([[repo, branch, boardPath, at, etag]])
    expect(remote.submitted).toEqual([])
    expect(remote.snapshot()).toEqual(before)
  }
  expect(await code(conditional("{").layout.probeDocument(repo, branch, "board.json", at, etag))).toBe("unsafe")
  const schema = stableStringify({ ...file(), schema: 1 })
  expect(await code(conditional(schema).layout.probeDocument(repo, branch, "board.json", at, etag))).toBe("schema")
})

test("control: normal and fallback conditional reads preserve the oversized board diagnostic", async () => {
  const stored = storedBytes(BOARD_FILE_MAX + 1)
  const remote = fixture({ stored })
  const before = remote.snapshot()
  expect(await code(remote.layout.read(repo, branch, "board.json", at))).toBe("oversize")
  expect(await code(remote.layout.probeDocument(repo, branch, "board.json", at, etag))).toBe("oversize")
  expect(remote.submitted).toEqual([])
  expect(remote.snapshot()).toEqual(before)
})

test("policy: a conditional changed response over the board cap must report oversize, not unsafe", async () => {
  const stored = storedBytes(BOARD_FILE_MAX + 1)
  expect(size(stored)).toBe(BOARD_FILE_MAX + 1)
  expect(validateBoardFile(stored, { projectId })).toEqual({ error: "oversize" })
  const remote = conditional(stored)
  const before = remote.snapshot()
  const result = await code(remote.layout.probeDocument(repo, branch, "board.json", at, etag))
  expect(remote.probes).toEqual([[repo, branch, boardPath, at, etag]])
  expect(remote.reads).toEqual([INDEX_PATH])
  expect(remote.submitted).toEqual([])
  expect(remote.snapshot()).toEqual(before)
  console.log(`conditional board cap+1: ${size(stored)} bytes; observed ${result}; zero mutation calls, unchanged snapshot`)
  expect(result).toBe("oversize")
})

type Reply = Awaited<ReturnType<CommandRunner>> | Error
const http = (body: string, status = 200): Awaited<ReturnType<CommandRunner>> => ({
  code: 0, stdout: `HTTP/2.0 ${status} Fixture\r\nETag: ${etag}\r\n\r\n${body}`, stderr: "",
})
const json = (value: unknown) => http(JSON.stringify(value))
const metadata = json({ id: 12345, full_name: repo.nameWithOwner, private: true,
  visibility: "private", default_branch: branch, node_id: "R_fixture" })
const lookup = json({ data: { node: { id: "R_fixture", nameWithOwner: repo.nameWithOwner, isPrivate: true,
  ref: { id: "REF_fixture", name: branch, prefix: "refs/heads/", target: { oid: at } } } } })
const committed = json({ data: { createCommitOnBranch: { commit: { oid: after } } } })
const objectInfo = (text: string, bytes = size(text)) =>
  json({ type: "file", path: boardPath, size: bytes, sha: blob(text) })

function scripted(replies: Reply[]) {
  const calls: { args: string[]; input?: string; stdoutCap?: number }[] = []
  const transport = createGitHubTransport(async (args, input, stdoutCap) => {
    const index = calls.push({ args: [...args], input, stdoutCap }) - 1
    const reply = replies[index]
    if (reply instanceof Error) throw reply
    if (!reply) throw new Error("Unexpected synthetic runner call")
    return reply
  }, () => Date.parse(now))
  return { transport, calls }
}

function expectReadCalls(calls: ReturnType<typeof scripted>["calls"], fileReads: number, reread = false) {
  const endpoint = `repos/${repo.nameWithOwner}`
  const path = `${endpoint}/contents/${boardPath}?ref=${at}`
  const raw = ["-H", "Accept: application/vnd.github.raw+json", path]
  const object = ["-H", "Accept: application/vnd.github.object+json", path]
  const conditional = ["-H", `If-None-Match: ${etag}`, ...raw]
  const requests = [[endpoint], ...[conditional, object].slice(0, fileReads)]
  if (reread) requests.push([endpoint], raw, object)
  expect(calls).toEqual(requests.map(request => ({
    args: ["api", "--hostname", "github.com", "--include", ...request],
    input: undefined,
    stdoutCap: MAX_REMOTE_BYTES + 64 * 1024,
  })))
}

test("control: actual conditional transport accepts exact stored bytes and 304 without mutation", async () => {
  const exact = storedBytes(BOARD_FILE_MAX)
  expect(size(exact)).toBe(BOARD_FILE_MAX)
  for (const status of [200, 304] as const) {
    const initial = status === 304 ? http("", 304) : http(exact)
    const replies = [metadata, initial, objectInfo(exact)]
    // A direct layout probe has only an ETag. Without a previously verified
    // blob it must download and verify the exact file before returning a board.
    if (status === 304) replies.push(metadata, http(exact), objectInfo(exact))
    const runner = scripted(replies)
    const remote = fixture({ stored: stableStringify(file()), probeDocument: runner.transport.probeDocument })
    const before = remote.snapshot()
    const result = await remote.layout.probeDocument(repo, branch, "board.json", at, etag)
    expect(result.notModified).toBe(false)
    if (result.notModified) throw new Error("An ETag alone must not stand in for verified bytes")
    expect(result.value.commit).toBe(at)
    expect(result.value.blob).toBe(blob(exact))
    expectReadCalls(runner.calls, 2, status === 304)
    expect(remote.submitted).toEqual([])
    expect(remote.snapshot()).toEqual(before)
    console.log(`conditional ${status} at ${size(exact)} bytes: ${runner.calls.length} exact read calls, zero mutation calls, unchanged snapshot`)
  }
})

test("control: actual conditional transport preserves raw, metadata and runner oversize diagnostics", async () => {
  const exact = storedBytes(BOARD_FILE_MAX), larger = storedBytes(BOARD_FILE_MAX + 1)
  for (const [replies, diagnostic] of [
    [[metadata, http(larger)], "oversize"],
    [[metadata, http(exact), objectInfo(exact, BOARD_FILE_MAX + 1)], "oversize"],
    [[metadata, new GitHubError("oversize")], "oversize"],
    [[metadata, new Error("Synthetic ordinary runner failure")], "unknown"],
  ] as const) {
    const runner = scripted([...replies])
    const remote = fixture({ stored: stableStringify(file()), probeDocument: runner.transport.probeDocument })
    const before = remote.snapshot()
    expect(await code(remote.layout.probeDocument(repo, branch, "board.json", at, etag))).toBe(diagnostic)
    expectReadCalls(runner.calls, replies.length - 1)
    expect(remote.submitted).toEqual([])
    expect(remote.snapshot()).toEqual(before)
  }
})

test("control: actual publication transport accepts exactly 8 MiB per file and rejects cap+1 before lookup", async () => {
  for (const bytes of [MAX_REMOTE_BYTES, MAX_REMOTE_BYTES + 1]) {
    const stored = storedBytes(bytes)
    expect(size(stored)).toBe(bytes)
    const runner = scripted(bytes === MAX_REMOTE_BYTES ? [metadata, lookup, committed] : [])
    const operation = runner.transport.commit(repo, {
      branch, expectedHead: at, message: "Publish fixture file", files: [{ path: boardPath, text: stored }],
    })
    if (bytes > MAX_REMOTE_BYTES) {
      expect(await code(operation)).toBe("oversize")
      expect(runner.calls).toEqual([])
    } else {
      expect(await operation).toEqual({ head: after })
      expect(runner.calls.map(call => call.args.at(-1))).toEqual([`repos/${repo.nameWithOwner}`, "graphql", "graphql"])
      const input = JSON.parse(runner.calls[2]!.input!)
      expect(input.query.startsWith("mutation")).toBe(true)
      expect(input.variables.input.fileChanges.additions.map((item: { path: string; contents: string }) =>
        [item.path, Buffer.from(item.contents, "base64").length])).toEqual([[boardPath, bytes]])
    }
  }
})

test("control: combined board, index and receipts publish once at 12 MiB and never at cap+1", async () => {
  const batches: EpochBatch[] = Array.from({ length: 9 }, (_, i) => {
    const replica = `replica-${i}`.padEnd(128, "r")
    return { replica, ids: Array.from({ length: MAX_ACCEPTED_IDS }, (_, n) =>
      `${replica}:${n + 1}:${"x".repeat(128)}`) }
  })
  const epochs = appendEpochs([], projectId, batches)
  const nextIndex = encodeIndex({ ...registered.index, schema: 3, receiptEpochs: epochs.refs })
  const overhead = size(nextIndex) + epochs.files.reduce((total, item) => total + size(item.text), 0)
  const expectedPaths = [boardPath, INDEX_PATH, ...epochs.files.map(item => item.path)]
  for (const bytes of [MAX_COMMIT_BYTES, MAX_COMMIT_BYTES + 1]) {
    const runner = scripted(bytes <= MAX_COMMIT_BYTES ? [metadata, lookup, committed] : [])
    const remote = fixture({ stored: stableStringify(file()), commit: runner.transport.commit })
    const before = remote.snapshot()
    const text = wireForStoredBytes(bytes - overhead, { version: 2, epochCount: batches.length })
    const actual = await code(remote.layout.commitReplay(repo, request(text), batches))
    expect(remote.checkedAbsent).toEqual(epochs.files.map(item => item.path))
    expect(remote.submitted).toHaveLength(1)
    const prepared = remote.submitted[0]!.files!
    expect(prepared.map(item => item.path)).toEqual(expectedPaths)
    expect(prepared.every(item => size(item.text) <= MAX_REMOTE_BYTES)).toBe(true)
    expect(prepared.reduce((sum, item) => sum + size(item.text), 0)).toBe(bytes)
    if (bytes > MAX_COMMIT_BYTES) {
      expect(actual).toBe("oversize")
      expect(runner.calls).toEqual([])
      expect(remote.snapshot()).toEqual(before)
    } else {
      expect(actual).toBe("success")
      expect(runner.calls.map(call => call.args.at(-1))).toEqual([`repos/${repo.nameWithOwner}`, "graphql", "graphql"])
      const operations = runner.calls.slice(1).map(call => JSON.parse(call.input!).query as string)
      expect(operations.map(query => query.startsWith("mutation"))).toEqual([false, true])
      const additions = JSON.parse(runner.calls[2]!.input!).variables.input.fileChanges.additions as
        { path: string; contents: string }[]
      expect(additions.map(item => item.path)).toEqual(expectedPaths)
      expect(additions.map(item => Buffer.from(item.contents, "base64").length)).toEqual(prepared.map(item => size(item.text)))
      expect(remote.snapshot().head).toBe(after)
    }
  }
}, 20_000)
