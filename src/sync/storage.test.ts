import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { addComment, BoardError, createCard, editComment, toggleReaction, updateCard, type Env } from "../board"
import { emptyBoard } from "../model"
import { moveCard } from "../board"
import { serverHooks } from "../hooks-server"
import { starters } from "../hooks-starters"
import { workerStore } from "./worker"
import { boardProjectKey, serverBoard } from "../server-board"
import { acknowledge, addConflicts, applyRemote, BoardConflict, MissingReplicaIdentity, preparePublish, read, readConfig, reconcileBinding, resolveConflict, setConfig as saveConfig,
  write, type ServerStore, type StoredBoard } from "../server-store"
import { applyOps, diffBoards, type PendingOp } from "./changes"
import { bindingKey, SYNC_INTERVALS, validateConfig, type SyncConfig } from "./config"
import { acknowledgement as githubAcknowledgement, encodeRemote, publish, validateRemote } from "./github"
import { projectBoard } from "./projection"
import type { IdentityStore, ReplicaIdentity } from "./identity"

const date = "2026-11-27T11:00:00.000Z"
const env = (actor = "Author"): Env => {
  let seq = 0
  return { actor, now: () => date, id: () => `${actor}-${++seq}` }
}
const project = "host-project"
const config: SyncConfig = {
  version: 1, boardId: "board-opaque", repo: { id: "R_fixture", nameWithOwner: "owner/board-fixture" },
  branch: "main", path: "board.json", intervalMs: 30000, paused: false, mode: "join", replica: { id: "replica-a", name: "Replica A" },
}
const installations = new WeakMap<ServerStore, IdentityStore>()
const setConfig = (...[store, key, input, setup]: Parameters<typeof saveConfig>) =>
  saveConfig(store, key, input, setup, installations.get(store)!)
const storage = () => {
  const disk = new Map<string, string>()
  let identity: ReplicaIdentity | undefined
  let sets = 0
  let crash = false
  const reopen = () => {
    const store = {
      async get(key: string) { return disk.has(key) ? JSON.parse(disk.get(key)!) : undefined },
      async set(key: string, value: unknown) {
        sets++
        disk.set(key, JSON.stringify(value))
        if (crash) { crash = false; throw new Error("Interrupted after storage acknowledgment") }
      },
    }
    installations.set(store, async ({ legacyId, boundId, name, used }) => {
      if (identity && (identity.replicaId === boundId || !used.has(identity.replicaId))) return identity
      return identity = { version: 1, replicaId: legacyId && !used.has(legacyId) ? legacyId : randomUUID(), name, createdAt: date }
    })
    return store
  }
  return { store: reopen(), reopen, count: () => sets, crashOnce: () => { crash = true }, clearIdentity: () => { identity = undefined } }
}
const load = async (store: ServerStore, key = project) => (await read(store, key))!

test("persistent first join seeds removable starters without an agent host", async () => {
  const { store } = storage()
  const hooks = serverHooks(store, project, async () => {})
  const worker = workerStore(store, project, installations.get(store), { enqueue: hooks.enqueue })
  await worker.setConfig(config, { expectedVersion: 0, join: {
    head: "first", accepted: {}, board: projectBoard(createCard(emptyBoard(), { title: "Joined" }, env()).board).board,
  } })
  expect((await hooks.settings()).hooks.map(h => h.id)).toEqual(["review-gate", "memory", "docs", "tidy"])
})

