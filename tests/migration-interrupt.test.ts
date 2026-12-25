import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { emptyBoard, type Board } from "../src/model"
import type { PendingOp } from "../src/sync/changes"
import type { BoundSyncConfig } from "../src/sync/config"
import { encodeRemote, GitHubError, publish, validateRemote, type FileChange } from "../src/sync/github"
import { INDEX_PATH, parseIndex } from "../src/sync/layout"
import { layoutTransport } from "../src/sync/layout-remote"
import { allAccepted } from "../src/sync/epochs"
import { migrateLegacyQueue, type MigrationSnapshot } from "../src/sync/migration"
import { projectBoard } from "../src/sync/projection"
import type { Accepted } from "../src/sync/receipts"

// Item 8 interruption: the legacy->layout migration commit lands on the
// branch, but its acknowledgement is lost before the local binding/queue
// snapshot is saved. A peer then publishes a newer edit on top of the
// migrated layout. Retrying the migration with the unchanged local snapshot
// must be a no-op: no duplicate migration commit, and the peer's newer work,
// prior tip ancestry, receipts, comments, links and unrelated files survive.

const localConfig: BoundSyncConfig = {
  version: 1, boardId: "migration-board", repo: { id: "123", nameWithOwner: "test/board" },
  branch: "main", path: "board.json", intervalMs: 60_000, paused: true, mode: "join",
  replica: { id: "fixture-replica", name: "Test replica" },
}
const peerConfig: BoundSyncConfig = {
  ...localConfig, paused: false,
  replica: { id: "peer-replica", name: "Peer replica" },
}
const legacyStamp = "2026-11-30T00:00:00.000Z"
const localStamp = "2026-12-01T00:00:00.000Z"
const peerStamp = "2026-12-02T00:00:00.000Z"
const backup = `kanban-legacy-backup/${localConfig.boardId}`
// A receipt from another replica that predates the migration. It is unrelated
// to the local queue and must survive migration, peer publish and retry.
const legacyAccepted: Accepted = { "peer-replica": { ids: ["peer-replica:1"] } }

function richSharedBoard() {
  const board: Board = emptyBoard()
  board.cards = [
    {
      id: "card-a", columnId: "todo", rank: "a1", title: "Alpha", description: "First card",
      priority: "none", issueType: "task", assignee: "", parentId: null,
      startDate: null, dueDate: null, estimateMinutes: null, spentMinutes: 0,
      remainingMinutes: null, customFields: {}, sessions: [],
      createdAt: legacyStamp, updatedAt: legacyStamp, completedAt: null,
    },
    {
      id: "card-b", columnId: "todo", rank: "a2", title: "Beta", description: "Second card",
      priority: "none", issueType: "task", assignee: "", parentId: null,
      startDate: null, dueDate: null, estimateMinutes: null, spentMinutes: 0,
      remainingMinutes: null, customFields: {}, sessions: [],
      createdAt: legacyStamp, updatedAt: legacyStamp, completedAt: null,
    },
  ]
  board.comments = [{
    id: "comment-legacy", cardId: "card-a", parentId: null, author: "Legacy author",
    body: "Legacy comment", reactions: {}, createdAt: legacyStamp, editedAt: null,
  }]
  board.links = [
    { id: "link-a-blocks-b", pair: "pair-1", cardId: "card-a", linkedId: "card-b", type: "blocks" },
    { id: "link-b-blocked-by-a", pair: "pair-1", cardId: "card-b", linkedId: "card-a", type: "blocked_by" },
  ]
  board.activity = [{
    id: "activity-legacy", cardId: "card-a", actor: "Legacy author", type: "edited",
    payload: { fields: ["title"] }, at: legacyStamp,
  }]
  const projected = projectBoard(board)
  expect(projected.quarantined).toEqual([])
  return projected.board
}

const localOps: PendingOp[] = [
  {
    kind: "column.update", entityId: "todo", field: "name",
    before: "Todo", after: "Todo local",
    id: "fixture-replica:1", seq: 1, actor: "Test replica", createdAt: localStamp,
  },
  {
    kind: "card.update", entityId: "card-a", field: "title",
    before: "Alpha", after: "Alpha migrated", updatedAt: localStamp,
    id: "fixture-replica:2", seq: 2, actor: "Test replica", createdAt: localStamp,
  },
  {
    kind: "comment.add", entityId: "comment-local",
    after: {
      id: "comment-local", cardId: "card-b", parentId: null, author: "Local author",
      body: "Local queued comment", reactions: {}, createdAt: localStamp, editedAt: null,
    },
    id: "fixture-replica:3", seq: 3, actor: "Test replica", createdAt: localStamp,
  },
]

