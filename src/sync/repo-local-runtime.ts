/**
 * Runtime wiring for the opt-in repository-local `.kanban/` checkpoint.
 *
 * The approval is owner-controlled and lives outside any repository, in a file
 * separate from the GitHub sync settings. An entry is honoured only for an exact
 * project key whose value is an absolute checkout path that resolves to this
 * plugin instance's own checkout. An absent entry is inert: no repository is
 * opened and nothing is read or written.
 *
 * For an approved project the checkpoint follows committed Board versions from
 * the GUI/tools (BoardChanged) and from remote applies (the sync worker's
 * changed callback). A BoardChanged event for another project is refused, never
 * redirected. On startup the checkpoint is hydrated from the authoritative
 * saved board only: the repository file is never read or adopted, an empty board
 * is never seeded, an ignore rule is never added, and no sync is started or
 * published. This module writes no settings and touches no existing binding.
 *
 * The same owner file may also carry an optional GitHub identity. The
 * source-only `resolveRepoLocalRemote` reader reports that identity on the
 * fixed `kanban/data` branch only after the exact project key, real checkout,
 * Git root and ignored snapshot checks pass. It performs no GitHub request,
 * creates no branch, reads or writes no sync binding, starts no checkpoint and
 * seeds nothing. A checkout-only approval stays local-only.
 */
import { constants } from "node:fs"
import { lstat, open, realpath, type FileHandle } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve } from "node:path"
import type { ServerStore } from "../server-store"
import { read as readSavedBoard } from "../server-store"
import { repoName } from "./config"
import { syncHome } from "./paths"
import { openRepoLocal, RepoLocalError, type GitRunner, type RepoLocalFileSystem, type RepoLocalSnapshot } from "./repo-local"
import { KANBAN_DATA_BRANCH, type RepoIdentity } from "./repo-local-remote"
import {
  startRepoLocalCheckpoint,
  type AuthoritativeBoardRead,
  type CheckpointDiagnostic,
  type CheckpointOrigin,
  type CheckpointScheduler,
  type CheckpointStatus,
  type RepoLocalCheckpoint,
} from "./repo-local-checkpoint"

/** Owner-private approval file, beside but separate from `sync.json`. */
export const REPO_LOCAL_SETTINGS_FILE = "repo-local.json"
export const MAX_REPO_LOCAL_SETTINGS_BYTES = 64 * 1024
const MAX_KEY_LENGTH = 4096
const RESERVED_KEYS = new Set(["__proto__", "prototype", "constructor"])

export const repoLocalSettingsFile = () => join(syncHome(), REPO_LOCAL_SETTINGS_FILE)

/** The optional approved GitHub identity. The data branch is never configurable. */
export type RepoLocalRepoApproval = { id: string; nameWithOwner: string }
export type RepoLocalApproval = { checkout: string; repo?: RepoLocalRepoApproval }
export type RepoLocalSettingsRead =
  | { state: "absent" }
  | { state: "invalid"; reason: "unreadable" | "too_large" | "schema" }
  | { state: "settings"; projects: Record<string, RepoLocalApproval> }

export type RepoLocalDiagnosticCode =
  | "settings_invalid"
  | "checkout_mismatch"
  | "repository_unavailable"
  | "hydrate_failed"
  | "invalid_event"
  | CheckpointDiagnostic["code"]

/** A host-safe report: a project key, a code and a fixed message, never a board or card. */
export type RepoLocalDiagnostic = {
  project: string
  code: RepoLocalDiagnosticCode
  message: string
  revision?: number
  attempt?: number
  nextRetryAt?: number
}

export type RepoLocalRuntimeOptions = {
  /** The exact board key this plugin instance is bound to. */
  project: string
  store: ServerStore
  /** The checkout this instance resolved; an approval must point at the same real directory. */
  checkout: string
  /** Tests may point at a temporary owner file; this module never writes it. */
  file?: string
  scheduler?: CheckpointScheduler
  maxAttempts?: number
  backoffMs?: readonly number[]
  onDiagnostic?: (diagnostic: RepoLocalDiagnostic) => void
}

/**
 * The verified remote authority of one exact project and checkout. It is a
 * plain description: no transport, branch or binding has been created.
 */
export type RepoLocalRemoteAuthority = {
  readonly project: string
  readonly checkout: string
  readonly repo: RepoIdentity
  /** Always the dedicated data branch; it is never read from settings. */
  readonly branch: typeof KANBAN_DATA_BRANCH
}