for (const path of ["reapply", "remote", "pull"]) for (const crash of [false, true])
test(`sync Review dispatch once: ${path}${crash ? " after interruption" : ""}`, async () => {
  const { store, reopen, crashOnce } = storage()
  const calls: string[] = []
  const open = () => serverHooks(reopen(), project, async () => {}, {
    allowed: async (_, source) => source === "ses_local", hourlyLimit: 12,
    send: async (agent, _text, _linked, bind) => {
      const receipt = { sessionID: "ses_review", messageID: "msg_review" }
      await bind?.(receipt)
      calls.push(agent)
      return receipt
    },
  })
  const hooks = open()
  async function commit(run: () => Promise<unknown>) {
    if (!crash) return run()
    crashOnce()
    await expect(run()).rejects.toThrow("Interrupted after storage acknowledgment")
    const saved = await load(reopen())
    expect(saved.board.cards[0]!.columnId).toBe("review")
    expect(saved.hookQueue?.filter(job => job.hookId === "review-gate")).toHaveLength(1)
    expect(calls).toEqual([])
    await open().tick(Date.now())
  }
  const { board, card } = createCard(emptyBoard(), { title: "Change" }, env())
  const initial = addComment(board, card.id, "Changed src/example.ts", env("Dev"), null, "delivery", "ses_local").board
  await write(store, project, initial, 0)
  await hooks.configure(starters(), 0, ["starter"])
  const binding = bindingKey(await setConfig(store, project, config))
  const base = projectBoard(initial).board
  const worker = workerStore(store, project, installations.get(store), hooks)
  await worker.applyRemote({ binding, expectedHead: null, head: "seed", board: base })
  const review = moveCard(initial, card.id, "review", undefined, env("Local"))
  if (path === "pull") {
    const request = { expectedHead: "seed", head: "pulled", board: projectBoard(review).board, accepted: {}, conflicts: [] }
    await commit(() => worker.reconcile(config, request))
    await worker.reconcile(config, { ...request, expectedHead: "pulled" })
  } else if (path === "remote") {
    const request = { binding, expectedHead: "seed", head: "next", board: projectBoard(review).board }
    await commit(() => worker.applyRemote(request))
    await worker.applyRemote(request)
  } else {
    await write(store, project, review, (await load(store)).version, date)
    const other = projectBoard(moveCard(initial, card.id, "in_progress", undefined, env("Other"))).board
    const winner = applyOps(base, [...append(diffBoards(base, other)), ...(await load(store)).sync!.pending])
    await worker.applyRemote({ binding, expectedHead: "seed", head: "next", board: winner.board,
      conflicts: winner.conflicts, opIds: [...winner.applied, ...winner.conflicts.map(c => c.opId)] })
    const current = await load(store)
    expect(current.sync!.conflicts).toHaveLength(1)
    expect(calls).toEqual([])
    const panel = serverBoard(store, async () => {}, undefined, hooks)
    await commit(() => panel.mutate({ projectID: project, actor: "Owner" }, { kind: "resolveSyncConflict",
      id: current.sync!.conflicts[0]!.id, action: "reapply" }, current.version))
  }
  expect((await load(store)).board.cards[0]!.columnId).toBe("review")
  expect(calls).toEqual(["Reviewer"])
  await hooks.committed(project)
  expect(calls).toEqual(["Reviewer"])
  expect((await load(store)).hookQueue ?? []).toEqual([])
})
const append = (ops: ReturnType<typeof diffBoards>, actor = "replica-b"): PendingOp[] => ops.map((op, i) =>
  ({ ...op, id: `${actor}:${i + 1}`, seq: i + 1, actor, createdAt: date }))
const opId = (replica: string, seq: number) => expect.stringMatching(new RegExp(`^${replica}:${seq}:[a-z0-9-]{8,}$`))

test("atomic board plus sequenced queue survives interruption after the store accepts the write", async () => {
  const { store, reopen, crashOnce, count } = storage()
  const saved = await setConfig(store, project, config)
  const binding = bindingKey(saved)
  const initial = await load(store)
  const { board, card } = createCard(initial.board, { title: "Exactly once" }, env())
  crashOnce()
  await expect(write(store, project, board, initial.version, date)).rejects.toThrow("Interrupted after storage acknowledgment")
  const restarted = reopen()
  const recovered = await load(restarted)
  expect(recovered.board.cards.map((c) => c.id)).toEqual([card.id])
  expect(recovered.sync?.pending.map((o) => [o.id, o.seq, o.kind])).toEqual([
    [opId(saved.replica.id, 1), 1, "card.create"], [opId(saved.replica.id, 2), 2, "activity.append"],
  ])
  await expect(write(restarted, project, board, initial.version)).rejects.toBeInstanceOf(BoardConflict)
  await write(restarted, project, board, recovered.version)
  expect(count()).toBe(2)
  const ack = { binding, expectedHead: null, head: "commit-accepted" }
  const ids = recovered.sync!.pending.map((o) => o.id)
  crashOnce()
  await expect(acknowledge(restarted, project, ids, ack)).rejects.toThrow("Interrupted after storage acknowledgment")
  const afterAck = await load(reopen())
  expect(afterAck.sync?.pending).toEqual([])
  expect(afterAck.sync?.receipt.opIds).toEqual(ids)
  expect(afterAck.version).toBe(recovered.version)
  await acknowledge(reopen(), project, ids, ack)
  expect(count()).toBe(3)
})

