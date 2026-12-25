import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { addComment, addLink, createCard, type Env } from "../board"
import { emptyBoard } from "../model"
import type { Conflict, PendingOp } from "./changes"
import type { BoundSyncConfig } from "./config"
import { MAX_EPOCH_BYTES } from "./epochs"
import { emptyIndex, encodeIndex, parseIndex } from "./layout"
import { acknowledgement, createGitHubTransport, encodeRemote, GitHubError, MAX_REMOTE_BYTES, publish, validateRemote,
  type CommandRunner, type GitHubTransport, type RemoteDocument, type RemoteValue } from "./github"
import { fingerprint, projectBoard, stableStringify } from "./projection"

const first = "a".repeat(40), second = "b".repeat(40)
const now = "2026-11-27T10:00:00.000Z"
const fakeToken = `ghp_${"z".repeat(36)}`, fakeBody = "PRIVATE_RESPONSE_SENTINEL"
const config: BoundSyncConfig = {
  version: 1, boardId: "board-fixture", repo: { id: "54321", nameWithOwner: "owner/private-board" },
  branch: "proof/main", path: "folder/board #1.json", replica: { id: "replica-a", name: "Local" },
  paused: false, intervalMs: 30000, mode: "join",
}
const { repo, boardId, path, branch } = config
const endpoint = `repos/${repo.nameWithOwner}`
const ref = `${endpoint}/git/ref/heads/${branch}`
const file = (at: string) => `${endpoint}/contents/folder/board%20%231.json?ref=${at}`
const json = (body: unknown, status = 200, headers = "", stderr = "") => ({
  code: status === 200 || status === 201 ? 0 : 1, stdout: `HTTP/2.0 ${status} Status\r\n${headers}\r\n${JSON.stringify(body)}`, stderr,
})
const metadata = (override: Record<string, unknown> = {}) => json({
  id: 54321, full_name: repo.nameWithOwner, private: true, visibility: "private", default_branch: "main",
  node_id: "R_fixture", permissions: { push: true }, ...override,
})
const head = (sha: string) => json({ ref: `refs/heads/${branch}`, object: { type: "commit", sha } })
const lookup = (sha: string, override: Record<string, unknown> = {}) => json({ data: { node: {
  id: "R_fixture", nameWithOwner: repo.nameWithOwner, isPrivate: true,
  ref: { id: "REF_fixture", name: branch, prefix: "refs/heads/", target: { oid: sha } }, ...override,
} } })
const success = json({ data: { createCommitOnBranch: { commit: { oid: second } } } })
type Reply = Awaited<ReturnType<CommandRunner>>
type Step = [endpoint: string, reply: Reply | ((argv: string[], input?: string) => Reply)]
function script(steps: Step[], clock = () => Date.parse(now)) {
  const calls: { argv: string[]; input?: string; stdoutCap?: number }[] = []
  const failures: unknown[] = []
  const transport = createGitHubTransport(async (argv, input, stdoutCap) => {
    calls.push({ argv, input, stdoutCap })
    try {
      const step = steps.shift()
      expect(step).toBeDefined()
      expect(argv.slice(0, 4)).toEqual(["api", "--hostname", "github.com", "--include"])
      expect(argv.at(-1)).toBe(step![0])
      return typeof step![1] === "function" ? step![1](argv, input) : step![1]
    } catch (error) {
      failures.push(error) // Surface mock assertions even if transport safely redacts them.
      throw error
    }
  }, clock)
  return { transport, calls, done() { if (failures.length) throw failures[0]; expect(steps).toEqual([]) } }
}
function valid(text: string) {
  const result = validateRemote(text, { boardId })
  if ("error" in result) throw new Error(`Unexpected fixture validation error: ${result.error}`)
  return result.value
}
function fixture() {
  let seq = 0
  const env: Env = { actor: "Seed", now: () => now, id: () => `entity-${++seq}` }
  const a = createCard(emptyBoard(), { title: "First" }, env)
  const b = createCard(a.board, { title: "Second" }, env)
  const linked = addLink(b.board, a.card.id, b.card.id, "blocks", env)
  const commented = addComment(linked, a.card.id, "Readme notes.", env)
  const board = projectBoard(commented.board).board
  const text = encodeRemote(boardId, board, {}, [], now)
  const remote: RemoteValue = { value: valid(text), commit: first }
  const op = (n: number, before: string, after: string): PendingOp => ({
    id: `replica-a:${n}`, seq: n, createdAt: now, actor: "Local",
    kind: "card.update", entityId: a.card.id, field: "title", before, after, updatedAt: now,
  })
  return { board, remote, text, op }
}
function namedMoveOp(remote: RemoteValue, extra: Record<string, unknown> = {}): PendingOp {
  const card = remote.value.board.cards[0]!
  const activityId = "move-activity"
  return {
    id: "replica-a:1", seq: 1, createdAt: now, actor: "Local", kind: "activity.append", entityId: activityId,
    after: {
      id: activityId, cardId: card.id, actor: "Local", type: "moved",
      payload: { from: card.columnId, to: card.columnId, ...extra }, at: now,
    },
  }
}
function readSteps(at: string, text: string): Step[] {
  const sha = createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest("hex")
  return [[file(at), (argv) => {
    expect(argv).toContain("Accept: application/vnd.github.raw+json")
    return { code: 0, stdout: `HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n\r\n${text}`, stderr: "" }
  }], [file(at), (argv) => {
    expect(argv).toContain("Accept: application/vnd.github.object+json")
    return json({ path, type: "file", size: Buffer.byteLength(text), sha })
  }]]
}
const redacted = (status: number, headers = "", stderr = "") =>
  json({ message: fakeBody, credential: fakeToken }, status, headers, `\n${stderr}\n${fakeBody} ${fakeToken}`)
async function errorCode(action: Promise<unknown>, code: GitHubError["code"], delay?: number) {
  const error = await action.catch((e: unknown) => e)
  expect(error).toBeInstanceOf(GitHubError)
  expect(error).toMatchObject({ code, ...(delay !== undefined && { retryAfterMs: delay }) })
  expect(`${String(error)} ${JSON.stringify(error)}`).not.toContain(fakeToken)
  expect(`${String(error)} ${JSON.stringify(error)}`).not.toContain(fakeBody)
}