export type RepoLocalRemoteOptions = {
  /** The exact board key this plugin instance is bound to. */
  project: string
  /** The checkout this instance resolved; the approval must name the same real directory. */
  checkout: string
  /** Tests may point at a temporary owner file; this module never writes it. */
  file?: string
  git?: GitRunner
  fs?: RepoLocalFileSystem
  onDiagnostic?: (diagnostic: RepoLocalDiagnostic) => void
}

export type RepoLocalRuntimeHandle = {
  readonly project: string
  /** False when no owner approval applies: every notification is refused. */
  readonly approved: boolean
  /** A BoardChanged event is a source only for this handle's exact project. */
  notifyBoardChanged(event: { projectID: string; version: number }): boolean
  /** A committed Board version from the sync worker already scoped to this project. */
  notifyCommitted(revision: number, origin?: CheckpointOrigin): boolean
  status(): CheckpointStatus | undefined
  idle(): Promise<void>
  release(): Promise<void>
}

const validProjectKey = (key: string) =>
  typeof key === "string" && key.length <= MAX_KEY_LENGTH && !!key.trim() &&
  !/[\x00-\x1f\x7f]/.test(key) && !RESERVED_KEYS.has(key)

const checkoutPath = (value: unknown): string | undefined => {
  if (typeof value !== "string" || !value || value.length > MAX_KEY_LENGTH || value !== value.trim() ||
      /[\x00-\x1f\x7f]/.test(value) || !isAbsolute(value)) return undefined
  return resolve(value)
}

// GitHub's numeric repository ID, without a sign, leading zero or fraction.
const numericRepoId = /^[1-9]\d*$/
const MAX_REPO_ID_LENGTH = 32
const MAX_REPO_NAME_LENGTH = 512

/** A strict `{ id, nameWithOwner }` object; any other key or shape is refused. */
const repoApproval = (value: unknown): RepoLocalRepoApproval | undefined => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if (Object.keys(raw).length !== 2 || !Object.hasOwn(raw, "id") || !Object.hasOwn(raw, "nameWithOwner")) {
    return undefined
  }
  const { id, nameWithOwner } = raw
  if (typeof id !== "string" || id.length > MAX_REPO_ID_LENGTH || !numericRepoId.test(id)) return undefined
  if (typeof nameWithOwner !== "string" || nameWithOwner.length > MAX_REPO_NAME_LENGTH ||
      nameWithOwner !== nameWithOwner.trim() || !repoName.test(nameWithOwner)) return undefined
  return { id, nameWithOwner }
}

const READ_BLOCK = 64 * 1024

/** Read at most maxBytes + 1 so a file that grew after lstat is still bounded. */
async function readBounded(handle: FileHandle, maxBytes: number): Promise<Buffer | "too_large"> {
  const chunks: Buffer[] = []
  let total = 0
  while (total <= maxBytes) {
    const size = Math.min(READ_BLOCK, maxBytes + 1 - total)
    if (size <= 0) break
    const buffer = Buffer.alloc(size)
    const { bytesRead } = await handle.read(buffer, 0, size, total)
    if (!bytesRead) break
    chunks.push(buffer.subarray(0, bytesRead))
    total += bytesRead
  }
  return total > maxBytes ? "too_large" : Buffer.concat(chunks, total)
}

/**
 * Read the owner's approvals with a strict shape and size. Only a missing file
 * is absent; every other failure is invalid and can never enable a checkpoint.
 * The file is opened without following a final link where the platform has
 * O_NOFOLLOW, the opened file is verified against the inspected entry, and the
 * read is bounded even if the file grows afterwards.
 */
