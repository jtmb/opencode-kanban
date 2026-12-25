import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { emptyBoard } from "../src/model"
import type { PendingOp } from "../src/sync/changes"
import type { BoundSyncConfig } from "../src/sync/config"
import { encodeRemote, GitHubError, publish, validateRemote, type FileChange } from "../src/sync/github"
import { INDEX_PATH, parseIndex } from "../src/sync/layout"
import { validateBoardFile } from "../src/sync/library"
import { layoutTransport } from "../src/sync/layout-remote"
import { allAccepted, appendEpochs, epochPath, MAX_BOARD_EPOCHS, readEpochs, splitAccepted } from "../src/sync/epochs"
import { migrateLegacyQueue, type MigrationSnapshot } from "../src/sync/migration"
import { projectBoard } from "../src/sync/projection"
import { MAX_ACCEPTED_IDS } from "../src/sync/receipts"

const config: BoundSyncConfig = {
  version: 1, boardId: "migration-board", repo: { id: "123", nameWithOwner: "test/board" },
  branch: "main", path: "board.json", intervalMs: 60_000, paused: true, mode: "join",
  replica: { id: "fixture-replica", name: "Test replica" },
}
const stamp = "2026-11-30T00:00:00.000Z"
const board = projectBoard(emptyBoard()).board
const column = board.columns[0]!
const backup = `kanban-legacy-backup/${config.boardId}`
function pending(count: number, offset = 0): PendingOp[] {
  return Array.from({ length: count }, (_, index) => ({
    kind: "column.update", entityId: column.id, field: "name",
    before: index === 0 ? column.name : `Column ${index}`, after: `Column ${index + 1}`,
    id: `${config.replica.id}:${offset + index + 1}`, seq: offset + index + 1,
    actor: config.replica.name, createdAt: stamp,
  }))
}

async function inBareRepo(run: (repo: ReturnType<typeof fixture>, scratch: string) => Promise<void>, receipts: string[] = []) {
  const scratch = mkdtempSync(join(tmpdir(), "kanban-sync-migration-"))
  try {
    await run(fixture(scratch, receipts), scratch)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
    expect(existsSync(scratch)).toBe(false)
  }
}

// Parent of the first multi-project implementation. Load the genuine source
// and all runtime dependencies byte-for-byte, without checking out a branch.
const preIndex = "2dbbcd5332c7b1f19462cbb73fc1f0cfb59928f3"
const component = dirname(import.meta.dir)
const historyGit = (args: string[]) => spawnSync("git", args, { cwd: component, windowsHide: true, timeout: 10_000 })
const root = historyGit(["rev-parse", "--show-toplevel"]).stdout?.toString().trim()
const isMonorepo = !!root && existsSync(join(root, "docs", "monorepo-surfaces.md"))
const historicalTest = isMonorepo || historyGit(["cat-file", "-e", `${preIndex}^{commit}`]).status === 0 ? test : test.skip

async function loadPreIndex(scratch: string): Promise<Pick<typeof import("../src/sync/github"), "validateRemote" | "publish">> {
  const prefix = historyGit(["rev-parse", "--show-prefix"])
  expect(prefix.status).toBe(0)
  for (const path of ["board.ts", "model.ts", "sync/changes.ts", "sync/config.ts", "sync/github.ts", "sync/projection.ts", "sync/receipts.ts"]) {
    const source = historyGit(["show", `${preIndex}:${prefix.stdout.toString().trim()}src/${path}`])
    expect(source.status).toBe(0)
    const target = join(scratch, "pre-index", path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, source.stdout, { flag: "wx" })
  }
  return import(join(scratch, "pre-index", "sync", "github.ts"))
}