test("setup resolves only canonical private repos and proves absence at the exact commit", async () => {
  const mixed = { ...repo, nameWithOwner: repo.nameWithOwner.toUpperCase() }
  const casing = script([[`repos/${mixed.nameWithOwner}`, metadata()]])
  expect((await casing.transport.repo(mixed)).id).toBe(repo.id)
  casing.done()
  const tree = "c".repeat(40), nested = "d".repeat(40)
  const steps: Step[] = [
    [`repos/${repo.nameWithOwner.toUpperCase()}`, metadata()],
    [endpoint, metadata()],
    [`${endpoint}/git/commits/${first}`, json({ sha: first, tree: { sha: tree } })],
    [`${endpoint}/git/trees/${tree}`, json({ sha: tree, truncated: false, tree: [{ path: "folder", type: "tree", sha: nested }] })],
    [`${endpoint}/git/trees/${nested}`, json({ sha: nested, truncated: false, tree: [] })],
  ]
  const ok = script(steps)
  expect(await ok.transport.locate!(repo.nameWithOwner.toUpperCase())).toEqual({ repo, defaultBranch: "main" })
  await ok.transport.proveAbsent!(repo, path, first)
  ok.done()
  const roots = ["boards", "receipts", "board.json"]
  for (const collision of [null, ...roots, "truncated"]) {
    const batch = script([
      [endpoint, metadata()],
      [`${endpoint}/git/commits/${first}`, json({ sha: first, tree: { sha: tree } })],
      [`${endpoint}/git/trees/${tree}`, json({ sha: tree, truncated: collision === "truncated",
        tree: [{ path: collision ?? ".kanban", type: "tree", sha: nested }] })],
    ])
    const check = batch.transport.proveRootsAbsent!(repo, roots, first)
    if (collision) await errorCode(check, "unsafe")
    else await check
    batch.done()
  }
  for (const listing of [{ truncated: true, tree: [] }, { truncated: false, tree: [{ path: "board.json", type: "blob", sha: nested }] }]) {
    const deny = script([
      [endpoint, metadata()],
      [`${endpoint}/git/commits/${first}`, json({ sha: first, tree: { sha: tree } })],
      [`${endpoint}/git/trees/${tree}`, json({ sha: tree, ...listing })],
    ])
    await errorCode(deny.transport.proveAbsent!(repo, "board.json", first), "unsafe")
    deny.done()
  }
})

test("pins repo ID and exact head, checks raw file blob, and publishes one base64 board with conditional branch ID", async () => {
  const { remote, op, text } = fixture()
  const s = script([[endpoint, metadata()], [ref, head(first)], ...readSteps(first, text),
    [endpoint, metadata()], ["graphql", (argv, input) => {
      expect(argv).toContain("--input")
      expect(JSON.parse(input!).variables).toEqual({ repo: "R_fixture", ref: `refs/heads/${branch}` })
      return lookup(first)
    }], ["graphql", (argv, input) => {
      expect(argv).toContain("POST")
      expect(argv.join(" ")).not.toContain("contents")
      const request = JSON.parse(input!)
      expect(request.query).toContain("createCommitOnBranch")
      expect(request.variables.input).toMatchObject({
        branch: { id: "REF_fixture" }, expectedHeadOid: first,
        message: { headline: "Update shared Kanban board" }, fileChanges: { additions: [{ path }] },
      })
      const additions = request.variables.input.fileChanges.additions
      expect(additions).toHaveLength(1)
      const doc = valid(Buffer.from(additions[0].contents, "base64").toString())
      expect(doc.board.cards[0]?.title).toBe("Accepted")
      expect(doc.accepted).toEqual({ "replica-a": { ids: ["replica-a:1"] } })
      return success
    }]])
  const fetched = await s.transport.read(repo, branch, path)
  expect(fetched).toMatchObject({ text, commit: first })
  expect(fetched.blob).toMatch(/^[a-f0-9]{40}$/)
  const result = await publish(s.transport, config, [op(1, "First", "Accepted")], remote)
  expect(result).toMatchObject({ applied: ["replica-a:1"], conflicts: [], head: second })
  expect(result.nextDocument.board.cards[0]?.title).toBe("Accepted")
  expect(s.calls).toHaveLength(7)
  s.done()
})

test("single-file commit uploads exactly the normalized, validated bytes", async () => {
  const { remote } = fixture()
  const card = remote.value.board.cards[0]!
  const legacy = structuredClone(remote.value)
  legacy.board.activity.push({
    id: "legacy-move", cardId: card.id, actor: "Local", type: "moved",
    payload: { from: card.columnId, to: card.columnId, fromName: "Todo", toName: "In Progress" }, at: now,
  })
  const input = JSON.stringify(legacy)
  const expected = valid(input)
  const expectedBytes = stableStringify(expected)
  const s = script([[endpoint, metadata()], ["graphql", lookup(first)], ["graphql", (argv, body) => {
    expect(argv).toContain("POST")
    const request = JSON.parse(body!)
    const uploadedBytes = Buffer.from(request.variables.input.fileChanges.additions[0].contents, "base64").toString()
    expect(uploadedBytes).toBe(expectedBytes)
    expect(JSON.parse(uploadedBytes)).toEqual(expected)
    expect(uploadedBytes).not.toContain("fromName")
    expect(uploadedBytes).not.toContain("toName")
    return success
  }]])
  expect(await s.transport.commit(repo, {
    branch, expectedHead: first, path, text: input, message: "Update shared board",
  })).toEqual({ head: second })
  s.done()
})

test("publish strips move names before screening queued ops but rejects unrelated secrets", async () => {
  const { remote } = fixture()
  let uploaded = ""
  let commits = 0
  const transport: Pick<GitHubTransport, "commit"> = { async commit(_ref, request) {
    commits++
    uploaded = request.text ?? ""
    return { head: second }
  } }
  const namesOnly = namedMoveOp(remote, { fromName: fakeToken, toName: "/home/fixture/private.txt" })
  const result = await publish(transport, config, [namesOnly], remote)
  expect(result).toMatchObject({ applied: ["replica-a:1"], conflicts: [], head: second })
  expect(commits).toBe(1)
  const published = valid(uploaded)
  expect(published.board.activity.find((entry) => entry.id === "move-activity")?.payload).toEqual({
    from: remote.value.board.cards[0]!.columnId, to: remote.value.board.cards[0]!.columnId,
  })

  commits = 0
  await errorCode(publish(transport, config, [
    namedMoveOp(remote, { fromName: fakeToken, toName: "/home/fixture/private.txt", extra: fakeToken }),
  ], remote), "unsafe")
  expect(commits).toBe(0)
})