test("host project binding is shared by worktrees, isolated across stores and never inferred from project name", async () => {
  const primary = storage(), otherServer = storage()
  const a = boardProjectKey(project, "W:/first/documents"),
    b = boardProjectKey(project, "W:/elsewhere/worktree"),
    unrelated = boardProjectKey("host-other-project", "W:/first/documents")
  const saved = await setConfig(primary.store, a, config)
  const binding = bindingKey(saved)
  expect(await readConfig(primary.store, b)).toEqual(saved)
  expect(await readConfig(primary.store, unrelated)).toBeUndefined()
  expect(await readConfig(otherServer.store, b)).toBeUndefined()
  const board = createCard(emptyBoard(), { title: "Local only" }, env()).board
  for (const [store, key] of [[primary.store, unrelated], [otherServer.store, b]] as const) {
    const result = await write(store, key, board, 0)
    expect(result.sync).toBeUndefined()
    expect(await applyRemote(store, key, { binding, expectedHead: null, head: "never", board: projectBoard(emptyBoard()).board })).toBeUndefined()
    expect(await acknowledge(store, key, [], { binding, expectedHead: null, head: "never" })).toBe(false)
  }
  expect(primary.count()).toBe(2)
  expect(otherServer.count()).toBe(1)
  const join = { ...config, replica: { id: "replica-b", name: "Replica B" } }
  const old = await load(otherServer.store, b)
  const snapshot = { head: "seed", board: projectBoard(emptyBoard()).board, accepted: {} }
  await expect(setConfig(otherServer.store, b, join, { expectedVersion: old.version - 1, join: snapshot })).rejects.toBeInstanceOf(BoardConflict)
  await setConfig(otherServer.store, b, join, { expectedVersion: old.version, join: snapshot })
  const joined = await load(otherServer.store, b)
  expect(joined.sync?.pending).toEqual([])
  expect(joined.sync?.setupBackup).toEqual({ doc: old.doc, version: old.version })
  expect(joined.board.cards).toEqual([])
})

test("independent empty-history joins with the same settings publish both first edits without replay loss", async () => {
  const a = storage(), b = storage()
  const seed = "a".repeat(40), first = "b".repeat(40), second = "c".repeat(40)
  const doc = validateRemote(encodeRemote(config.boardId, projectBoard(emptyBoard()).board, {}, [], date), config)
  if ("error" in doc) throw new Error("Invalid test fixture")
  const setup = { expectedVersion: 0, join: { head: seed, ...doc.value } }
  const [left, right] = await Promise.all([
    setConfig(a.store, project, structuredClone(config), setup),
    setConfig(b.store, project, structuredClone(config), setup),
  ])
  expect((await readConfig(a.reopen(), project))?.replica).toEqual(left.replica)
  expect((await readConfig(b.reopen(), project))?.replica).toEqual(right.replica)
  const queues = await Promise.all(([[a.reopen(), left, "Left"], [b.reopen(), right, "Right"]] as const).map(async ([store, bound, title]) => {
    const before = await load(store)
    await write(store, project, createCard(before.board, { title }, env(title)).board, before.version, date)
    return preparePublish(store, project, bindingKey(bound), seed)
  }))
  const one = await publish({ async commit() { return { head: first } } }, left, queues[0]!, { value: doc.value, commit: seed })
  const two = await publish({ async commit() { return { head: second } } }, right, queues[1]!, { value: one.nextDocument, commit: first })
  expect(two.nextDocument.board.cards.map((card) => card.title).sort()).toEqual(["Left", "Right"])
  expect(left.replica.id).not.toBe(right.replica.id)
  expect(queues.map((q) => q[0]?.id)).toEqual([opId(left.replica.id, 1), opId(right.replica.id, 1)])
  for (const [store, bound] of [[a.reopen(), left], [b.reopen(), right]] as const) {
    await applyRemote(store, project, { ...two.nextDocument, binding: bindingKey(bound), expectedHead: seed, head: second })
    const final = await load(store)
    expect(final.sync?.pending).toEqual([])
    expect(projectBoard(final.board).fingerprint).toBe(projectBoard(two.nextDocument.board).fingerprint)
  }
})

test("join ignores a settings ID already used in shared history and publishes with a fresh copy ID", async () => {
  const original = storage(), fresh = storage()
  const seed = "a".repeat(40), first = "b".repeat(40), second = "c".repeat(40)
  const base = projectBoard(emptyBoard()).board
  const doc = validateRemote(encodeRemote(config.boardId, base, {}, [], date), config)
  if ("error" in doc) throw new Error("Invalid test fixture")
  const saved = await setConfig(original.store, project, config, { expectedVersion: 0, join: { head: seed, ...doc.value } })
  const binding = bindingKey(saved)
  const before = await load(original.store)
  await write(original.store, project, createCard(before.board, { title: "First shared card" }, env("First")).board, before.version, date)
  const accepted = await publish({ async commit() { return { head: first } } }, saved,
    await preparePublish(original.store, project, binding, seed), { value: doc.value, commit: seed })
  const snapshot = { head: first, ...accepted.nextDocument, opIds: accepted.applied }
  const other = await setConfig(fresh.store, project, saved, { expectedVersion: 0, join: snapshot })
  const otherBinding = bindingKey(other)
  expect(other.replica.id).not.toBe(saved.replica.id)
  const joined = await load(fresh.store)
  expect(joined.sync?.nextSeq).toBe(1)
  await write(fresh.store, project, createCard(joined.board, { title: "New local edit" }, env("Fresh")).board, joined.version, date)
  const pending = await preparePublish(fresh.store, project, otherBinding, first)
  expect(pending[0]!.seq).toBe(1)
  expect(pending[0]!.id).toMatch(new RegExp(`^${other.replica.id}:1:[a-z0-9-]{8,}$`))
  const published = await publish({ async commit() { return { head: second } } }, other, pending,
    { value: accepted.nextDocument, commit: first })
  expect(githubAcknowledgement(published.nextDocument, other.replica.id, pending).accepted).toEqual(pending.map((op) => op.id))
  await applyRemote(fresh.store, project, { ...published.nextDocument, head: second, expectedHead: first, binding: otherBinding })
  const final = await load(fresh.store)
  expect(final.sync?.pending).toEqual([])
  expect(final.sync?.receipt.opIds).toContain(pending[0]!.id)
  expect(final.board.cards.map((card) => card.title).sort()).toEqual(["First shared card", "New local edit"])
})