export async function readRepoLocalSettings(file: string): Promise<RepoLocalSettingsRead> {
  let entry
  try {
    entry = await lstat(file)
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
      ? { state: "absent" }
      : { state: "invalid", reason: "unreadable" }
  }
  if (entry.isSymbolicLink() || !entry.isFile() || entry.nlink !== 1) return { state: "invalid", reason: "unreadable" }
  if (entry.size > MAX_REPO_LOCAL_SETTINGS_BYTES) return { state: "invalid", reason: "too_large" }
  let handle: FileHandle | undefined
  try {
    if (!(await lstat(dirname(file))).isDirectory()) return { state: "invalid", reason: "unreadable" }
    // Windows has no O_NOFOLLOW; its lstat link check above stays the guard.
    const flags = constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW ?? 0)
    handle = await open(file, flags)
    const opened = await handle.stat()
    if (!opened.isFile() || opened.nlink !== 1 ||
        (entry.ino !== 0 && opened.ino !== 0 && (entry.dev !== opened.dev || entry.ino !== opened.ino))) {
      return { state: "invalid", reason: "unreadable" }
    }
    if (opened.size > MAX_REPO_LOCAL_SETTINGS_BYTES) return { state: "invalid", reason: "too_large" }
    const bytes = await readBounded(handle, MAX_REPO_LOCAL_SETTINGS_BYTES)
    if (bytes === "too_large") return { state: "invalid", reason: "too_large" }
    let text: string
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    } catch {
      return { state: "invalid", reason: "unreadable" }
    }
    const value: unknown = JSON.parse(text)
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        Object.keys(value).length !== 2 || (value as Record<string, unknown>).version !== 1) {
      return { state: "invalid", reason: "schema" }
    }
    const projects = (value as Record<string, unknown>).projects
    if (!projects || typeof projects !== "object" || Array.isArray(projects)) {
      return { state: "invalid", reason: "schema" }
    }
    const approved: Record<string, RepoLocalApproval> = {}
    for (const [key, raw] of Object.entries(projects)) {
      if (!validProjectKey(key) || !raw || typeof raw !== "object" || Array.isArray(raw)) {
        return { state: "invalid", reason: "schema" }
      }
      const entry = raw as Record<string, unknown>
      const keys = Object.keys(entry)
      // `checkout` is the local-only approval; `repo` is the one optional
      // remote identity. Nothing else, including a branch, is owner-settable.
      if (!Object.hasOwn(entry, "checkout") || keys.length > 2 ||
          keys.some((name) => name !== "checkout" && name !== "repo")) {
        return { state: "invalid", reason: "schema" }
      }
      const checkout = checkoutPath(entry.checkout)
      if (!checkout) return { state: "invalid", reason: "schema" }
      if (!Object.hasOwn(entry, "repo")) {
        approved[key] = { checkout }
        continue
      }
      const repo = repoApproval(entry.repo)
      if (!repo) return { state: "invalid", reason: "schema" }
      approved[key] = { checkout, repo }
    }
    return { state: "settings", projects: approved }
  } catch {
    return { state: "invalid", reason: "unreadable" }
  } finally {
    await handle?.close().catch(() => {})
  }
}

const samePath = (left: string, right: string) =>
  process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right

/** The approved path must resolve to the same real directory this instance serves. */
async function matchingCheckout(approved: string, checkout: string): Promise<string | undefined> {
  try {
    const [left, right] = await Promise.all([realpath(approved), realpath(checkout)])
    return samePath(left, right) ? right : undefined
  } catch {
    return undefined
  }
}

/**
 * Read the owner's remote authority for one exact project and checkout.
 *
 * A remote scope is returned only when the approval names this exact project
 * key, its checkout resolves to the same real directory this instance serves,
 * the Git working-tree root can be verified and `.kanban/` is already ignored.
 * A checkout-only approval is local-only and returns undefined. Nothing is
 * written: no settings, branch, binding, checkpoint or seed is created, and no
 * GitHub request is made.
 */
export async function resolveRepoLocalRemote(options: RepoLocalRemoteOptions): Promise<RepoLocalRemoteAuthority | undefined> {
  const project = typeof options?.project === "string" ? options.project : ""
  if (!project || typeof options.checkout !== "string" || !options.checkout) return undefined
  const report = (code: RepoLocalDiagnosticCode, message: string) => {
    try { options.onDiagnostic?.({ project, code, message }) } catch { /* a diagnostic sink cannot break resolution */ }
  }
  const settings = await readRepoLocalSettings(options.file ?? repoLocalSettingsFile())
  if (settings.state === "absent") return undefined
  if (settings.state === "invalid") {
    report("settings_invalid", "The repository checkpoint settings are unreadable or invalid; no remote scope was resolved.")
    return undefined
  }
  if (!Object.hasOwn(settings.projects, project)) return undefined
  const approval = settings.projects[project]!
  // A checkout-only approval is deliberately local-only; it never becomes remote.
  if (!approval.repo) return undefined
  const checkout = await matchingCheckout(approval.checkout, options.checkout)
  if (!checkout) {
    report("checkout_mismatch", "The approved checkout does not match this project; no remote scope was resolved.")
    return undefined
  }
  try {
    // The existing snapshot checks own the Git root, containment and ignore
    // rules. Opening is read-only; the snapshot is never read from or written.
    await openRepoLocal({
      cwd: checkout, boardKey: project,
      ...(options.git && { git: options.git }),
      ...(options.fs && { fs: options.fs }),
    })
  } catch (error) {
    report("repository_unavailable", error instanceof RepoLocalError
      ? error.message
      : "The repository board is unavailable; no remote scope was resolved.")
    return undefined
  }
  return Object.freeze({
    project,
    checkout,
    repo: Object.freeze({ ...approval.repo }),
    branch: KANBAN_DATA_BRANCH,
  })
}