test("conditional probes send If-None-Match, verify document metadata on 304, and return a new head ETag", async () => {
  const headTag = '"head-tag"', docTag = '"doc-tag"'
  const trace = "< HTTP/2.0 304 Not Modified\n\ngh: HTTP 304\n"
  const unchanged = script([
    [endpoint, metadata()],
    [ref, (argv) => {
      expect(argv).toContain(`If-None-Match: ${headTag}`)
      return { code: 1, stdout: `HTTP/2.0 304 Not Modified\r\nETag: ${headTag}\r\nX-Poll-Interval: 60\r\n\r\n`, stderr: trace }
    }],
    [endpoint, metadata()],
    [file(first), (argv) => {
      expect(argv).toContain(`If-None-Match: ${docTag}`)
      return { code: 1, stdout: "", stderr: trace }
    }],
    [file(first), (argv) => {
      expect(argv).toContain("Accept: application/vnd.github.object+json")
      expect(argv.some(arg => arg.startsWith("If-None-Match:"))).toBe(false)
      return json({ type: "file", path, size: 1, sha: second })
    }],
  ])
  expect(await unchanged.transport.probeHead!(repo, branch, headTag))
    .toEqual({ notModified: true, pollAfterMs: 60_000 })
  expect(await unchanged.transport.probeDocument!(repo, branch, path, first, docTag))
    .toEqual({ notModified: true, verifiedBlob: second, pollAfterMs: undefined })
  unchanged.done()
  const changed = script([
    [endpoint, metadata()],
    [ref, json({ ref: `refs/heads/${branch}`, object: { type: "commit", sha: first } }, 200, `ETag: "head-next"\r\n`)],
  ])
  expect(await changed.transport.probeHead!(repo, branch, headTag))
    .toEqual({ notModified: false, value: { head: first }, etag: '"head-next"', pollAfterMs: undefined })
  changed.done()
})

test("live Git head reads pin the private repository and branch and honor server delays", async () => {
  const target = { __typename: "Commit", oid: first }
  const reference = { name: branch, prefix: "refs/heads/", target }
  const repository = { databaseId: 54321, nameWithOwner: repo.nameWithOwner.toUpperCase(),
    visibility: "PRIVATE", isPrivate: true, ref: reference }
  const probe = async (patch: Record<string, unknown>, previous?: string) => {
    const mock = script([["graphql", (_, input) => {
      expect(JSON.parse(input!).variables).toEqual({ owner: "owner", name: "private-board", ref: `refs/heads/${branch}` })
      return json({ data: { repository: { ...repository, ...patch } } }, 200, "X-Poll-Interval: 40\r\n")
    }]])
    try { return await mock.transport.probeHead!(repo, branch, undefined, { previous }) }
    finally { mock.done() }
  }
  expect(await probe({}, second)).toEqual({ notModified: false, value: { head: first }, pollAfterMs: 40000 })
  expect(await probe({}, first)).toEqual({ notModified: true, pollAfterMs: 40000 })
  expect(await probe({ ref: null })).toMatchObject({ value: { head: null } })
  for (const patch of [{ databaseId: 4321 }, { nameWithOwner: "other/repo" },
    { ref: { ...reference, prefix: "refs/tags/" } }, { ref: { ...reference, name: "other" } },
    { ref: { ...reference, target: { ...target, __typename: "Tag" } } }]) {
    await errorCode(probe(patch, first), "unsafe")
  }
  await errorCode(probe({ visibility: "INTERNAL" }), "private")
  await errorCode(probe({ isPrivate: false }), "private")
})

test("a final 304 cannot hide a prior redirect and needs a conditional request", async () => {
  const reply = {
    code: 1, stdout: "HTTP/2.0 304 Not Modified\r\n\r\n", stderr: "< HTTP/2.0 304 Not Modified\n\ngh: HTTP 304\n",
  }
  const unsolicited = script([[endpoint, metadata()], [file(first), reply]])
  await errorCode(unsolicited.transport.probeDocument!(repo, branch, path, first), "unsafe")
  unsolicited.done()
  const redirected = script([[endpoint, metadata()], [file(first), {
    ...reply, stderr: "< HTTP/2.0 302 Found\n" + reply.stderr,
  }]])
  await errorCode(redirected.transport.probeDocument!(repo, branch, path, first, '"prior"'), "unsafe")
  redirected.done()
})

function blobFixture(bytes: Buffer, raw: string) {
  const sha = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex")
  const entry = { type: "file", path, size: bytes.length, sha }
  // Include the line endings GitHub adds to base64 in the JSON response.
  const content = bytes.toString("base64").match(/.{1,60}/g)?.join("\n") ?? ""
  const stored = { sha, size: bytes.length, encoding: "base64", content }
  const blobRoute = `${endpoint}/git/blobs/${sha}`
  const rawReply = { code: 0, stdout: `HTTP/2.0 200 OK\r\nETag: "raw"\r\nX-Poll-Interval: 45\r\n\r\n${raw}`, stderr: "" }
  const steps: Step[] = [[endpoint, metadata()], [file(second), rawReply], [file(second), json(entry)]]
  return { sha, entry, stored, blobRoute, steps }
}

test("sealed receipts use one exact-commit Contents response and reject invalid inline bytes", async () => {
  const text = JSON.stringify({ ids: ["a".repeat(100)] })
  const f = blobFixture(Buffer.from(text), text)
  for (const root of ["", ".kanban/"]) {
    const receipt = `${root}receipts/${"a".repeat(64)}/epoch-2.json`
    const url = `${endpoint}/contents/${receipt}?ref=${second}`
    const entry = { ...f.entry, ...f.stored, path: receipt }
    const s = script([[endpoint, metadata()], [url, argv => {
      expect(argv).toContain("Accept: application/vnd.github.object+json")
      return json(entry)
    }], [endpoint, metadata()], [`${endpoint}/contents/${receipt}?ref=${first}`,
      json({ ...entry, size: MAX_EPOCH_BYTES + 1 })]])
    expect(await s.transport.read(repo, branch, receipt, second)).toEqual({ text, blob: f.sha, commit: second })
    await errorCode(s.transport.read(repo, branch, receipt, first), "oversize")
    s.done()
    for (const patch of [{ type: "dir" }, { path }, { size: 0 }, { sha: first }, { encoding: "none" },
      { content: "" }, { content: Buffer.alloc(entry.size).toString("base64") }]) {
      const bad = script([[endpoint, metadata()], [url, json({ ...entry, ...patch })]])
      await errorCode(bad.transport.read(repo, branch, receipt, second), "unsafe")
      bad.done()
    }
  }
})

