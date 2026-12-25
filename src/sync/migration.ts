import { commitId, syncIdentifier, validateConfig, type BoundSyncConfig } from "./config"
import { GitHubError, MAX_COMMIT_BYTES, MAX_COMMIT_FILES, replayPending, validateRemote, type FileChange, type GitHubTransport, type RemoteDocument } from "./github"
import { allAccepted, appendEpochs, loadBoardEpochs, preservesReceipts, splitAccepted } from "./epochs"
import { BOARD_DIR, INDEX_PATH, LEGACY_PATH, addProject, emptyIndex, encodeIndex, entryById, parseIndex } from "./layout"
import { encodeBoardFile, validateBoardFile, wireDocument } from "./library"
import { NestedLayoutError, nestedLayoutPaths } from "./nested-layout"
import { fingerprint, stableStringify } from "./projection"
import { MAX_ACCEPTED_IDS, operationId, receiptFor, type Accepted } from "./receipts"
import type { PendingOp } from "./changes"

type MigrationTransport = Pick<GitHubTransport, "repo" | "head" | "read" | "commit" | "assertDescendant"> &
  Required<Pick<GitHubTransport, "proveAbsent" | "createBackupBranch">>
export type MigrationSnapshot = {
  config: BoundSyncConfig
  receiptHead: string | null
  pending: readonly PendingOp[]
  priorAccepted?: Accepted
  // An offline/operator apply must establish that this same saved record is still current.
  revision: string
}

// Deliberately not a board schema: pre-index readers only accept schema 2.
// Bind the marker to the exact old commit and blob kept by the backup branch.
const tombstone = (boardId: string, head: string, blob: string) => stableStringify({
  schema: "kanban-legacy-retired",
  boardId,
  index: INDEX_PATH,
  legacyCommit: head,
  legacyBlob: blob,
  message: "This Kanban board moved. See boards/index.json and update your Kanban client.",
})