test("strict config refuses unsupported versions, intervals, target syntax and binding changes", async () => {
  const { store, count } = storage()
  for (const patch of [
    { version: 2 }, { intervalMs: 20000 }, { boardId: " " }, { boardId: "bad/id" }, { branch: " " }, { branch: "main..old" },
    { path: "" }, { path: "../board.json" }, { path: ".git/config" }, { paused: "false" },
    { repo: { id: "", nameWithOwner: "owner/board" } }, { repo: { ...config.repo, nameWithOwner: "https://host/o/r" } },
    { replica: { ...config.replica, secret: "not part of config" } },
  ]) await expect(setConfig(store, project, { ...config, ...patch })).rejects.toThrow("Invalid Kanban sync configuration.")
  expect(count()).toBe(0)
  for (const intervalMs of SYNC_INTERVALS) expect(validateConfig({ ...config, intervalMs }).intervalMs).toBe(intervalMs)
  const saved = await setConfig(store, project, config)
  expect(saved.replica.id).toMatch(/^[a-f0-9-]{36}$/)
  expect(saved.replica.id).not.toBe(config.replica.id)
  await expect(setConfig(store, project, { ...config, branch: "different" })).rejects.toThrow("different binding")
  const before = await load(store)
  await setConfig(store, project, { ...config, paused: true, intervalMs: 15000, replica: { id: "ignored", name: "New display name" } })
  expect((await load(store)).version).toBe(before.version)
  expect(await readConfig(store, project)).toMatchObject({
    paused: true, intervalMs: 15000, replica: { id: saved.replica.id, name: "New display name" },
  })
})

test("rebinding a legacy record fills a missing copy ID without losing pending edits or reissuing a reserved ID", async () => {
  for (const reserved of [false, true]) {
    const { store, reopen, clearIdentity } = storage()
    const saved = await setConfig(store, project, config)
    const before = await load(store)
    const edit = createCard(before.board, { title: "Queued before migration" }, env()).board
    const written = await write(store, project, edit, before.version, date)
    if (reserved) await preparePublish(store, project, bindingKey(saved), null)
    const legacy = (await store.get(`board.${project}`)) as StoredBoard
    clearIdentity()
    delete legacy.sync!.installIdentity
    delete legacy.sync!.config!.replica.id
    await store.set(`board.${project}`, legacy)
    await expect(readConfig(reopen(), project)).rejects.toBeInstanceOf(MissingReplicaIdentity)
    await expect(preparePublish(reopen(), project, bindingKey(saved), null)).rejects.toThrow("missing its copy ID")
    if (!reserved) {
      await expect(setConfig(reopen(), project, config)).rejects.toThrow("could not verify")
      expect(await store.get(`board.${project}`)).toEqual(legacy)
    }
    const restored = reopen()
    const { config: migrated } = await reconcileBinding(restored, project, config, {
      head: "verified", expectedHead: null, board: projectBoard(emptyBoard()).board, accepted: {}, conflicts: [],
    }, undefined, installations.get(restored))
    expect(migrated.replica.id === saved.replica.id).toBe(reserved)
    const after = await load(reopen())
    expect(after.doc).toBe(written.doc)
    expect(after.version).toBe(written.version)
    expect(after.sync?.pending).toEqual(legacy.sync!.pending.map((op) => ({
      ...op, id: reserved ? op.id : opId(migrated.replica.id, op.seq),
    })))
    expect(after.sync?.nextSeq).toBe(3)
    expect(await readConfig(reopen(), project)).toEqual(migrated)
  }
})

test("a bound copy starts its next edit just after its own saved checkpoint", async () => {
  const { store } = storage()
  const saved = await setConfig(store, project, { ...config, replica: { name: "Same name" } })
  const legacy = (await store.get(`board.${project}`)) as StoredBoard
  legacy.sync!.checkpoints = { [saved.replica.id]: 4, "replica-other": 99 }
  await store.set(`board.${project}`, legacy)
  const before = await load(store)
  const next = await write(store, project, createCard(before.board, { title: "New edit" }, env()).board, before.version, date)
  expect(next.sync?.pending[0]).toMatchObject({ id: opId(saved.replica.id, 5), seq: 5, actor: "Same name" })
})