test("regular and conditional reads recover an exact four-byte raw mismatch using only the verified blob", async () => {
  const text = fixture().text.replace("First", "Good ✓")
  const f = blobFixture(Buffer.from(text), text.replace("Good", "Oops"))
  for (const probe of [false, true]) {
    const s = script([...f.steps, [f.blobRoute, (argv, input) => {
      expect(argv).toContain("Accept: application/vnd.github+json")
      expect(argv).not.toContain("--method")
      expect(argv.some((arg) => arg.startsWith("If-None-Match:"))).toBe(false)
      expect(input).toBeUndefined()
      return json(f.stored)
    }]])
    const expected = { text, commit: second, blob: f.sha }
    if (probe) {
      expect(await s.transport.probeDocument!(repo, branch, path, second, '"prior"'))
        .toEqual({ notModified: false, value: expected, pollAfterMs: 45_000 })
      expect(s.calls[1]!.argv).toContain('If-None-Match: "prior"')
    } else {
      expect(await s.transport.read(repo, branch, path, second)).toEqual(expected)
    }
    s.done()
  }
})

test("a verified conditional raw response keeps its ETag and does not fetch a blob", async () => {
  const text = fixture().text
  const f = blobFixture(Buffer.from(text), text)
  const s = script(f.steps)
  expect(await s.transport.probeDocument!(repo, branch, path, second))
    .toEqual({ notModified: false, value: { text, commit: second, blob: f.sha }, etag: '"raw"', pollAfterMs: 45_000 })
  s.done()
})

test("unsafe Contents metadata does not authorize a fallback read", async () => {
  const text = fixture().text
  const f = blobFixture(Buffer.from(text), "not the board")
  for (const [override, code] of [
    [{ type: "dir" }, "unsafe"], [{ path: "wrong.json" }, "unsafe"],
    [{ sha: "../../other" }, "unsafe"], [{ size: -1 }, "unsafe"],
    [{ size: MAX_REMOTE_BYTES + 1 }, "oversize"],
  ] as const) {
    const s = script([...f.steps.slice(0, 2), [file(second), json({ ...f.entry, ...override })]])
    await errorCode(s.transport.read(repo, branch, path, second), code)
    s.done()
  }
})

test("fallback rejects unverified or invalid bytes and keeps transport errors fail-closed", async () => {
  const text = fixture().text
  const f = blobFixture(Buffer.from(text), "not the board")
  for (const [reply, code] of [
    [json({ ...f.stored, sha: first }), "unsafe"],
    [json({ ...f.stored, size: f.stored.size + 1 }), "unsafe"],
    [json({ ...f.stored, encoding: "utf8" }), "unsafe"],
    [json({ ...f.stored, content: "#" + f.stored.content.slice(1) }), "unsafe"],
    [json({ ...f.stored, content: Buffer.from("x".repeat(f.stored.size)).toString("base64") }), "unsafe"],
    [redacted(302, `Location: https://api.github.com/elsewhere\r\n`), "unsafe"],
    [redacted(429, `Retry-After: 5\r\n`), "rate_limit"],
  ] as const) {
    const s = script([...f.steps, [f.blobRoute, reply]])
    await errorCode(s.transport.probeDocument!(repo, branch, path, second), code)
    s.done()
  }
  const invalid = blobFixture(Buffer.from([0xff]), "x")
  const s = script([...invalid.steps, [invalid.blobRoute, json(invalid.stored)]])
  await errorCode(s.transport.read(repo, branch, path, second), "unsafe")
  s.done()
})

test("only the blob envelope gets base64 headroom; the decoded file cap is unchanged", async () => {
  const text = "x".repeat(MAX_REMOTE_BYTES)
  const f = blobFixture(Buffer.from(text), "not the board")
  const reply = json(f.stored)
  const s = script([...f.steps, [f.blobRoute, reply]])
  const result = await s.transport.read(repo, branch, path, second)
  expect(result.blob).toBe(f.sha)
  expect(result.text.length).toBe(MAX_REMOTE_BYTES)
  const normalCap = s.calls[1]!.stdoutCap!
  expect(Buffer.byteLength(reply.stdout)).toBeGreaterThan(normalCap)
  expect(s.calls[3]!.stdoutCap).toBeGreaterThan(Buffer.byteLength(reply.stdout))
  expect(s.calls.slice(0, 3).map((call) => call.stdoutCap)).toEqual([normalCap, normalCap, normalCap])
  s.done()
})

test("stale head before or during mutation surfaces one conflict and never retries or changes the last good snapshot", async () => {
  const { remote, op } = fixture()
  const pending = [op(1, "First", "No overwrite")]
  const scenarios: Step[][] = [
    [[endpoint, metadata()], ["graphql", lookup(second)]],
    [[endpoint, metadata()], ["graphql", lookup(first)], ["graphql", {
      ...json({ errors: [{ type: "STALE_DATA", message: `${fakeBody} ${fakeToken}` }] }), code: 1,
    }]],
  ]
  for (const [index, scenario] of scenarios.entries()) {
    const s = script(scenario)
    await errorCode(publish(s.transport, config, pending, remote), "conflict")
    expect(remote.value.board.cards[0]?.title).toBe("First")
    expect(s.calls).toHaveLength(2 + index)
    s.done()
  }
})

test("accepted mutation with lost reply is detected by exact-commit read-back after restart, with no second write", async () => {
  const { remote, op } = fixture()
  const pending = [op(1, "First", "Accepted"), op(2, "First", "Conflict")]
  let written = ""
  const original = script([[endpoint, metadata()], ["graphql", lookup(first)], ["graphql", (_argv, input) => {
    written = Buffer.from(JSON.parse(input!).variables.input.fileChanges.additions[0].contents, "base64").toString()
    return { code: 124, stdout: fakeBody, stderr: fakeToken }
  }]])
  await errorCode(publish(original.transport, config, pending, remote), "timeout")
  expect(original.calls.filter(({ input }) => input?.includes("createCommitOnBranch"))).toHaveLength(1)
  expect(remote.value.board.cards[0]?.title).toBe("First")
  original.done()
  const restarted = script([[endpoint, metadata()], ...readSteps(second, written)])
  const fetched = await restarted.transport.read(repo, branch, path, second)
  const doc = valid(fetched.text)
  expect(acknowledgement(doc, "replica-a", [...pending, op(3, "Accepted", "Still queued")])).toMatchObject({
    accepted: ["replica-a:1", "replica-a:2"],
    conflicts: [{ opId: "replica-a:2", kept: "Accepted", attempted: "Conflict" }],
  })
  expect(acknowledgement(doc, "replica-b", []).conflicts).toEqual([])
  for (let replay = 0; replay < 2; replay++) {
    expect(await publish(restarted.transport, config, [...pending, ...pending], { value: doc, commit: fetched.commit }))
      .toMatchObject({ nextDocument: doc, applied: [], conflicts: [], head: second, accepted: doc.accepted })
  }
  expect(restarted.calls).toHaveLength(3)
  restarted.done()
})

