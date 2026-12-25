// Run with npx --yes bun. The only write target is a newly created local bare mirror.
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { commitId, syncIdentifier } from "../src/sync/config"
import { GitHubError, validateRemote, type CommitRequest } from "../src/sync/github"
import { boardLibrary } from "../src/sync/library"
import { migrateLegacyQueue, type MigrationSnapshot } from "../src/sync/migration"
import { NestedLayoutError } from "../src/sync/nested-layout"
import { operationId, receiptFor } from "../src/sync/receipts"
import { withSnapshot } from "./migrate-legacy-sync"

async function rehearse(id: string, name: string, through?: number) {
  const saved = await withSnapshot(id, (load) => load())
  const pending = through === undefined ? saved.pending : saved.pending.filter((op) => op.seq <= through)
  assert(pending.length > 0 && (through === undefined || pending.at(-1)?.seq === through), "requested queue prefix not found")
  if (through !== undefined) {
    assert(pending.every((op, i) => op.seq === through - pending.length + i + 1), "requested queue prefix is not contiguous")
  }
  const scratch = mkdtempSync(join(tmpdir(), "kanban-legacy-rehearsal-"))
  const bare = join(scratch, "remote.git")
  const queue = join(scratch, "queue.json")
  const { repo, branch, path } = saved.config
  const refs = (name: string) => `refs/heads/${name}`
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  const run = (args: string[], input?: string, network = false) => spawnSync("git", args, {
    cwd: scratch, windowsHide: true, encoding: "utf8", input, timeout: 60_000, maxBuffer: 4 * 1024 * 1024,
    env: { ...env, GIT_TERMINAL_PROMPT: "0", ...(!network && {
      GIT_INDEX_FILE: join(scratch, "rehearsal.index"), GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      GIT_AUTHOR_NAME: "Local rehearsal", GIT_AUTHOR_EMAIL: "rehearsal@example.invalid",
      GIT_COMMITTER_NAME: "Local rehearsal", GIT_COMMITTER_EMAIL: "rehearsal@example.invalid",
    }) },
  })
  const local = (args: string[], input?: string) => run(["--git-dir", bare, ...args], input)
  const git = (args: string[], input?: string) => {
    const result = local(args, input)
    assert.equal(result.status, 0, `local Git ${args[0]} failed`)
    return result.stdout
  }
  const head = (name: string) => {
    const result = local(["rev-parse", "--verify", "--quiet", refs(name)])
    if (result.status === 1) return null
    assert.equal(result.status, 0, "cannot read a mirror branch")
    const oid = result.stdout.trim()
    assert(commitId(oid), "invalid mirror branch commit")
    return oid
  }
  const lookup = (at: string, file: string) => git(["ls-tree", at, "--", file])
  const read = async (_repo: unknown, name: string, file: string, at = head(name)!) => {
    if (!lookup(at, file)) throw new GitHubError("missing")
    return { text: git(["show", `${at}:${file}`]), commit: at, blob: git(["rev-parse", `${at}:${file}`]).trim() }
  }
  const transport: Parameters<typeof migrateLegacyQueue>[0] = {
    async repo() { return { id: repo.id, private: true, defaultBranch: git(["symbolic-ref", "--short", "HEAD"]).trim() } },
    async head(_repo, name) { return head(name) },
    read,
    async proveAbsent(_repo, file, at) {
      if (lookup(at, file)) throw new GitHubError("unsafe")
    },
    async assertDescendant(_repo, previous, current) {
      if (local(["merge-base", "--is-ancestor", previous, current]).status !== 0) throw new GitHubError("unsafe")
    },
    async createBackupBranch(_repo, name, at) {
      git(["update-ref", refs(name), at, "0".repeat(40)])
    },
    async commit(_repo, request: CommitRequest) {
      assert.equal(head(`kanban-legacy-backup/${id}`), request.expectedHead, "backup not anchored before write")
      assert(request.files, "expected one atomic multi-file commit")
      git(["read-tree", request.expectedHead])
      const entries = request.files.map(({ path, text }) => {
        assert(/^[a-z0-9/.-]+$/.test(path), "invalid output path")
        return `100644 ${git(["hash-object", "-w", "--stdin"], text).trim()}\t${path}\n`
      })
      git(["update-index", "--index-info"], entries.join(""))
      const tree = git(["write-tree"]).trim()
      const next = git(["commit-tree", tree, "-p", request.expectedHead, "-m", request.message]).trim()
      if (local(["update-ref", refs(request.branch), next, request.expectedHead]).status !== 0) throw new GitHubError("conflict")
      return { head: next }
    },
  }
  try {
    assert.equal(run(["clone", "--mirror", "--", `https://github.com/${repo.nameWithOwner}.git`, bare], undefined, true).status, 0,
      "read-only Git mirror clone failed")
    // Remove all network remotes before any application; this process never pushes.
    git(["config", "--remove-section", "remote.origin"])
    assert(!git(["remote"]).trim(), "mirror must have no network remotes")
    writeFileSync(queue, JSON.stringify({ ...saved, pending, config: { ...saved.config, paused: true } }),
      { flag: "wx", mode: 0o600 })
    const load = async () => JSON.parse(readFileSync(queue, "utf8")) as MigrationSnapshot
    const original = head(branch)
    if (!original) throw new Error("mirror has no default branch commit")
    const oldFile = await read(repo, branch, path, original)
    const legacy = validateRemote(oldFile.text, { boardId: id })
    if ("error" in legacy) throw new Error("legacy board failed validation")
    const plan = await migrateLegacyQueue(transport, load, name)
    if (plan.status !== "dry-run") throw new Error(`mirror planning failed: ${plan.status}`)
    const applied = await migrateLegacyQueue(transport, load, name, plan.approval)
    if (applied.status !== "applied") throw new Error(`mirror apply failed: ${applied.status}`)
    console.log(JSON.stringify(applied, null, 2))
    const lib = boardLibrary({ transport, branch, repo })
    const result = await lib.read(id)
    const { replica } = saved.config
    const before = Object.values(legacy.value.accepted).flatMap(({ ids }) => ids)
    const after = new Set(Object.values(result.accepted).flatMap(({ ids }) => ids))
    assert(before.every((id) => after.has(id)), "a prior receipt was lost")
    assert(pending.every((op) => after.has(op.id)), "a pending receipt was lost")
    assert.equal(after.size, new Set([...before, ...pending.map(({ id }) => id)]).size, "unexpected receipts")
    assert.equal(head(applied.backupBranch), original, "old head missing from backup")
    assert.equal((await read(repo, applied.backupBranch, path)).blob, oldFile.blob, "legacy blob changed on backup")
    const retired = await read(repo, branch, path)
    assert.deepEqual(validateRemote(retired.text, { boardId: id }), { error: "schema" }, "legacy board remains readable")
    assert.equal(JSON.parse(retired.text).index, "boards/index.json", "missing tombstone pointer")
    const repeat = await migrateLegacyQueue(transport, load, name, plan.approval)
    assert.equal(repeat.status, "no-op", "repeat must not write")
    assert.equal(head(branch), applied.publishedHead, "repeat changed the head")
    console.log(JSON.stringify({
      sourceQueueAtRead: saved.pending.length, queueSnapshotOps: pending.length, firstSequence: operationId(pending[0]!.id)?.seq,
      lastSequence: operationId(pending.at(-1)!.id)?.seq, ...(through !== undefined && { contiguousPrefixVerified: true }),
      priorReceiptsPreserved: before.length, pendingReceiptsPublished: pending.length,
      totalReplicaReceipts: receiptFor(result.accepted, replica.id)?.ids.length, repeat: repeat.status,
      repeatFilesWritten: repeat.fileCount, backupVerified: true, legacyPathRetired: true, networkRemotes: 0,
    }, null, 2))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
    assert(!existsSync(scratch), "rehearsal temp directory was not removed")
    console.log("Mirror and private queue snapshot removed.")
  }
}

try {
  const [id, name, throughText, ...extra] = process.argv.slice(2)
  const through = throughText === undefined ? undefined : Number(throughText)
  if (!syncIdentifier(id) || !name || extra.length || (through !== undefined && (!Number.isSafeInteger(through) || through < 1))) {
    throw new Error('Usage: npx --yes bun scripts/rehearse-legacy-sync.ts <board-id> "<board-name>" [last-sequence]')
  }
  await rehearse(id, name, through)
} catch (error) {
  console.error(error instanceof assert.AssertionError || error instanceof GitHubError || error instanceof NestedLayoutError
    ? error.message.split("\n")[0] : "Migration rehearsal could not safely finish.")
  process.exitCode = 1
}