test("in-flight local edits survive atomic remote acknowledgment, no echo and no no-op revision bump", async () => {
  const { store, count } = storage()
  const saved = await setConfig(store, project, config)
  const binding = bindingKey(saved)
  const base = projectBoard(emptyBoard()).board
  const seed = "a".repeat(40), published = "b".repeat(40)
  await applyRemote(store, project, { binding, expectedHead: null, head: seed, board: base })
  const initial = await load(store)
  const { board: first, card } = createCard(initial.board, { title: "Before request" }, env())
  await write(store, project, first, initial.version, date)
  const sent = (await load(store)).sync!.pending
  const doc = validateRemote(encodeRemote(config.boardId, base, {}, [], date), config)
  if ("error" in doc) throw new Error("Invalid test fixture")
  const response = await publish({ async commit(_repo, request) {
    expect(request.expectedHead).toBe(seed)
    const during = await load(store)
    await write(store, project, updateCard(during.board, card.id, { description: "During request" }, env()), during.version, date)
    return { head: published }
  } }, saved, sent, { value: doc.value, commit: seed })
  const afterLocal = await load(store)
  const { accepted, conflicts } = githubAcknowledgement(response.nextDocument, saved.replica.id, afterLocal.sync!.pending)
  const reconciled = await applyRemote(store, project, {
    binding, expectedHead: seed, head: response.head, board: response.nextDocument.board, opIds: accepted, conflicts,
  })
  expect(reconciled).toMatchObject({ changed: false, version: afterLocal.version })
  const remaining = (await load(store)).sync!.pending
  expect(remaining.map((o) => o.id)).toEqual([opId(saved.replica.id, 3), opId(saved.replica.id, 4)])
  expect((await load(store)).board.cards[0]?.description).toBe("During request")
  const writes = count()
  const duplicate = await applyRemote(store, project, { binding, expectedHead: seed, head: published, board: response.nextDocument.board })
  expect(duplicate?.version).toBe(afterLocal.version)
  expect(count()).toBe(writes)
  await expect(applyRemote(store, project, { binding, expectedHead: seed, head: "stale-fork", board: base }))
    .rejects.toBeInstanceOf(BoardConflict)
  await applyRemote(store, project, { binding, expectedHead: published, head: "second-push", ops: [...sent, ...remaining] })
  const final = await load(store)
  expect(final.sync?.pending).toEqual([])
  expect(final.version).toBe(afterLocal.version)
  expect(final.sync?.receipt.opIds).toEqual([...sent, ...remaining].map((op) => op.id))
})

test("confirmed conflicts are deduplicated and reapply requires the current revision and creates new IDs", async () => {
  const { store } = storage()
  const { board, card } = createCard(emptyBoard(), { title: "Initial" }, env())
  await write(store, project, board, 0)
  const saved = await setConfig(store, project, config)
  const binding = bindingKey(saved)
  const base = projectBoard(board).board
  await applyRemote(store, project, { binding, expectedHead: null, head: "seed", board: base })
  const before = await load(store)
  await write(store, project, updateCard(before.board, card.id, { title: "Attempt" }, env("Local")), before.version, date)
  const pending = (await load(store)).sync!.pending
  const remote = projectBoard(updateCard(board, card.id, { title: "Accepted" }, env("Remote"))).board
  const winner = applyOps(base, [...append(diffBoards(base, remote)), ...pending])
  expect(winner.conflicts).toHaveLength(1)
  const receiptIds = [...winner.applied, ...winner.conflicts.map((c) => c.opId)]
  await applyRemote(store, project, { binding, expectedHead: "seed", head: "confirmed", board: winner.board, opIds: receiptIds, conflicts: winner.conflicts })
  await addConflicts(store, project, binding, winner.conflicts)
  const conflict = (await load(store)).sync!.conflicts[0]!
  expect(conflict).toMatchObject({ kept: "Accepted", attempted: "Attempt", actor: "Replica A" })
  const current = await load(store)
  expect(current.sync?.conflicts).toHaveLength(1)
  expect(current.sync?.pending).toEqual([])
  await expect(resolveConflict(store, project, { binding, id: conflict.id, expectedVersion: current.version - 1, action: "reapply" }))
    .rejects.toBeInstanceOf(BoardConflict)
  await resolveConflict(store, project, { binding, id: conflict.id, expectedVersion: current.version, action: "reapply", createdAt: date })
  const resolved = await load(store)
  expect(resolved.board.cards[0]?.title).toBe("Attempt")
  expect(resolved.sync?.conflicts).toEqual([])
  expect(resolved.sync?.pending.map((o) => o.id)).toEqual([opId(saved.replica.id, 3)])
  await addConflicts(store, project, binding, winner.conflicts)
  expect((await load(store)).sync?.conflicts).toEqual([])
})