test("explicit data branch preparation creates only the empty index with no parents and verifies the ref", async () => {
  const tree = "cb6bf8b4626e97185ec20e5e9e81ddfb6bed5550" // Git tree for the fixed clock below
  const target = (name: string, oid: string) => ({ name, prefix: "refs/heads/", target: { __typename: "Commit", oid } })
  const data = target("kanban/data", second)
  const state = (changes: Record<string, unknown> = {}) => lookup(first, {
    viewerPermission: "WRITE", defaultBranchRef: target("main", first), ref: null, ...changes,
  })
  const missing: Step[] = [[endpoint, metadata()], ["graphql", state()]]
  const trees = `repositories/${repo.id}/git/trees`, commits = `repositories/${repo.id}/git/commits`
  const objects: Step[] = [
    [trees, json({ sha: tree }, 201)],
    [commits, json({ sha: second, tree: { sha: tree }, parents: [] }, 201)],
  ]
  const ready = [...missing, ...objects, ...missing]
  const created: Step = ["graphql", json({ data: { createRef: { ref: data } } })]
  const s = script([...ready, created, [endpoint, metadata()], ["graphql", state({ ref: data })]])
  await s.transport.prepareDataBranch!(repo, "main", new AbortController().signal)
  s.done()
  const requests = s.calls.map(({ input }) => input ? JSON.parse(input) : null)
  expect(requests[2]).toEqual({ tree: [{ path: ".kanban/boards/index.json", type: "blob", mode: "100644",
    content: encodeIndex(emptyIndex(now)) }] })
  expect(parseIndex(requests[2].tree[0].content)).toEqual({ value: emptyIndex(now) })
  expect(requests[3]).toEqual({ message: expect.any(String), tree, parents: [] })
  for (const i of [1, 5, 8]) {
    expect(requests[i].query).toStartWith("query")
    expect(requests[i].variables).toEqual({ repo: "R_fixture", ref: "refs/heads/kanban/data" })
  }
  expect(requests[6].query).toContain("createRef(input:")
  expect(requests[6].variables.input).toEqual({ repositoryId: "R_fixture", name: "refs/heads/kanban/data", oid: second })

  const cases: [Step[], GitHubError["code"]][] = [
    [[[endpoint, metadata({ id: 54322 })]], "unsafe"],
    [[[endpoint, metadata({ full_name: "Owner/private-board" })]], "unsafe"],
    [[[endpoint, metadata({ private: false })]], "private"],
    [[[endpoint, metadata({ permissions: {} })]], "auth"],
    [[[endpoint, metadata()], ["graphql", state({ viewerPermission: "READ" })]], "auth"],
    [[[endpoint, metadata()], ["graphql", state({ defaultBranchRef: null })]], "unsafe"],
    [[[endpoint, metadata()], ["graphql", state({ ref: data })]], "conflict"],
    [[[endpoint, metadata()], ["graphql", state({ ref: undefined })]], "conflict"],
    [[...missing, [trees, json({ sha: first }, 201)]], "unsafe"],
    [[...missing, objects[0]!, [commits, json({ sha: second, tree: { sha: tree }, parents: [{ sha: first }] }, 201)]], "unsafe"],
    [[...missing, ...objects, [endpoint, metadata({ default_branch: "kanban/data" })]], "unsafe"],
    [[...missing, ...objects, [endpoint, metadata()], ["graphql", state({ ref: data })]], "conflict"],
    [[...ready, ["graphql", json({ errors: [{ type: "STALE_DATA" }] })]], "conflict"],
    [[...ready, created, [endpoint, metadata()], ["graphql", state()]], "conflict"],
    [[...ready, created, [endpoint, metadata()], ["graphql", state({ ref: target("kanban/data", first) })]], "conflict"],
  ]
  for (const [steps, code] of cases) {
    const f = script(steps)
    await errorCode(f.transport.prepareDataBranch!(repo, "main", new AbortController().signal), code)
    f.done()
  }
  const abort = new AbortController()
  const stopped = script([...ready.slice(0, -1), ["graphql", () => {
    abort.abort()
    return state()
  }]])
  await errorCode(stopped.transport.prepareDataBranch!(repo, "main", abort.signal), "unsafe")
  stopped.done()
  const untouched = script([])
  await errorCode(untouched.transport.prepareDataBranch!(repo, "main", abort.signal), "unsafe")
  await errorCode(untouched.transport.prepareDataBranch!(repo, "kanban/data", new AbortController().signal), "unsafe")
  untouched.done()
})

test("read-only connection reports repository permissions, never attempts a write", async () => {
  for (const [permissions, writeAccess] of [[{ admin: true }, "verified"], [{ maintain: true }, "verified"],
    [{ push: true }, "verified"], [{ pull: true, push: false }, "unverified"], [undefined, "unverified"]] as const) {
    const s = script([[endpoint, metadata({ permissions })], ["user", json({ login: "signed-in" })]])
    expect(await s.transport.check(repo)).toEqual({ connected: true, private: true, account: "signed-in", writeAccess })
    expect(s.calls.every(({ input }) => input === undefined)).toBe(true)
    s.done()
  }
  const s = script([[endpoint, metadata()]])
  expect(await s.transport.repo(repo)).toEqual({ id: "54321", private: true, defaultBranch: "main" })
  s.done()
})

test("access loss, non-private repository, wrong numeric ID and wrong canonical name all prevent publication", async () => {
  const { remote, op } = fixture()
  const cases: [Reply, GitHubError["code"]][] = [
    [redacted(401), "auth"], [redacted(403), "auth"], [redacted(404), "missing"],
    [metadata({ private: false }), "private"], [metadata({ visibility: "internal" }), "private"],
    [metadata({ id: 54322 }), "unsafe"], [metadata({ full_name: "another/private-board" }), "unsafe"],
  ]
  for (const [response, code] of cases) {
    const s = script([[endpoint, response]])
    await errorCode(publish(s.transport, config, [op(1, "First", "Private edit")], remote), code)
    expect(s.calls).toHaveLength(1)
    s.done()
  }
  for (const [override, code] of [[{ isPrivate: false }, "private"], [{ ref: null }, "missing"],
    [{ nameWithOwner: "different/private-board" }, "unsafe"]] as const) {
    const s = script([[endpoint, metadata()], ["graphql", lookup(first, override)]])
    await errorCode(publish(s.transport, config, [op(1, "First", "Private edit")], remote), code)
    s.done()
  }
})