const defaultDiagnostic = (diagnostic: RepoLocalDiagnostic) => {
  console.warn(`[kanban] repository checkpoint (${diagnostic.code}): ${diagnostic.message}`)
}

type Owner = {
  read: AuthoritativeBoardRead
  diagnose: (diagnostic: RepoLocalDiagnostic) => void
}

type Entry = {
  key: string
  project: string
  checkout: string
  checkpoint: RepoLocalCheckpoint
  owners: Set<Owner>
  current: () => Owner
  hydrated: boolean
}

// One checkpoint writer per plugin project and owner settings file. Every
// location of the same project joins the same coordinator.
const active = new Map<string, Entry>()
const opening = new Map<string, Promise<Entry | undefined>>()
const draining = new Map<string, Promise<void>>()

function diagnoseEntry(entry: Entry, diagnostic: RepoLocalDiagnostic) {
  for (const owner of [...entry.owners]) {
    try { owner.diagnose(diagnostic) } catch { /* a diagnostic sink cannot break checkpointing */ }
  }
}

const fromCheckpoint = (project: string, diagnostic: CheckpointDiagnostic): RepoLocalDiagnostic => ({
  project,
  code: diagnostic.code,
  message: diagnostic.message,
  revision: diagnostic.revision,
  ...(diagnostic.attempt !== undefined && { attempt: diagnostic.attempt }),
  ...(diagnostic.nextRetryAt !== undefined && { nextRetryAt: diagnostic.nextRetryAt }),
})

async function approvedCheckout(options: RepoLocalRuntimeOptions, file: string, owner: Owner): Promise<string | undefined> {
  const project = options.project
  const report = (code: RepoLocalDiagnosticCode, message: string) => {
    try { owner.diagnose({ project, code, message }) } catch { /* a diagnostic sink cannot break checkpointing */ }
  }
  const settings = await readRepoLocalSettings(file)
  if (settings.state === "absent") return undefined
  if (settings.state === "invalid") {
    report("settings_invalid", "The repository checkpoint settings are unreadable or invalid; no checkpoint was started.")
    return undefined
  }
  if (!Object.hasOwn(settings.projects, project)) return undefined
  const checkout = await matchingCheckout(settings.projects[project]!.checkout, options.checkout)
  if (!checkout) {
    report("checkout_mismatch", "The approved checkout does not match this project; no checkpoint was started.")
    return undefined
  }
  return checkout
}

async function createEntry(options: RepoLocalRuntimeOptions, owner: Owner, key: string, checkout: string): Promise<Entry | undefined> {
  const project = options.project
  let snapshot: RepoLocalSnapshot
  try {
    snapshot = await openRepoLocal({ cwd: checkout, boardKey: project })
  } catch (error) {
    try {
      owner.diagnose({
        project, code: "repository_unavailable",
        message: error instanceof RepoLocalError ? error.message : "The repository board is unavailable; no checkpoint was started.",
      })
    } catch { /* a diagnostic sink cannot break checkpointing */ }
    return undefined
  }

  const owners = new Set<Owner>([owner])
  let entry: Entry
  const checkpoint = startRepoLocalCheckpoint({
    project,
    // Only the serialized write is used. The repository file is never read or adopted.
    snapshot: { write: (board) => snapshot.write(board) },
    read: (request) => entry.current().read(request),
    ...(options.scheduler && { scheduler: options.scheduler }),
    ...(options.maxAttempts !== undefined && { maxAttempts: options.maxAttempts }),
    ...(options.backoffMs && { backoffMs: options.backoffMs }),
    onDiagnostic: (diagnostic) => {
      const mapped = fromCheckpoint(project, diagnostic)
      for (const candidate of [...owners]) {
        try { candidate.diagnose(mapped) } catch { /* ignore */ }
      }
    },
  })
  entry = {
    key,
    project,
    checkout,
    checkpoint,
    owners,
    // Prefer the newest owner: a reload creates a fresh store, and an older
    // location may already be closed.
    current: () => {
      let chosen = owner
      for (const candidate of owners) chosen = candidate
      return chosen
    },
    hydrated: false,
  }
  return entry
}

/** Read this project's saved board. It is the only source of repository content. */
const authoritative = (store: ServerStore): AuthoritativeBoardRead => async ({ project }) => {
  const current = await readSavedBoard(store, project)
  if (!current) throw new Error("No saved board exists for this project.")
  if (current.error) throw new Error("The saved board is unreadable.")
  return { project, revision: current.version, board: current.board }
}