function fixture(scratch: string, receipts: string[]) {
  const gitDir = join(scratch, "remote.git")
  const run = (args: string[], input?: string) => spawnSync("git", args, {
    windowsHide: true, encoding: "utf8", input, timeout: 10_000,
    env: {
      ...process.env, GIT_DIR: gitDir, GIT_INDEX_FILE: join(scratch, "fixture.index"),
      GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    },
  })
  const git = (args: string[], input?: string) => {
    const result = run(args, input)
    if (result.status !== 0) throw new Error(`Fixture git ${args[0]} failed: ${result.error ?? result.stderr}`)
    return result.stdout
  }
  const ref = (branch: string) => `refs/heads/${branch}`
  const head = (branch: string) => {
    const result = run(["rev-parse", "--verify", "--quiet", ref(branch)])
    if (result.status === 1) return null
    if (result.status !== 0) throw new Error("Fixture could not read branch")
    return result.stdout.trim()
  }
  const commit = (branch: string, files: readonly FileChange[], prior?: string, remove?: string) => {
    if (prior) git(["read-tree", prior])
    else git(["read-tree", "--empty"])
    if (remove) git(["update-index", "--index-info"], `0 ${"0".repeat(40)}\t${remove}\n`)
    for (const { path, text } of files) {
      const blob = git(["hash-object", "-w", "--stdin"], text).trim()
      git(["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`])
    }
    const tree = git(["write-tree"]).trim()
    const next = git(["commit-tree", tree, ...(prior ? ["-p", prior] : []), "-m", "Fixture commit"]).trim()
    if (run(["update-ref", ref(branch), next, prior ?? "0".repeat(40)]).status !== 0) throw new GitHubError("conflict")
    return next
  }
  git(["init", "--bare", "--object-format=sha1", "--initial-branch=main", gitDir])
  const legacy = encodeRemote(config.boardId, board, receipts.length ? { [config.replica.id]: { ids: receipts } } : {}, [], stamp)
  const initial = commit("main", [{ path: config.path, text: legacy }, { path: "README.md", text: "Fixture repository\n" }])
  const read = async (_repo: unknown, branch: string, path: string, at = head(branch)!) => {
    if (!git(["ls-tree", at, "--", path])) throw new GitHubError("missing")
    return { text: git(["show", `${at}:${path}`]), commit: at, blob: git(["rev-parse", `${at}:${path}`]).trim() }
  }
  const transport: Parameters<typeof migrateLegacyQueue>[0] = {
    async repo() { return { id: config.repo.id, private: true, defaultBranch: "main" } },
    async head(_repo, branch) { return head(branch) },
    read,
    async proveAbsent(_repo, path, at) {
      if (git(["ls-tree", at, "--", path])) throw new GitHubError("unsafe")
    },
    async assertDescendant(_repo, earlier, later) {
      if (run(["merge-base", "--is-ancestor", earlier, later]).status !== 0) throw new GitHubError("unsafe")
    },
    async createBackupBranch(_repo, branch, at) {
      git(["update-ref", ref(branch), at, "0".repeat(40)])
    },
    async commit(_repo, request) {
      if (request.message.startsWith("Migrate")) expect(head(backup)).toBe(initial)
      if (!request.files) throw new Error("Expected one atomic multi-file commit")
      return { head: commit(request.branch, request.files, request.expectedHead) }
    },
  }
  return { initial, legacy, transport, read, head, commit }
}

test("legacy queue migration publishes every receipt in one commit, backs up Git, and is a no-op when repeated", async () => {
  await inBareRepo(async (repo) => {
    const ops = pending(1024)
    const load = async () => ({ config, pending: ops, receiptHead: repo.initial, revision: "fixture-revision" })
    const plan = await migrateLegacyQueue(repo.transport, load, "Fixture board")
    expect(plan).toMatchObject({ status: "dry-run", fileCount: 3, opsToPublish: ops.length, conflicts: 0, backupExists: false })
    expect(repo.head("main")).toBe(repo.initial)
    expect(repo.head(backup)).toBeNull()
    if (plan.status !== "dry-run") throw new Error("Dry-run plan is missing")
    const applied = await migrateLegacyQueue(repo.transport, load, "Fixture board", plan.approval)
    expect(applied).toMatchObject({ status: "applied", backupExists: true })
    const head = repo.head("main")
    expect(head).not.toBe(repo.initial)
    expect(repo.head(backup)).toBe(repo.initial)
    expect((await repo.read(config.repo, backup, config.path)).text).toBe(repo.legacy)
    expect(JSON.parse((await repo.read(config.repo, "main", config.path)).text)).toMatchObject({
      schema: "kanban-legacy-retired", index: INDEX_PATH, legacyCommit: repo.initial,
    })
    const index = parseIndex((await repo.read(config.repo, "main", INDEX_PATH)).text)
    if ("error" in index) throw new Error(index.error)
    const saved = validateBoardFile((await repo.read(config.repo, "main", index.value.projects[0]!.file)).text,
      { projectId: config.boardId })
    if ("error" in saved) throw new Error(saved.error)
    expect(saved.value.accepted[config.replica.id]?.ids).toEqual(ops.map((op) => op.id))
    expect(saved.value.board.columns[0]?.name).toBe("Column 1024")
    expect((await migrateLegacyQueue(repo.transport, load, "Fixture board", plan.approval))).toMatchObject({
      status: "no-op", fileCount: 0, opsToPublish: 0, alreadyPublishedOps: ops.length,
    })
    expect(repo.head("main")).toBe(head)
  })
}, 30_000)

historicalTest("actual pre-index reader and publisher cannot use the retired board.json", async () => {
  await inBareRepo(async (repo, scratch) => {
    const old = await loadPreIndex(scratch)
    const name = "Fixture board"
    const load = async () => ({ config, pending: pending(1), receiptHead: repo.initial, revision: "fence-fixture" })
    const plan = await migrateLegacyQueue(repo.transport, load, name)
    if (plan.status !== "dry-run") throw new Error("Missing migration plan")
    const migrated = await migrateLegacyQueue(repo.transport, load, name, plan.approval)
    if (migrated.status !== "applied") throw new Error("Migration not applied")
    const legacy = old.validateRemote(repo.legacy, config)
    if ("error" in legacy) throw new Error("Historical reader did not accept the valid original")
    const retired = await repo.read(config.repo, config.branch, config.path, migrated.publishedHead)
    expect(old.validateRemote(retired.text, config)).toEqual({ error: "schema" })
    const active = { ...config, paused: false }
    let publishAttempts = 0
    const oldWriter = { async commit(_repo: unknown, request: { expectedHead: string }) {
      publishAttempts++
      if (repo.head("main") !== request.expectedHead) throw new GitHubError("conflict")
      throw new Error("Legacy client unexpectedly reached a valid write")
    } }
    await expect(old.publish(oldWriter, active, pending(1),
      { value: JSON.parse(retired.text), commit: retired.commit })).rejects.toMatchObject({ code: "unsafe" })
    expect(publishAttempts).toBe(0)
    // The old writer might already have read the valid board before cutover.
    await expect(old.publish(oldWriter, active, pending(1),
      { value: legacy.value, commit: repo.initial })).rejects.toMatchObject({ code: "conflict" })
    expect(publishAttempts).toBe(1)
    expect(repo.head("main")).toBe(migrated.publishedHead)
    const layout = layoutTransport({ ...config, transport: repo.transport, projectId: config.boardId })
    const current = await layout.read(config.repo, config.branch, config.path)
    expect(validateRemote(current.text, config)).toMatchObject({ value: { boardId: config.boardId } })
    // Detect a split if a manual writer restores a valid legacy document.
    repo.commit("main", [{ path: config.path, text: repo.legacy }], migrated.publishedHead)
    expect(await migrateLegacyQueue(repo.transport, load, name)).toMatchObject({
      status: "refused", reason: "legacy_tombstone_mismatch",
    })
  })
}, 30_000)

test("legacy queue migration seals the oldest receipts atomically and rejects replay of sealed IDs", async () => {
  const receipts = pending(980).map((op) => op.id)
  await inBareRepo(async (repo) => {
    const ops = pending(1042, receipts.length)
    const load = async () => ({ config, pending: ops, receiptHead: repo.initial, revision: "full-fixture" })
    const plan = await migrateLegacyQueue(repo.transport, load, "Fixture board")
    expect(plan).toMatchObject({ status: "dry-run", fileCount: 4, opsToPublish: 1042, projectedReplicaReceipts: 2022,
      activeReplicaReceipts: 22, sealedEpochsToWrite: 1 })
    if (plan.status !== "dry-run") throw new Error("Plan missing")
    const applied = await migrateLegacyQueue(repo.transport, load, "Fixture board", plan.approval)
    if (applied.status !== "applied") throw new Error("Apply refused")
    const segment = epochPath(config.boardId, 1)
    const index = await repo.read(config.repo, config.branch, INDEX_PATH)
    const oldReader = (text: string) => {
      const value = JSON.parse(text)
      return value.schema === 2 && Object.keys(value).sort().join(" ") === "archived projects retired schema updatedAt"
    }
    expect(oldReader(index.text)).toBe(false)
    const layout = layoutTransport({ ...config, transport: repo.transport, projectId: config.boardId })
    let segmentReads = 0
    let limited = true
    const read = repo.transport.read
    repo.transport.read = async (...args) => {
      if (args[2] === segment) {
        segmentReads++
        if (limited) throw new GitHubError("rate_limit", 93_000)
      }
      return read(...args)
    }
    await expect(layout.read(config.repo, config.branch, config.path, applied.publishedHead))
      .rejects.toMatchObject({ code: "rate_limit", retryAfterMs: 93_000 })
    expect(segmentReads).toBe(1)
    limited = false
    const loaded = await layout.read(config.repo, config.branch, config.path, applied.publishedHead)
    const doc = validateRemote(loaded.text, config)
    if ("error" in doc) throw new Error(doc.error)
    expect(allAccepted(doc.value.accepted, loaded.sealed)[config.replica.id]?.ids).toEqual([...receipts, ...ops.map((op) => op.id)])
    expect(doc.value.accepted[config.replica.id]?.ids).not.toContain(ops[0]!.id)
    expect(loaded.sealed?.[config.replica.id]?.ids).toHaveLength(MAX_ACCEPTED_IDS)
    const noOp = await publish(layout, { ...config, paused: false }, [ops[0]!],
      { value: doc.value, commit: loaded.commit, sealed: loaded.sealed })
    expect(noOp).toMatchObject({ applied: [], conflicts: [], head: applied.publishedHead })
    await layout.read(config.repo, config.branch, config.path, applied.publishedHead)
    expect(segmentReads).toBe(2)
    expect(await migrateLegacyQueue(repo.transport, load, "Fixture board", plan.approval)).toMatchObject({
      status: "no-op", alreadyPublishedOps: 1042, existingReplicaReceipts: 2022,
    })
    const corrupt = repo.commit("main", [{ path: segment, text: "{}" }], applied.publishedHead)
    await expect(layout.read(config.repo, config.branch, config.path, corrupt)).rejects.toMatchObject({ code: "receipt_epoch_invalid" })
    const missing = repo.commit("main", [], corrupt, segment)
    await expect(layout.read(config.repo, config.branch, config.path, missing)).rejects.toMatchObject({ code: "receipt_epoch_invalid" })
    expect(await migrateLegacyQueue(repo.transport, load, "Fixture board")).toMatchObject({
      status: "refused", reason: "invalid_receipt_epoch",
    })
  }, receipts)
}, 30_000)

test("legacy queue migration refuses edit conflicts without creating a backup", async () => {
  const receipts = pending(1).map((op) => op.id)
  await inBareRepo(async (repo) => {
    const [op] = pending(1, 1) as [Extract<PendingOp, { kind: "column.update" }>]
    const load = async (): Promise<MigrationSnapshot> => ({ config, pending: [op], receiptHead: repo.initial, revision: "fixture" })
    op.before = "An unrelated column name"
    expect(await migrateLegacyQueue(repo.transport, load, "Fixture board", "0".repeat(64))).toMatchObject({
      status: "refused", reason: "pending_operation_conflict", fileCount: 0, opsToPublish: 0, conflicts: 1,
    })
    expect(repo.head(backup)).toBeNull()
    expect(repo.head("main")).toBe(repo.initial)
  }, receipts)
}, 30_000)

test("ordinary layout publish seals a full window with its board and index, then loads segments once per head", async () => {
  const receipts = pending(MAX_ACCEPTED_IDS).map((op) => op.id)
  await inBareRepo(async (repo) => {
    const load = async () => ({ config, pending: [], receiptHead: repo.initial, revision: "full-active-window" })
    const plan = await migrateLegacyQueue(repo.transport, load, "Fixture board")
    if (plan.status !== "dry-run") throw new Error("Plan missing")
    const applied = await migrateLegacyQueue(repo.transport, load, "Fixture board", plan.approval)
    if (applied.status !== "applied") throw new Error("Apply refused")
    const normal = { ...config, paused: false }
    const segment = epochPath(config.boardId, 1)
    const calls: string[][] = []
    const write = repo.transport.commit
    repo.transport.commit = async (...args) => {
      calls.push(args[1].files?.map(({ path }) => path) ?? [])
      return write(...args)
    }
    const layout = layoutTransport({ ...config, transport: repo.transport, projectId: config.boardId })
    const get = async (at: string) => {
      const read = await layout.read(config.repo, config.branch, config.path, at)
      const doc = validateRemote(read.text, config)
      if ("error" in doc) throw new Error(doc.error)
      return { value: doc.value, sealed: read.sealed, commit: at }
    }
    const ops = pending(2, receipts.length)
    const first = await publish(layout, normal, ops.slice(0, 1), await get(applied.publishedHead))
    expect(calls).toEqual([["boards/fixture-board.json", INDEX_PATH, segment]])
    expect(first.accepted[config.replica.id]?.ids).toEqual([...receipts, ops[0]!.id])
    let reads = 0
    const read = repo.transport.read
    repo.transport.read = async (...args) => {
      if (args[2] === segment) reads++
      return read(...args)
    }
    const next = await publish(layout, normal, ops.slice(1), await get(first.head))
    expect(calls[1]).toEqual(["boards/fixture-board.json"])
    expect(next.accepted[config.replica.id]?.ids).toEqual([...receipts, ...ops.map(({ id }) => id)])
    expect(reads).toBe(0) // Own compare-and-set writes carry forward the already verified epochs.
    const advanced = repo.commit("main", [{ path: "README.md", text: "Another commit" }], next.head)
    await get(advanced)
    await get(advanced)
    expect(reads).toBe(1)
    const boardPath = "boards/fixture-board.json"
    const index = JSON.parse((await read(config.repo, config.branch, INDEX_PATH, advanced)).text)
    const saved = JSON.parse((await read(config.repo, config.branch, boardPath, advanced)).text)
    const more = appendEpochs(index.receiptEpochs, config.boardId, [1, 2].map(n => ({
      replica: config.replica.id,
      ids: pending(MAX_ACCEPTED_IDS, n * MAX_ACCEPTED_IDS + 2).map(op => op.id),
    })))
    const head = repo.commit("main", [
      { path: INDEX_PATH, text: JSON.stringify({ ...index, receiptEpochs: more.refs }) },
      { path: boardPath, text: JSON.stringify({ ...saved, epochCount: 3 }) }, ...more.files,
    ], advanced)
    let active = 0, peak = 0, attempts = 0
    let mode = "mixed"
    repo.transport.read = async (...args) => {
      if (!args[2].startsWith("receipts/")) return read(...args)
      expect(args[3]).toBe(head)
      attempts++
      peak = Math.max(peak, ++active)
      try {
        if (args[2] === segment && mode === "mixed") throw new GitHubError("unsafe")
        await Promise.resolve()
        if (mode === "mixed" || mode === "limited") throw new GitHubError("rate_limit", args[2] === segment ? 94_000 : 52_000)
        const result = await read(...args)
        return mode === "corrupt" && args[2] === segment ? { ...result, text: "{}" } : result
      } finally { active-- }
    }
    await expect(get(head)).rejects.toMatchObject({ code: "rate_limit", retryAfterMs: 52_000 })
    expect(active).toBe(0)
    expect(attempts).toBe(2)
    mode = "limited"
    await expect(get(head)).rejects.toMatchObject({ code: "rate_limit", retryAfterMs: 94_000 })
    expect(attempts).toBe(4)
    mode = "corrupt"
    await expect(get(head)).rejects.toMatchObject({ code: "receipt_epoch_invalid" })
    expect(attempts).toBe(6)
    mode = "valid"
    const recovered = await get(head)
    expect(peak).toBe(2)
    expect(attempts).toBe(9)
    expect(recovered.sealed?.[config.replica.id]?.ids).toEqual([...receipts,
      ...more.files.flatMap(file => JSON.parse(file.text).ids)])
  }, receipts)
}, 30_000)

test("multiple sealed epochs preserve exact acceptance order and have a hard rollover limit", async () => {
  const replica = config.replica.id
  const ids = pending(2 * MAX_ACCEPTED_IDS + 22).map(({ id }) => id)
  const split = splitAccepted({}, replica, ids)
  const { files, refs } = appendEpochs([], config.boardId, split.batches)
  expect(files).toHaveLength(2)
  const blobs = new Map(files.map(({ path, text }) => [path, text]))
  let active = 0, peak = 0
  const sealed = await readEpochs(refs, async (path) => {
    peak = Math.max(peak, ++active)
    await Promise.resolve()
    active--
    return blobs.get(path)
  })
  expect(peak).toBe(1) // Migration does not opt into paired reads.
  expect(allAccepted(split.active, sealed)[replica]?.ids).toEqual(ids)
  const malformed = JSON.stringify({ schema: 1, boardId: config.boardId, epoch: 1, replica, ids: ["not-an-operation"] })
  const hash = createHash("sha256").update(malformed).digest("hex")
  await expect(readEpochs([{ ...refs[0]!, sha256: hash }], async () => malformed)).rejects.toThrow()
  const arbitraryAtLimit = Array.from({ length: MAX_BOARD_EPOCHS }, (_, i) => ({ ...refs[0]!, epoch: i + 1 }))
  expect(() => appendEpochs(arbitraryAtLimit, config.boardId, split.batches.slice(0, 1))).toThrow()
})

test("legacy queue migration refuses a stale approval and an intervening branch write", async () => {
  await inBareRepo(async (repo) => {
    const load = async () => ({ config, pending: pending(1), receiptHead: repo.initial, revision: "fixture" })
    const plan = await migrateLegacyQueue(repo.transport, load, "Fixture board")
    if (plan.status !== "dry-run") throw new Error("Dry-run plan is missing")
    expect(await migrateLegacyQueue(repo.transport, load, "Another name", plan.approval)).toMatchObject({
      status: "refused", reason: "approved_plan_changed",
    })
    expect(repo.head(backup)).toBeNull()
    const createBackup = repo.transport.createBackupBranch
    let intervening: string | undefined
    repo.transport.createBackupBranch = async (...args) => {
      await createBackup(...args)
      intervening = repo.commit("main", [{ path: "README.md", text: "Other writer" }], repo.initial)
    }
    await expect(migrateLegacyQueue(repo.transport, load, "Fixture board", plan.approval)).rejects.toMatchObject({ code: "conflict" })
    expect(repo.head("main")).toBe(intervening!)
    expect(repo.head(backup)).toBe(repo.initial)
    await expect(repo.read(config.repo, "main", INDEX_PATH)).rejects.toMatchObject({ code: "missing" })
  })
}, 30_000)