test("redirects fail closed even when gh followed them and returned normal final metadata", async () => {
  const cases = [
    redacted(307, "Location: https://not-github.invalid/\r\n"),
    { ...metadata(), stderr: `* Request to https://api.github.com/${endpoint}\n< HTTP/2.0 301 Moved\n< Location: https://api.github.com/moved\n${fakeToken}` },
    { ...metadata(), stderr: `* Request to https://not-github.invalid/${fakeBody}\n${fakeToken}` },
  ]
  for (const response of cases) {
    const s = script([[endpoint, response]])
    await errorCode(s.transport.repo(repo), "unsafe")
    s.done()
  }
})

test("rate limiting honors retry-after and the later reset, including gh stderr headers", async () => {
  const reset = Date.parse(now) / 1000 + 30
  const cases: [Reply, number][] = [
    [redacted(429, "Retry-After: 12\r\n"), 12_000],
    [redacted(403, "", `gh: HTTP 403\n< x-ratelimit-remaining: 0\n< X-RateLimit-Reset: ${reset}\n< Retry-After: 4`), 30_000],
    [redacted(429, `Retry-After: ${new Date(Date.parse(now) + 40_000).toUTCString()}\r\n`), 40_000],
    [redacted(429), 60_000],
  ]
  for (const [response, delay] of cases) {
    const s = script([[endpoint, response]])
    await errorCode(s.transport.repo(repo), "rate_limit", delay)
    s.done()
  }
})

test("timeouts and runner failures retain only typed, scrubbed errors", async () => {
  const timed = script([[endpoint, { code: 124, stdout: fakeBody, stderr: fakeToken }]])
  await errorCode(timed.transport.head(repo, branch), "timeout")
  timed.done()
  await errorCode(createGitHubTransport(async () => { throw new Error(`${fakeToken} ${fakeBody}`) }).repo(repo), "unknown")
})

test("only a still-accessible repository with a missing ref reports null; a missing file is not an empty board", async () => {
  const absent = script([[endpoint, metadata()], [ref, redacted(404)], [endpoint, metadata()]])
  expect(await absent.transport.head(repo, branch)).toBeNull()
  absent.done()
  const revoked = script([[endpoint, metadata()], [ref, redacted(404)], [endpoint, redacted(404)]])
  await errorCode(revoked.transport.head(repo, branch), "missing")
  revoked.done()
  const missingFile = script([[endpoint, metadata()], [ref, head(first)], [file(first), redacted(404)]])
  await errorCode(missingFile.transport.read(repo, branch, path), "missing")
  missingFile.done()
})

test("rewritten or unprovable history is unsafe; valid extension requires old head as merge base", async () => {
  const compare = `${endpoint}/compare/${first}...${second}?per_page=1`
  for (const [status, sha] of [["diverged", first], ["behind", second], ["ahead", second]]) {
    const s = script([[endpoint, metadata()], [compare, json({ status, merge_base_commit: { sha } })]])
    await errorCode(s.transport.assertDescendant(repo, first, second), "unsafe")
    s.done()
  }
  const s = script([[endpoint, metadata()], [compare, json({ status: "ahead", merge_base_commit: { sha: first } })]])
  await s.transport.assertDescendant(repo, first, first)
  await s.transport.assertDescendant(repo, first, second)
  s.done()
})

test("oversize raw output or blob checksum mismatch is rejected before use", async () => {
  const { text } = fixture()
  const tooBig = script([[endpoint, metadata()], [file(first), { code: 0, stdout: "x".repeat(MAX_REMOTE_BYTES + 1), stderr: "" }]])
  await errorCode(tooBig.transport.read(repo, branch, path, first), "oversize")
  tooBig.done()
  const mismatch = script([[endpoint, metadata()], readSteps(first, text)[0]!,
    [file(first), json({ path, type: "file", size: Buffer.byteLength(text), sha: second })],
    [`${endpoint}/git/blobs/${second}`, json({
      sha: second, size: Buffer.byteLength(text), encoding: "base64", content: Buffer.from(text).toString("base64"),
    })]])
  await errorCode(mismatch.transport.read(repo, branch, path, first), "unsafe")
  mismatch.done()
})

test("an outgoing document over the cap is named oversize, not unsafe", () => {
  const { remote } = fixture()
  const board = structuredClone(remote.value.board)
  board.cards[0]!.description = "x".repeat(MAX_REMOTE_BYTES + 1)
  let error: unknown
  try { encodeRemote(boardId, board, {}, []) } catch (caught) { error = caught }
  expect(error).toBeInstanceOf(GitHubError)
  expect((error as GitHubError).code).toBe("oversize")
})

test("document accepts a board above the old 2 MB ceiling and still refuses past the new limit", () => {
  const { remote } = fixture()
  const text = " ".repeat(3 * 1024 * 1024) + JSON.stringify(remote.value)
  expect(Buffer.byteLength(text)).toBeGreaterThan(2 * 1024 * 1024)
  expect(validateRemote(text, { boardId })).not.toHaveProperty("error")
  expect(validateRemote("é".repeat(MAX_REMOTE_BYTES / 2 + 1), { boardId })).toEqual({ error: "oversize" })
})

test("document rejects corrupt, wrong version/ID, oversized and invalid UTF-8 without echoing payload", () => {
  const { remote } = fixture()
  const tests = [
    [`{${fakeBody} ${fakeToken}`, "corrupt"], [Uint8Array.of(0xff), "corrupt"],
    [JSON.stringify({ ...remote.value, schema: 1 }), "schema"],
    [JSON.stringify({ ...remote.value, schema: 3 }), "schema"],
    [JSON.stringify({ ...remote.value, boardId: "board-foreign" }), "board_id"],
    ["é".repeat(MAX_REMOTE_BYTES / 2 + 1), "oversize"],
  ] as const
  for (const [input, error] of tests) expect(validateRemote(input, { boardId })).toEqual({ error })
})