test("two stores converge on the same fingerprint and conflict IDs after a lost response and an op replay", async () => {
  const a = storage(), b = storage()
  const other = { ...config, replica: { id: "replica-b", name: "Replica B" } }
  const { board, card } = createCard(emptyBoard(), { title: "Shared" }, env())
  const snapshot = { head: "seed", board: projectBoard(board).board, accepted: {} }
  const binding = bindingKey(await setConfig(a.store, project, config, { expectedVersion: 0, join: snapshot }))
  const saved = await setConfig(b.store, project, other, { expectedVersion: 0, join: snapshot })
  const secondBinding = bindingKey(saved)
  const first = await load(a.store), second = await load(b.store)
  await write(a.store, project, updateCard(first.board, card.id, { title: "First" }, env("First")), first.version, "2099-01-01T00:00:00Z")
  await write(b.store, project, updateCard(second.board, card.id, { title: "Later", description: "Survives" }, env("Second")), second.version,
    "2001-01-01T00:00:00Z")
  const aOps = (await load(a.store)).sync!.pending, bOps = (await load(b.store)).sync!.pending
  const committed = [...aOps, ...bOps, ...bOps]
  a.crashOnce()
  const response = { binding, head: "accepted", expectedHead: "seed", ops: committed }
  await expect(applyRemote(a.store, project, response)).rejects.toThrow("Interrupted after storage acknowledgment")
  const reopened = a.reopen()
  await applyRemote(reopened, project, response)
  await applyRemote(b.store, project, { ...response, binding: secondBinding })
  const stateA = await load(reopened), stateB = await load(b.store)
  expect(stateA.board.cards[0]).toMatchObject({ title: "First", description: "Survives" })
  expect(projectBoard(stateA.board).fingerprint).toBe(projectBoard(stateB.board).fingerprint)
  expect(stateA.sync?.conflicts.map((c) => c.id)).toEqual([expect.stringContaining(`conflict:${saved.replica.id}:1:`)])
  expect(stateB.sync?.conflicts.map((c) => c.id)).toEqual(stateA.sync?.conflicts.map((c) => c.id))
  expect(stateA.sync?.pending).toEqual([])
  expect(stateB.sync?.pending).toEqual([])
  expect(stateB.sync?.recovery.map((op) => op.id)).toEqual([opId(saved.replica.id, 1)])
})

test("remote reactions preserve exact local proof; remote edits revoke it; foreign proof cannot enter storage", async () => {
  const { store } = storage()
  const clock = env(), { board, card } = createCard(emptyBoard(), { title: "Proof" }, clock)
  const proof = addComment(board, card.id, "/work/checkout/proof.md", clock, null, "delivery", "session-exact")
  await write(store, project, proof.board, 0)
  const binding = bindingKey(await setConfig(store, project, config, { checkout: "/work/checkout" }))
  const base = projectBoard(proof.board, "/work/checkout").board
  const reaction = projectBoard(toggleReaction(proof.board, proof.comment.id, "👍", "Peer"), "/work/checkout").board
  await applyRemote(store, project, { binding, expectedHead: null, head: "seed", board: base })
  await applyRemote(store, project, { binding, expectedHead: "seed", head: "reaction", board: reaction })
  expect((await load(store)).board.comments[0]).toMatchObject({ body: "/work/checkout/proof.md", sessionID: "session-exact" })
  const edited = projectBoard(editComment(proof.board, proof.comment.id, "changed.md", clock), "/work/checkout").board
  const unsafe = structuredClone(edited)
  Object.assign(unsafe.comments[0]!, { sessionID: "forged", deliveryProof: true })
  await expect(applyRemote(store, project, { binding, expectedHead: "reaction", head: "forgery", board: unsafe })).rejects.toThrow("not a safe shared board")
  await applyRemote(store, project, { binding, expectedHead: "reaction", head: "edit", board: edited })
  expect((await load(store)).board.comments[0]).toMatchObject({ body: "changed.md" })
  expect((await load(store)).board.comments[0]?.sessionID).toBeUndefined()
})

test("secret writes never become deletion or plaintext pending data; a cleaned edit uses the last safe value", async () => {
  const { store } = storage()
  const { board, card } = createCard(emptyBoard(), { title: "Existing", description: "Safe prior" }, env())
  await write(store, project, board, 0)
  await setConfig(store, project, config)
  const initial = await load(store)
  const synthetic = "ghp_" + "x".repeat(36)
  await write(store, project, updateCard(initial.board, card.id, { description: synthetic }, env("Local")), initial.version)
  const quarantined = await load(store)
  expect(quarantined.sync?.pending).toEqual([])
  expect(quarantined.sync?.quarantined.some((entry) => entry.reason === "suspected secret")).toBe(true)
  expect(JSON.stringify(quarantined.sync?.quarantined).includes(synthetic)).toBe(false)
  expect(quarantined.board.cards[0]?.description === synthetic).toBe(true)
  await write(store, project, updateCard(quarantined.board, card.id, { description: "Safe replacement" }, env("Clean")), quarantined.version)
  const clean = (await load(store)).sync!.pending
  expect(clean.find((o) => o.kind === "card.update")).toMatchObject({ before: "Safe prior", after: "Safe replacement" })
  expect(JSON.stringify(clean).includes(synthetic)).toBe(false)
})