function peerOps(): PendingOp[] {
  return [
    {
      // Based on the post-migration title: only applies cleanly if the peer
      // really read the migrated board, not the legacy one.
      kind: "card.update", entityId: "card-a", field: "title",
      before: "Alpha migrated", after: "Alpha peer", updatedAt: peerStamp,
      id: "peer-replica:2", seq: 2, actor: "Peer replica", createdAt: peerStamp,
    },
    {
      kind: "comment.add", entityId: "comment-peer",
      after: {
        id: "comment-peer", cardId: "card-a", parentId: null, author: "Peer author",
        body: "Peer comment after migration", reactions: {}, createdAt: peerStamp, editedAt: null,
      },
      id: "peer-replica:3", seq: 3, actor: "Peer replica", createdAt: peerStamp,
    },
  ]
}

function fixture(scratch: string) {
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
  const legacy = encodeRemote(localConfig.boardId, richSharedBoard(), legacyAccepted, [], legacyStamp)
  const initial = commit("main", [
    { path: localConfig.path, text: legacy },
    { path: "README.md", text: "Fixture repository\n" },
  ])
  const read = async (_repo: unknown, branch: string, path: string, at = head(branch)!) => {
    if (!git(["ls-tree", at, "--", path])) throw new GitHubError("missing")
    return { text: git(["show", `${at}:${path}`]), commit: at, blob: git(["rev-parse", `${at}:${path}`]).trim() }
  }
  const transport: Parameters<typeof migrateLegacyQueue>[0] = {
    async repo() { return { id: localConfig.repo.id, private: true, defaultBranch: "main" } },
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
  const isAncestor = (earlier: string, later: string) =>
    run(["merge-base", "--is-ancestor", earlier, later]).status === 0
  const countSince = (base: string, tip: string) =>
    Number(git(["rev-list", "--count", `${base}..${tip}`]).trim())
  return { initial, legacy, transport, read, head, commit, isAncestor, countSince }
}

test("lost migration ack plus peer edit before retry does not duplicate migration or lose newer work", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "kanban-migration-interrupt-"))
  try {
    const repo = fixture(scratch)
    // The local binding save never happened: the snapshot still describes the
    // pre-migration queue, receipt head and prior accepted receipts.
    const load = async (): Promise<MigrationSnapshot> => ({
      config: localConfig, pending: localOps, receiptHead: repo.initial,
      priorAccepted: legacyAccepted, revision: "migration-interrupt-revision",
    })

    const plan = await migrateLegacyQueue(repo.transport, load, "Fixture board")
    if (plan.status !== "dry-run") throw new Error("Dry-run plan is missing")
    expect(plan).toMatchObject({ opsToPublish: localOps.length, conflicts: 0, backupExists: false })
    expect(repo.head("main")).toBe(repo.initial)
    expect(repo.head(backup)).toBeNull()

    // Lose the acknowledgement AFTER the migration commit has landed.
    let commitCalls = 0
    let migrationCommits = 0
    let loseAck = true
    const landed = repo.transport.commit
    repo.transport.commit = async (...args) => {
      commitCalls++
      const result = await landed(...args)
      if (args[1].message.startsWith("Migrate")) {
        migrationCommits++
        if (loseAck) throw new GitHubError("timeout")
      }
      return result
    }

    await expect(migrateLegacyQueue(repo.transport, load, "Fixture board", plan.approval))
      .rejects.toMatchObject({ code: "timeout" })

    const migrationHead = repo.head("main")!
    expect(migrationHead).not.toBe(repo.initial)
    expect(migrationCommits).toBe(1)
    expect(repo.head(backup)).toBe(repo.initial)
    expect(repo.isAncestor(repo.initial, migrationHead)).toBe(true)
    expect((await repo.read(localConfig.repo, "main", "README.md", migrationHead)).text)
      .toBe("Fixture repository\n")
    const tombstoneAfterAckLoss = (await repo.read(localConfig.repo, "main", localConfig.path, migrationHead)).text
    expect(JSON.parse(tombstoneAfterAckLoss)).toMatchObject({
      schema: "kanban-legacy-retired", index: INDEX_PATH, legacyCommit: repo.initial,
    })
    const indexAfterAckLoss = parseIndex(
      (await repo.read(localConfig.repo, "main", INDEX_PATH, migrationHead)).text)
    if ("error" in indexAfterAckLoss) throw new Error(indexAfterAckLoss.error)
    expect(indexAfterAckLoss.value.projects.map(({ id }) => id)).toEqual([localConfig.boardId])

    const layout = layoutTransport({
      ...peerConfig, transport: repo.transport, projectId: localConfig.boardId,
    } as never)
    const readLayout = async (at: string) => {
      const read = await layout.read(peerConfig.repo, "main", peerConfig.path, at)
      const doc = validateRemote(read.text, peerConfig)
      if ("error" in doc) throw new Error(doc.error)
      return { value: doc.value, sealed: read.sealed, commit: read.commit }
    }

    // The published migration already carries the whole local queue exactly once.
    const migrated = await readLayout(migrationHead)
    expect(allAccepted(migrated.value.accepted, migrated.sealed)).toEqual({
      "peer-replica": { ids: ["peer-replica:1"] },
      "fixture-replica": { ids: localOps.map(({ id }) => id) },
    })
    expect(migrated.value.board.columns.find(({ id }) => id === "todo")?.name).toBe("Todo local")
    expect(migrated.value.board.cards.find(({ id }) => id === "card-a")?.title).toBe("Alpha migrated")

    // A peer publishes newer work on the migrated layout before the retry.
    loseAck = false
    const peerPublished = await publish(layout, peerConfig, peerOps(),
      { value: migrated.value, commit: migrated.commit, sealed: migrated.sealed })
    expect(peerPublished.applied).toEqual(peerOps().map(({ id }) => id))
    expect(peerPublished.conflicts).toEqual([])
    const peerHead = repo.head("main")!
    expect(peerHead).toBe(peerPublished.head)
    expect(peerHead).not.toBe(migrationHead)
    expect(repo.isAncestor(migrationHead, peerHead)).toBe(true)
    expect(repo.countSince(repo.initial, peerHead)).toBe(2)

    // Retry with the unchanged snapshot and original approval: a pure no-op.
    const callsBeforeRetry = commitCalls
    const retry = await migrateLegacyQueue(repo.transport, load, "Fixture board", plan.approval)
    expect(retry).toMatchObject({
      status: "no-op", head: peerHead, backupExists: true,
      pendingOps: localOps.length, alreadyPublishedOps: localOps.length,
      opsToPublish: 0, conflicts: 0, fileCount: 0, files: [],
      existingReplicaReceipts: localOps.length,
    })
    expect(commitCalls).toBe(callsBeforeRetry)
    expect(migrationCommits).toBe(1)
    expect(repo.head("main")).toBe(peerHead)
    expect(repo.head(backup)).toBe(repo.initial)
    expect(repo.countSince(repo.initial, peerHead)).toBe(2)
    expect(repo.isAncestor(repo.initial, peerHead)).toBe(true)

    // Nothing newer was lost or duplicated by the retry.
    expect((await repo.read(localConfig.repo, "main", localConfig.path, peerHead)).text)
      .toBe(tombstoneAfterAckLoss)
    expect((await repo.read(localConfig.repo, "main", "README.md", peerHead)).text)
      .toBe("Fixture repository\n")
    const final = await readLayout(peerHead)
    expect(allAccepted(final.value.accepted, final.sealed)).toEqual({
      "peer-replica": { ids: ["peer-replica:1", "peer-replica:2", "peer-replica:3"] },
      "fixture-replica": { ids: localOps.map(({ id }) => id) },
    })
    expect(final.value.board.columns.find(({ id }) => id === "todo")?.name).toBe("Todo local")
    expect(final.value.board.cards.map(({ id }) => id)).toEqual(["card-a", "card-b"])
    expect(final.value.board.cards.find(({ id }) => id === "card-a")?.title).toBe("Alpha peer")
    expect(final.value.board.cards.find(({ id }) => id === "card-b")?.title).toBe("Beta")
    expect(Object.fromEntries(final.value.board.comments.map((c) => [c.id, c.body]))).toEqual({
      "comment-legacy": "Legacy comment",
      "comment-local": "Local queued comment",
      "comment-peer": "Peer comment after migration",
    })
    expect(final.value.board.links).toEqual([
      { id: "link-a-blocks-b", pair: "pair-1", cardId: "card-a", linkedId: "card-b", type: "blocks" },
      { id: "link-b-blocked-by-a", pair: "pair-1", cardId: "card-b", linkedId: "card-a", type: "blocked_by" },
    ])
    expect(final.value.board.activity.map(({ id }) => id)).toEqual(["activity-legacy"])
    expect(final.value.conflicts).toEqual([])
  } finally {
    rmSync(scratch, { recursive: true, force: true })
    expect(existsSync(scratch)).toBe(false)
  }
}, 30_000)