async function hydrate(entry: Entry, store: ServerStore) {
  if (entry.hydrated) return
  entry.hydrated = true
  let current: Awaited<ReturnType<typeof readSavedBoard>>
  try {
    current = await readSavedBoard(store, entry.project)
  } catch {
    diagnoseEntry(entry, { project: entry.project, code: "hydrate_failed",
      message: "The saved board could not be read; no repository checkpoint was queued." })
    return
  }
  if (!current) return
  if (current.error) {
    diagnoseEntry(entry, { project: entry.project, code: "hydrate_failed",
      message: "The saved board is unreadable; no repository checkpoint was queued." })
    return
  }
  if (current.version < 1) return
  try {
    entry.checkpoint.notify({ project: entry.project, revision: current.version, origin: "local" })
  } catch {
    diagnoseEntry(entry, { project: entry.project, code: "hydrate_failed",
      message: "The saved board revision is invalid; no repository checkpoint was queued." })
  }
}

function handleFor(entry: Entry, owner: Owner): RepoLocalRuntimeHandle {
  let released = false
  const committed = (revision: number, origin?: CheckpointOrigin) => {
    if (released) return false
    try {
      return entry.checkpoint.notify({ project: entry.project, revision, origin }).accepted
    } catch (error) {
      diagnoseEntry(entry, {
        project: entry.project, code: "invalid_event",
        message: error instanceof Error ? error.message : "The board revision is invalid.",
      })
      return false
    }
  }
  return {
    project: entry.project,
    approved: true,
    notifyBoardChanged: (event) => {
      if (!event || typeof event !== "object" || event.projectID !== entry.project ||
          typeof event.version !== "number") return false
      return committed(event.version, "local")
    },
    notifyCommitted: committed,
    status: () => entry.checkpoint.status(),
    idle: () => entry.checkpoint.idle(),
    async release() {
      if (released) return
      released = true
      entry.owners.delete(owner)
      if (entry.owners.size) return
      active.delete(entry.key)
      // Keep the key draining until the in-flight write settles, so a location
      // that unloads just before another starts cannot create a second writer.
      const closing = entry.checkpoint.close()
      draining.set(entry.key, closing)
      try { await closing } finally { if (draining.get(entry.key) === closing) draining.delete(entry.key) }
    },
  }
}

function inert(project: string): RepoLocalRuntimeHandle {
  return {
    project, approved: false,
    notifyBoardChanged: () => false,
    notifyCommitted: () => false,
    status: () => undefined,
    idle: async () => {},
    release: async () => {},
  }
}

/**
 * Start (or join) the repository checkpoint for one project. An absent,
 * invalid or mismatched approval starts nothing; settings and repository
 * failures are reported through the diagnostic sink instead of thrown.
 * Approval changes apply on the next plugin start, not to a running writer.
 */
export async function startRepoLocalRuntime(options: RepoLocalRuntimeOptions): Promise<RepoLocalRuntimeHandle> {
  const project = typeof options?.project === "string" ? options.project : ""
  if (!project || !options.store || typeof options.checkout !== "string" || !options.checkout) return inert(project)
  const file = options.file ?? repoLocalSettingsFile()
  const owner: Owner = {
    read: authoritative(options.store),
    diagnose: options.onDiagnostic ?? defaultDiagnostic,
  }
  // Every location verifies its own exact project and checkout before it can
  // join the active writer. A worktree with another root is inert, not shared.
  const checkout = await approvedCheckout(options, file, owner)
  if (!checkout) return inert(project)
  const key = `${resolve(file)}\0${project}`

  await draining.get(key)?.catch(() => {})
  let entry = active.get(key)
  if (!entry) {
    let pending = opening.get(key)
    if (!pending) {
      const created = createEntry(options, owner, key, checkout)
      pending = created.finally(() => { if (opening.get(key) === pending) opening.delete(key) })
      opening.set(key, pending)
    }
    entry = await pending
    if (entry) active.set(key, entry)
  }
  if (!entry) return inert(project)
  // One writer per project. A changed approval applies only after a restart,
  // never by redirecting the running checkpoint to another checkout.
  if (entry.checkout !== checkout) {
    try {
      owner.diagnose({
        project, code: "checkout_mismatch",
        message: "This project is already checkpointing another checkout; restart the plugin to apply the changed approval.",
      })
    } catch { /* a diagnostic sink cannot break checkpointing */ }
    return inert(project)
  }
  entry.owners.add(owner)
  await hydrate(entry, options.store)
  return handleFor(entry, owner)
}