test("document refuses local fields, unknown activity, nested secrets, local paths and session links", () => {
  const { remote, op } = fixture()
  const cases: ((d: RemoteDocument) => void)[] = [
    (d) => Object.assign(d.board, { notifications: [{ body: fakeBody }] }),
    (d) => Object.assign(d.board.comments[0]!, { sessionID: fakeBody }),
    (d) => Object.assign(d.board.cards[0]!, { sessions: [{ title: fakeBody }] }),
    (d) => { d.board.cards[0]!.description = "/home/fixture/file.txt" },
    (d) => { d.board.cards[0]!.description = "file:///X:/private/file.txt" },
    (d) => { d.board.cards[0]!.description = "ses_example_private" },
    (d) => { d.board.cards[0]!.description = fakeToken },
    (d) => { d.board.activity[0]!.payload.extra = fakeBody },
    (d) => { d.conflicts.push({ ...makeConflict(op(1, "a", "b")), attempted: { transcript: fakeBody } }) },
    (d) => { d.conflicts.push({ ...makeConflict(op(1, "a", "b")), kept: { note: fakeToken } }) },
  ]
  for (const change of cases) {
    const doc = structuredClone(remote.value)
    change(doc)
    expect(validateRemote(JSON.stringify(doc), { boardId })).toEqual({ error: "unsafe" })
  }
  const withEmptyNotifications = structuredClone(remote.value)
  Object.assign(withEmptyNotifications.board, { notifications: [] })
  expect(valid(JSON.stringify(withEmptyNotifications))).toEqual(remote.value)
})

test("document fails closed on encoded paths in board text and either conflict label", () => {
  const { remote, op } = fixture()
  for (const text of ["https://example.invalid/?file=%2Froot%2Fprivate.txt", "%2Fhome%2Ffixture%2Fp.txt",
    "C%3A%5CUsers%5Cfixture%5Csecret", "https://example.invalid/?file=%252Froot%252Fprivate",
    "%25%32%46Users%2FFixture%2Fprivate.md", "%25252Fhome%25252Ffixture%25252Fprivate.md",
    "https://example.invalid/files/%252Fhome%252Ffixture%252Fprivate.md"]) {
    for (const field of ["description", "actor", "reason"] as const) {
      const doc = structuredClone(remote.value)
      if (field === "description") doc.board.cards[0]!.description = text
      else doc.conflicts.push({ ...makeConflict(op(1, "a", "b")), [field]: text })
      expect(validateRemote(JSON.stringify(doc), { boardId })).toEqual({ error: "unsafe" })
    }
  }
})

test("document rejects duplicate entities, broken links, and parent cycles", () => {
  const { remote } = fixture()
  const cases: ((d: RemoteDocument) => void)[] = [
    (d) => { d.board.cards.push(d.board.cards[0]!) },
    (d) => { d.board.links.splice(0, 1) },
    (d) => { d.board.links[0]!.type = "relates_to" },
    (d) => { d.board.cards[0]!.parentId = d.board.cards[1]!.id; d.board.cards[1]!.parentId = d.board.cards[0]!.id },
    (d) => { d.board.comments[0]!.parentId = d.board.comments[0]!.id },
  ]
  for (const change of cases) {
    const doc = structuredClone(remote.value)
    change(doc)
    expect(validateRemote(JSON.stringify(doc), { boardId })).toEqual({ error: "unsafe" })
  }
})

test("canonical bytes, board fingerprint and receipt key order are stable without reordering columns", () => {
  const { board } = fixture()
  const alternate = { ...board, cards: [...board.cards].reverse(), links: [...board.links].reverse(), activity: [...board.activity].reverse() }
  const one = { ids: ["replica-a:1"] }, two = { ids: ["replica-b:2"] }
  const a = encodeRemote(boardId, board, { "replica-b": two, "replica-a": one }, [])
  const b = encodeRemote(boardId, alternate, { "replica-a": one, "replica-b": two }, [])
  expect(a).toBe(b)
  expect(fingerprint(valid(a))).toBe(fingerprint(valid(b)))
  expect(fingerprint(valid(a).board)).toBe(fingerprint(board))
  expect(encodeRemote(boardId, { ...board, columns: [...board.columns].reverse() }, { "replica-a": one, "replica-b": two }, []))
    .not.toBe(a)
})

function makeConflict(op: PendingOp): Conflict {
  return { id: `conflict:${op.id}`, opId: op.id, entity: { kind: "card", id: op.entityId },
    field: "title", kept: "First", attempted: "Alternate", reason: "Changed.", actor: op.actor, createdAt: op.createdAt }
}

test("publishes exact IDs for applied and conflicted ops; new conflicts survive read-back", async () => {
  const { remote, op } = fixture()
  const queue = Array.from({ length: 104 }, (_, i) => op(i + 1, i ? "Stale" : "First", i ? `Attempt ${i}` : "Accepted"))
  await errorCode(publish(script([]).transport, config, queue, remote), "unsafe")
  const older = queue.splice(0, 3).map((p) => makeConflict({ ...p, id: p.id.replace("replica-a", "replica-b") }))
  const prior = { ...remote, value: { ...remote.value, conflicts: older } }
  const s = script([[endpoint, metadata()], ["graphql", lookup(first)], ["graphql", success]])
  queue[0] = op(4, "First", "Accepted")
  let outgoing = ""
  const result = await publish({ commit: async (repo, request) => {
    if (request.text === undefined) throw new Error("Expected a single board document")
    outgoing = request.text
    return s.transport.commit(repo, request)
  } }, config, [...queue].reverse().concat(queue[0]!), prior)
  expect(result.nextDocument).toEqual(valid(outgoing))
  expect(result.nextDocument.accepted).toEqual({ "replica-a": { ids: queue.map((p) => p.id) } })
  expect(result.nextDocument.board.cards[0]?.title).toBe("Accepted")
  expect(result.applied).toEqual(["replica-a:4"])
  expect(result.conflicts).toHaveLength(100)
  expect(result.nextDocument.conflicts).toHaveLength(100)
  expect(result.nextDocument.conflicts[0]?.opId).toBe("replica-a:5")
  expect(result.nextDocument.conflicts.at(-1)?.opId).toBe("replica-a:104")
  const ack = acknowledgement(result.nextDocument, "replica-a", [...queue, op(105, "", "")])
  expect(ack.accepted).toEqual(queue.map((p) => p.id))
  expect(ack.conflicts).toEqual(result.nextDocument.conflicts)
  s.done()
})

test("foreign IDs, mismatched board, and unsafe outgoing documents never call GitHub", async () => {
  const { remote, op } = fixture()
  const s = script([])
  for (const q of [[{ ...op(1, "First", "Other"), id: "replica-b:1" }],
    [op(1, "First", fakeToken)], [op(1, "First", "First value"), op(1, "First", "Different value")]]) {
    await errorCode(publish(s.transport, config, q, remote), "unsafe")
  }
  await errorCode(publish(s.transport, { ...config, boardId: "board-foreign" }, [op(1, "First", "Other")], remote), "unsafe")
  await errorCode(s.transport.commit(repo, { branch, expectedHead: first, path, text: fakeBody, message: fakeToken }), "unsafe")
  await errorCode(s.transport.commit(repo, { branch, expectedHead: first, path: ".github/workflows/run.yml",
    text: JSON.stringify(remote.value), message: "Update board" }), "unsafe")
  expect(s.calls).toHaveLength(0)
  s.done()
})