export async function migrateLegacyQueue(
  transport: MigrationTransport,
  load: () => Promise<MigrationSnapshot>,
  name: string,
  approvedPlan?: string,
) {
  const snapshot = await load()
  const { pending, receiptHead } = snapshot
  const { repo, branch, path, boardId, paused } = validateConfig(snapshot.config)
  const replica = snapshot.config.replica.id
  if (path !== LEGACY_PATH || !syncIdentifier(replica) || (receiptHead !== null && !commitId(receiptHead)) ||
      new Set(pending.map((op) => op.id)).size !== pending.length ||
      pending.some((op) => operationId(op.id)?.replicaId !== replica || operationId(op.id)?.seq !== op.seq)) {
    throw new GitHubError("unsafe")
  }
  const metadata = await transport.repo(repo)
  if (metadata.id !== repo.id || !metadata.private) throw new GitHubError("unsafe")
  if (metadata.defaultBranch !== branch) throw new GitHubError("not_default_branch")
  const head = await transport.head(repo, branch)
  if (!head || !commitId(head)) throw new GitHubError("missing")
  // A migration writes the root layout (index, board and legacy tombstone). A
  // layout already under `.kanban/` at this head means the owner must Join it
  // instead; refuse before any plan, backup or write is prepared.
  const nested = await nestedLayoutPaths({ transport, repo, branch }, head)
  if (nested.length) throw new NestedLayoutError(nested)
  if (receiptHead && receiptHead !== head) await transport.assertDescendant(repo, receiptHead, head)
  const backupBranch = `kanban-legacy-backup/${boardId}`
  const backup = await transport.head(repo, backupBranch)
  const read = async (file: string, at = head, fromBranch = branch) => {
    try {
      const result = await transport.read(repo, fromBranch, file, at)
      if (result.commit !== at) throw new GitHubError("unsafe")
      return result
    } catch (error) {
      if (!(error instanceof GitHubError) || error.code !== "missing") throw error
    }
  }

  const report = {
    repository: repo.nameWithOwner, branch, boardId, head, backupBranch, backupExists: backup !== null,
    pendingOps: pending.length, alreadyPublishedOps: 0, opsToPublish: 0, conflicts: 0, existingRemoteConflicts: 0,
    replayedOps: 0, existingReplicaReceipts: 0, projectedReplicaReceipts: 0, replicaReceiptLimit: MAX_ACCEPTED_IDS,
    activeReplicaReceipts: 0, sealedEpochsToWrite: 0,
    fileCount: 0, files: [] as string[],
  }
  const refuse = (reason: string) => ({ ...report, status: "refused" as const, reason })
  const legacy = await read(path)
  if (!legacy) return refuse("legacy_board_missing")
  const index = await read(INDEX_PATH)
  let base: RemoteDocument
  if (index) {
    // Never graft onto an existing layout or overwrite a partial migration.
    const parsed = parseIndex(index.text)
    const entry = "value" in parsed ? entryById(parsed.value, boardId) : undefined
    if ("error" in parsed || !entry || !backup || backup === head) return refuse("existing_layout_without_migration_backup")
    const saved = await read(entry.file)
    if (!saved) return refuse("registered_board_missing")
    const checked = validateBoardFile(saved.text, { projectId: boardId })
    if ("error" in checked || checked.value.projectName !== entry.name || checked.value.boardId !== boardId) {
      return refuse("registered_board_mismatch")
    }
    await transport.assertDescendant(repo, backup, head)
    const backedUp = await read(path, backup, backupBranch)
    if (!backedUp || "error" in validateRemote(backedUp.text, { boardId }) ||
        await read(INDEX_PATH, backup, backupBranch)) {
      return refuse("migration_backup_mismatch")
    }
    if (legacy.text !== tombstone(boardId, backup, backedUp.blob)) return refuse("legacy_tombstone_mismatch")
    try {
      const sealed = await loadBoardEpochs(boardId, checked.value.epochCount, parsed.value.receiptEpochs,
        async (epochPath) => (await read(epochPath))?.text)
      base = { ...wireDocument(checked.value), schema: 2, accepted: allAccepted(checked.value.accepted, sealed) }
      report.activeReplicaReceipts = receiptFor(checked.value.accepted, replica)?.ids.length ?? 0
    } catch { return refuse("invalid_receipt_epoch") }
  } else {
    const old = validateRemote(legacy.text, { boardId })
    if ("error" in old) return refuse(`legacy_board_${old.error}`)
    base = old.value
    // Prove the whole namespace is absent (including blobs, symlinks and unindexed files).
    await transport.proveAbsent(repo, BOARD_DIR, head)
    if (backup && backup !== head) return refuse("migration_backup_mismatch")
  }
  const priorIds = new Set(receiptFor(base.accepted, replica)?.ids)
  report.alreadyPublishedOps = pending.filter((op) => priorIds.has(op.id)).length
  if (!preservesReceipts(snapshot.priorAccepted, base.accepted) ||
      Object.values(snapshot.priorAccepted ?? {}).some((prior) => "floor" in prior && prior.floor !== 0)) {
    return refuse("saved_receipts_not_preserved")
  }
  report.existingReplicaReceipts = receiptFor(base.accepted, replica)?.ids.length ?? 0
  report.projectedReplicaReceipts = report.existingReplicaReceipts
  report.existingRemoteConflicts = base.conflicts.length
  const queuedIds = new Set(pending.map((op) => op.id))
  report.conflicts = new Set(base.conflicts.filter((c) => queuedIds.has(c.opId)).map((c) => c.opId)).size
  if (index) {
    if (report.conflicts) return refuse("pending_operation_conflict")
    return report.alreadyPublishedOps === pending.length
      ? { ...report, status: "no-op" as const }
      : refuse("existing_layout_has_unpublished_ops")
  }

  const replay = replayPending(base, replica, pending)
  report.replayedOps = replay.applied.length
  report.projectedReplicaReceipts += replay.applied.length
  report.conflicts += replay.conflicts.length
  if (report.conflicts) return refuse("pending_operation_conflict")
  if (replay.applied.length + report.alreadyPublishedOps !== pending.length) return refuse("incomplete_replay")
  let split, epochs
  try {
    split = replay.applied.length ? splitAccepted(base.accepted, replica, replay.applied) : { active: base.accepted, batches: [] }
    epochs = appendEpochs([], boardId, split.batches)
  } catch { return refuse("receipt_epoch_limits") }
  for (const item of epochs.files) await transport.proveAbsent(repo, item.path, head)
  const added = addProject(emptyIndex(replay.updatedAt), { id: boardId, name }, replay.updatedAt)
  if ("error" in added) return refuse(added.error)
  let files: FileChange[]
  try {
    files = [
      { path: INDEX_PATH, text: encodeIndex(epochs.epochCount
        ? { ...added.index, schema: 3, receiptEpochs: epochs.refs } : added.index) },
      { path: added.entry.file, text: encodeBoardFile({
        ...base, projectId: boardId, projectName: added.entry.name, version: 1,
        board: replay.board, accepted: split.active, updatedAt: replay.updatedAt,
        ...(epochs.epochCount && { epochCount: epochs.epochCount }),
      }) },
      ...epochs.files,
      { path, text: tombstone(boardId, head, legacy.blob) },
    ]
  } catch {
    return refuse("resulting_layout_invalid_or_oversize")
  }
  // Compare the exact serialized result, not just the number of edits.
  const checked = validateBoardFile(files[1]!.text, { projectId: boardId })
  if ("error" in checked || files.length > MAX_COMMIT_FILES ||
      files.reduce((bytes, file) => bytes + Buffer.byteLength(file.text), 0) > MAX_COMMIT_BYTES) return refuse("resulting_layout_invalid_or_oversize")
  const generated = new Map(epochs.files.map((file) => [file.path, file.text]))
  const sealed = await loadBoardEpochs(boardId, checked.value.epochCount, epochs.refs, async (path) => generated.get(path))
  const complete = allAccepted(checked.value.accepted, sealed)
  const completeIds = new Set(receiptFor(complete, replica)?.ids)
  if (!preservesReceipts(base.accepted, complete) || pending.some((op) => !completeIds.has(op.id))) return refuse("incomplete_replay")
  report.activeReplicaReceipts = receiptFor(split.active, replica)?.ids.length ?? 0
  report.sealedEpochsToWrite = epochs.epochCount
  report.opsToPublish = replay.applied.length
  report.files = files.map((file) => file.path)
  report.fileCount = files.length
  const approval = fingerprint({ repo, branch, head, backupBranch, revision: snapshot.revision, files })
  if (approvedPlan === undefined) return { ...report, status: "dry-run" as const, approval }
  if (!paused) return refuse("pause_sync_and_stop_local_writers_before_apply")
  if (approvedPlan !== approval) return refuse("approved_plan_changed")
  const recheckLocal = async () => stableStringify(await load()) === stableStringify(snapshot)
  if (!await recheckLocal()) return refuse("local_queue_changed")
  if (await transport.head(repo, branch) !== head) return refuse("branch_head_changed")
  if (!backup) await transport.createBackupBranch(repo, backupBranch, head)
  if (await transport.head(repo, backupBranch) !== head) return refuse("migration_backup_mismatch")
  if (!await recheckLocal()) return refuse("local_queue_changed")
  const written = await transport.commit(repo, { branch, expectedHead: head, files, message: "Migrate legacy Kanban board and queued edits" })
  if (!commitId(written.head) || written.head === head) throw new GitHubError("unsafe")
  return { ...report, status: "applied" as const, backupExists: true, publishedHead: written.head }
}