test("only the most recent private backups are kept, and the trim is persisted", async () => {
  const { store } = storage()
  const backups = [1, 2, 3, 4, 5].map((i) => ({ doc: `"backup-${i}"`, quarantined: [], rewrittenTexts: 0 }))
  await store.set(`board.${project}`, { doc: JSON.stringify(emptyBoard()), version: 1, sync: {
    pending: [], conflicts: [], receipt: { head: null, opIds: [] }, nextSeq: 1, recovery: [], resolvedConflicts: [],
    quarantined: [], privateBackups: backups,
  } } as StoredBoard)
  const loaded = await load(store)
  expect(loaded.sync?.privateBackups.map((backup) => backup.doc)).toEqual(['"backup-3"', '"backup-4"', '"backup-5"'])
  await write(store, project, loaded.board, loaded.version)
  const saved = (await store.get(`board.${project}`)) as StoredBoard
  expect(saved.sync?.privateBackups).toHaveLength(3)
  expect(saved.sync?.privateBackups.map((backup) => backup.doc)).toEqual(['"backup-3"', '"backup-4"', '"backup-5"'])
})

test("a rebind that pushes a backup still persists at most three", async () => {
  const { store } = storage()
  const created = createCard(emptyBoard(), { title: "Existing", description: "Safe prior" }, env())
  await write(store, project, created.board, 0)
  const saved = await setConfig(store, project, config)
  const binding = bindingKey(saved)
  await applyRemote(store, project, { binding, expectedHead: null, head: "seed", board: projectBoard(created.board).board })
  const seeded = (await store.get(`board.${project}`)) as StoredBoard
  const backups = [1, 2, 3].map((i) => ({ doc: `"backup-${i}"`, quarantined: [], rewrittenTexts: 0 }))
  await store.set(`board.${project}`, {
    ...seeded, sync: { ...seeded.sync!, privateBackups: backups },
  } as StoredBoard)
  const prior = await load(store)
  const synthetic = "ghp_" + "b".repeat(36)
  await write(store, project, updateCard(prior.board, created.card.id, { description: synthetic }, env("Local")), prior.version)
  const now = await load(store)
  await reconcileBinding(store, project, config, {
    head: "verified", expectedHead: now.sync!.receipt.head, board: projectBoard(created.board).board,
    accepted: now.sync!.accepted ?? {}, conflicts: [],
  }, undefined, installations.get(store))
  const after = (await store.get(`board.${project}`)) as StoredBoard
  expect(after.sync?.privateBackups).toHaveLength(3)
  expect(after.sync?.privateBackups.some((backup) => backup.doc.includes(synthetic))).toBe(true)
  expect(after.sync?.privateBackups.some((backup) => backup.doc === '"backup-1"')).toBe(false)
})

test("reconciliation archives local-only quarantined originals without echoing them or a deletion", async () => {
  const { store } = storage()
  const created = createCard(emptyBoard(), { title: "Existing", description: "Safe prior" }, env())
  await write(store, project, created.board, 0)
  const binding = bindingKey(await setConfig(store, project, config))
  const prior = await load(store)
  const synthetic = "ghp_" + "q".repeat(36)
  await write(store, project, updateCard(prior.board, created.card.id, { description: synthetic }, env("Local")), prior.version)
  await applyRemote(store, project, { binding, expectedHead: null, head: "seed", board: projectBoard(created.board).board })
  const reconciled = await load(store)
  expect(reconciled.board.cards[0]?.description).toBe("Safe prior")
  expect(reconciled.sync?.pending).toEqual([])
  expect(reconciled.sync?.privateBackups[0]?.doc.includes(synthetic)).toBe(true)
  expect(JSON.stringify(reconciled.sync?.privateBackups[0]?.quarantined).includes(synthetic)).toBe(false)
})

test("bound panel undo cancels its pending batch; migration cannot overwrite a bound board", async () => {
  const { store } = storage()
  const adapter = serverBoard(store, async () => {})
  const identity = { projectID: project, actor: "Person" }
  const { board, card } = createCard(emptyBoard(), { title: "Original" }, env())
  const origin: StoredBoard = await write(store, project, board, 0)
  await setConfig(store, project, config)
  const edit = await adapter.mutate(identity, { kind: "update", id: card.id, patch: { title: "Changed" } }, origin.version)
  await expect(adapter.mutate(identity, { kind: "undo", doc: JSON.stringify(emptyBoard()) }, edit.version)).rejects.toBeInstanceOf(BoardConflict)
  await expect(adapter.mutate({ ...identity, actor: "Other" }, { kind: "undo", doc: origin.doc }, edit.version)).rejects.toBeInstanceOf(BoardConflict)
  await adapter.mutate(identity, { kind: "undo", doc: origin.doc }, edit.version)
  const current = await load(store)
  expect(current.sync?.pending).toEqual([])
  expect(current.board.cards[0]?.title).toBe("Original")
  await expect(adapter.mutate(identity, { kind: "undo", doc: origin.doc }, edit.version)).rejects.toBeInstanceOf(BoardConflict)
  expect((await adapter.upload(project, origin.doc)).uploaded).toBe(false)
  await expect(adapter.importLegacy(project, origin.doc)).rejects.toThrow("already been imported")
})