test("after 501 publishes read-back keeps the other sequence-1 token pending and publishes it exactly once", async () => {
  const { remote, op } = fixture()
  const winner = { ...op(1, "First", "Winner"), id: "replica-a:1:winner-token" }
  const loser = { ...op(1, "First", "Loser"), id: "replica-a:1:loser-token" }
  let commits = 0
  const transport = { async commit() {
    return { head: (++commits).toString(16).padStart(40, "0") }
  } }
  const won = await publish(transport, config, [winner], remote)
  let latest = won
  for (let seq = 2; seq <= 501; seq++) {
    latest = await publish(transport, config, [op(seq, "Winner", "Winner")], { value: latest.nextDocument, commit: latest.head })
  }
  expect(commits).toBe(501)
  expect(acknowledgement(latest.nextDocument, "replica-a", [winner, loser]).accepted).toEqual([winner.id])
  const retried = await publish(transport, config, [loser], { value: latest.nextDocument, commit: latest.head })
  expect(retried.nextDocument.board.cards[0]?.title).toBe("Winner")
  expect(acknowledgement(retried.nextDocument, "replica-a", [loser])).toMatchObject({
    accepted: [loser.id], conflicts: [{ opId: loser.id, attempted: "Loser" }],
  })
  expect((await publish(transport, config, [loser], { value: retried.nextDocument, commit: retried.head })).head).toBe(retried.head)
  expect(commits).toBe(502)
})

test("the 2,000th receipt is retained and the next publish refuses without compaction", async () => {
  const { remote, op } = fixture()
  const id = (seq: number) => `replica-a:${seq}:accepted-token`
  const recent = { ids: Array.from({ length: 1_999 }, (_, i) => id(i + 1)) }
  const original = { ...remote, value: { ...remote.value, accepted: { "replica-a": recent } } }
  let commits = 0
  const transport = { async commit() { commits++; return { head: second } } }
  const result = await publish(transport, config, [{ ...op(2_000, "First", "Accepted"), id: id(2_000) }], original)
  const receipt = result.nextDocument.accepted["replica-a"]!
  expect(receipt).toEqual({ ids: [...recent.ids, id(2_000)] })
  const old = { ...op(1, "", ""), id: id(1) }
  const other = { ...op(3, "", ""), id: "replica-a:3:another-token" }
  expect(acknowledgement(result.nextDocument, "replica-a", [old, other]).accepted).toEqual([old.id])
  await errorCode(publish(transport, config, [{ ...op(2_001, "Accepted", "Pending"), id: id(2_001) }],
    { value: result.nextDocument, commit: second }), "receipt_window_full")
  expect(commits).toBe(1)
  expect(validateRemote(JSON.stringify({ ...original.value, accepted: { "replica-a": { ...recent, floor: 0 } } }), { boardId }))
    .toEqual({ error: "schema" })
})

test("a multi-file commit puts every addition in one atomic mutation and refuses a malformed set", async () => {
  const index = JSON.stringify({ schema: 2, updatedAt: now, projects: [], archived: [], retired: [] })
  const boardFile = JSON.stringify({ schema: 2, projectId: "project-a", projectName: "Alpha", version: 1,
    updatedAt: now, boardId, board: valid(encodeRemote(boardId, projectBoard(emptyBoard()).board, {}, [], now)).board,
    accepted: {}, conflicts: [] })
  const s = script([[endpoint, metadata()], ["graphql", lookup(first)], ["graphql", (argv, input) => {
    expect(argv).toContain("POST")
    const request = JSON.parse(input!)
    expect(request.variables.input.fileChanges.additions.map((addition: { path: string }) => addition.path))
      .toEqual(["boards/index.json", "boards/alpha.json"])
    const decoded = request.variables.input.fileChanges.additions.map((addition: { contents: string }) =>
      JSON.parse(Buffer.from(addition.contents, "base64").toString()))
    expect(decoded[0]).toEqual(JSON.parse(index))
    expect(decoded[1]).toEqual(JSON.parse(boardFile))
    return success
  }]])
  const result = await s.transport.commit(repo, { branch, expectedHead: first, message: "Create board",
    files: [{ path: "boards/index.json", text: index }, { path: "boards/alpha.json", text: boardFile }] })
  expect(result).toEqual({ head: second })
  s.done()
  for (const files of [
    [{ path: "boards/index.json", text: index }, { path: "boards/index.json", text: index }],
    [{ path: "../escape.json", text: index }],
    [{ path: "boards/alpha.json", text: "not json" }],
    [],
  ]) {
    await errorCode(script([]).transport.commit(repo, { branch, expectedHead: first, message: "Bad", files }), "unsafe")
  }
})

test("a directory listing is read at an exact commit and only files and directories cross it", async () => {
  const listing = `${endpoint}/contents/boards?ref=${first}`
  const s = script([["repos/owner/private-board", metadata()], [listing, json([
    { type: "file", path: "boards/index.json", size: 4, sha: "a" },
    { type: "dir", path: "boards/archive", size: 0, sha: "b" },
    { type: "file", path: "boards/alpha.json", size: 4, sha: "c" },
    { type: "symlink", path: "boards/link.json", size: 0, sha: "d" },
  ])]])
  expect(await s.transport.list!(repo, branch, "boards", first)).toEqual({ commit: first, entries: [
    { path: "boards/index.json", type: "file" },
    { path: "boards/archive", type: "dir" },
    { path: "boards/alpha.json", type: "file" },
  ] })
  s.done()

  // A missing directory is an empty listing; a malformed one is unsafe.
  const missing = script([["repos/owner/private-board", metadata()], [listing, json({ message: "Not Found" }, 404)]])
  expect(await missing.transport.list!(repo, branch, "boards", first)).toEqual({ entries: [], commit: first })
  missing.done()
  const malformed = script([["repos/owner/private-board", metadata()], [listing, json({ not: "an array" })]])
  await errorCode(malformed.transport.list!(repo, branch, "boards", first), "unsafe")
  malformed.done()
  const nested = script([["repos/owner/private-board", metadata()], [listing, json([
    { type: "file", path: "boards/deep/alpha.json", size: 4, sha: "a" },
  ])]])
  await errorCode(nested.transport.list!(repo, branch, "boards", first), "unsafe")
  nested.done()
})
