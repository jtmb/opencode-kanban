import { closeSync, fstatSync, lstatSync, openSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { readMovedAuthorization } from "../server-store"
import { commitId, repoName, syncIdentifier, targetKey, type SyncConfig } from "./config"
import { SettingsError } from "./settings-store"

type Approval = {
  boardId: string
  repo: SyncConfig["repo"]
  branch: "main"
  migrationCommit: string
}
type MovedAuthorization = Awaited<ReturnType<typeof readMovedAuthorization>>

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value)

// Setup is synchronous. Pin both files before registering either kind of owner.
function load(file: string): Map<string, Approval> {
  const result = new Map<string, Approval>()
  const entry = lstatSync(file, { throwIfNoEntry: false })
  if (!entry) return result
  if (!lstatSync(dirname(file)).isDirectory() || !entry.isFile()) throw new SettingsError()
  const fd = openSync(file, "r")
  try {
    const stat = fstatSync(fd)
    if (entry.dev !== stat.dev || entry.ino !== stat.ino || stat.nlink !== 1 || stat.size > 65536 ||
        process.platform !== "win32" && (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)) throw new SettingsError()
    const data: unknown = JSON.parse(readFileSync(fd, "utf8"))
    if (!object(data) || data.version !== 1 || Object.keys(data).length !== 2 || !object(data.projects)) throw new SettingsError()
    for (const [key, value] of Object.entries(data.projects)) {
      if (!key.trim() || /[\x00-\x1f\x7f]/.test(key) || !object(value) || Object.keys(value).length !== 4 ||
          !syncIdentifier(value.boardId) || value.branch !== "main" || !commitId(value.migrationCommit) ||
          !object(value.repo) || Object.keys(value.repo).length !== 2 ||
          typeof value.repo.id !== "string" || !/^[1-9]\d*$/.test(value.repo.id) ||
          typeof value.repo.nameWithOwner !== "string" || !repoName.test(value.repo.nameWithOwner)) throw new SettingsError()
      result.set(key, { boardId: value.boardId, branch: value.branch, migrationCommit: value.migrationCommit,
        repo: { id: value.repo.id, nameWithOwner: value.repo.nameWithOwner } })
    }
    if (!result.size) throw new SettingsError()
    return result
  } finally { closeSync(fd) }
}

export function movedLayout(file: string, project: string) {
  // The owner installs two independent files. A surviving lock prevents
  // a missing approval from re-enabling root writes even after a restart.
  function approvals() {
    const projects = load(join(dirname(file), "moved-layout.json"))
    const lock = load(join(dirname(file), "moved-layout.lock.json"))
    if (projects.size !== lock.size) throw new SettingsError()
    for (const [key, value] of projects) {
      if (JSON.stringify(value) !== JSON.stringify(lock.get(key))) throw new SettingsError()
    }
    return projects
  }
  let approval: Approval | undefined
  let invalid = false
  try { approval = approvals().get(project) } catch { invalid = true }

  function check(owner?: SyncConfig) {
    if (invalid) throw new SettingsError()
    try {
      const projects = approvals()
      if (JSON.stringify(projects.get(project)) !== JSON.stringify(approval)) throw new SettingsError()
      // A misspelled project key cannot send this same repository back to root.
      if (!approval && owner && [...projects.values()].some(other =>
        other.repo.id === owner.repo.id && other.branch === owner.branch)) throw new SettingsError()
    } catch { throw new SettingsError() }
  }

  function authorize(owner?: SyncConfig, sync?: MovedAuthorization) {
    check(owner)
    if (!approval) return
    const saved = sync?.config
    // Seed records how the creator connected, never permission to run setup again.
    if (!owner || owner.paused || !saved || owner.mode !== saved.mode ||
        (owner.mode !== "join" && owner.mode !== "seed") || owner.approval !== undefined || saved.approval !== undefined ||
        !sync.hasRemoteBoard || !commitId(sync.head) || !sync.hasOpIds ||
        !syncIdentifier(saved.replica.id) || targetKey(owner) !== targetKey(saved) ||
        owner.repoLocal || owner.branch !== approval.branch || owner.boardId !== approval.boardId ||
        owner.repo.id !== approval.repo.id || [owner, saved].some(config =>
          config.repo.nameWithOwner.toLowerCase() !== approval.repo.nameWithOwner.toLowerCase())) throw new SettingsError()
  }

  /**
   * Read-only bootstrap for a brand-new client joining an already-moved board.
   *
   * The paired approvals remain the target authorization, but a fresh client
   * has no saved binding yet, so the bound-client rules above cannot apply.
   * Only a Join is ever accepted here: never a Seed, never a reconnect, and
   * never a client that already carries a connection, receipt, remote snapshot
   * or replica identity. `owner` is optional because a read-only preview may
   * resolve its target from an explicit draft; the bind path requires saved
   * owner settings and its own Join confirmation.
   */
  function authorizeJoin(owner?: SyncConfig, sync?: MovedAuthorization) {
    check(owner)
    if (!approval) return
    // A Join starts from no saved connection at all. A receipt must at least be
    // well formed (an op-ID array), even when both its head and IDs are empty.
    if (sync && (sync.config || sync.head !== null || sync.hasRemoteBoard || !sync.hasOpIds)) throw new SettingsError()
    if (!owner) return
    // A pending setup approval is a Seed/Join setup marker, never a completed
    // Join. It is refused here as well as at bind so preview cannot appear to
    // accept it.
    if (owner.paused || owner.mode !== "join" || owner.repoLocal || owner.approval !== undefined ||
        owner.branch !== approval.branch || owner.boardId !== approval.boardId ||
        owner.repo.id !== approval.repo.id ||
        owner.repo.nameWithOwner.toLowerCase() !== approval.repo.nameWithOwner.toLowerCase()) throw new SettingsError()
  }

  function requireOrdinary(owner?: SyncConfig) {
    check(owner)
    if (approval) throw new Error("The moved layout only supports syncing the existing board.")
  }
  return { approval, authorize, authorizeJoin, requireOrdinary }
}