test("undo of an unsent delete restores its local snapshot and frees only the unsent tail", async () => {
  const { store } = storage()
  const adapter = serverBoard(store, async () => {})
  const identity = { projectID: project, actor: "Person" }
  const { board, card } = createCard(emptyBoard(), { title: "Original" }, env())
  await setConfig(store, project, config, { expectedVersion: 0, join: { head: "seed", board: projectBoard(board).board, accepted: {} } })
  const initial = await load(store)
  const edited = await adapter.mutate(identity, { kind: "update", id: card.id, patch: { title: "Earlier edit" } }, initial.version)
  const prior = await load(store)
  const deleted = await adapter.mutate(identity, { kind: "delete", id: card.id }, edited.version)
  expect((await load(store)).sync?.pending.at(-1)?.kind).toBe("card.delete")
  const undone = await adapter.mutate(identity, { kind: "undo", doc: prior.doc }, deleted.version)
  const restored = await load(store)
  expect(restored.doc).toBe(prior.doc)
  expect(restored.sync?.pending).toEqual(prior.sync?.pending)
  expect(restored.sync?.nextSeq).toBe(prior.sync?.nextSeq)
  await adapter.mutate(identity, { kind: "update", id: card.id, patch: { title: "Next edit" } }, undone.version)
  expect((await load(store)).sync?.pending.map((op) => op.seq)).toEqual([1, 2, 3, 4])
})

test("undo cannot resurrect a card deleted by both replicas, even while A's delete is still pending", async () => {
  const a = storage(), b = storage()
  const other = { ...config, replica: { id: "replica-b", name: "Replica B" } }
  const { board, card } = createCard(emptyBoard(), { title: "Original" }, env())
  const join = { head: "seed", board: projectBoard(board).board, accepted: {} }
  const identity = { projectID: project, actor: "Person" }
  const left = serverBoard(a.store, async () => {}), right = serverBoard(b.store, async () => {})
  const binding = bindingKey(await setConfig(a.store, project, config, { expectedVersion: 0, join }))
  const secondBinding = bindingKey(await setConfig(b.store, project, other, { expectedVersion: 0, join }))
  const origin = await load(a.store)
  const deleted = await left.mutate(identity, { kind: "delete", id: card.id }, origin.version)
  await right.mutate(identity, { kind: "delete", id: card.id }, (await load(b.store)).version)
  const bOps = await preparePublish(b.store, project, secondBinding, "seed")
  await applyRemote(b.store, project, { binding: secondBinding, expectedHead: "seed", head: "accepted", ops: bOps })
  await applyRemote(a.store, project, { binding, expectedHead: "seed", head: "accepted", ops: bOps })
  expect((await load(a.store)).sync?.pending.map((op) => op.kind)).toEqual(["card.delete"])
  await expect(left.mutate(identity, { kind: "undo", doc: origin.doc }, deleted.version))
    .rejects.toThrow("This change was already shared; it cannot be undone from here.")
  expect((await load(a.store)).board.cards).toEqual([])
  expect((await load(b.store)).board.cards).toEqual([])
  expect((await load(a.store)).sync?.pending.map((op) => op.kind)).toEqual(["card.delete"])
})

test("undo refuses an in-flight change and a partially acknowledged change without changing the queue", async () => {
  for (const stage of ["sending", "partially accepted"]) {
    const { store, reopen } = storage()
    const adapter = serverBoard(store, async () => {})
    const identity = { projectID: project, actor: "Person" }
    const { board, card } = createCard(emptyBoard(), { title: "Original" }, env())
    const binding = bindingKey(await setConfig(store, project, config, { expectedVersion: 0,
      join: { head: "seed", board: projectBoard(board).board, accepted: {} } }))
    const origin = await load(store)
    const edited = await adapter.mutate(identity, { kind: "update", id: card.id, patch: { title: "Changed" } }, origin.version)
    const [first] = (await load(store)).sync!.pending
    if (stage === "sending") expect(await preparePublish(store, project, binding, "seed")).toHaveLength(2)
    else await acknowledge(store, project, [first!.id], { binding, expectedHead: "seed", head: "accepted" })
    const before = await load(store)
    await expect(serverBoard(reopen(), async () => {}).mutate(identity, { kind: "undo", doc: origin.doc }, edited.version))
      .rejects.toThrow("This change was already shared; it cannot be undone from here.")
    expect(await load(store)).toEqual(before)
  }
})
