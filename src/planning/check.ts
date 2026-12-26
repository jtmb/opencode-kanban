// Pure delivery_check logic. No plugin imports, so `node --test` can import this
// file directly and the checks can be exercised without a running host.

import { createHash } from "node:crypto"
import fs from "node:fs"
import net from "node:net"
import path from "node:path"

import { gitChanges, type GitChanges, type GitOptions } from "./git.ts"

export type CheckName = "tests" | "docs" | "memory" | "scratch"

export interface DeliveryFailure {
  check: CheckName
  code: string
  message: string
  paths?: string[]
  /** Byte total behind a scratch failure, when one is known. */
  bytes?: number
  /** The single command that clears the failure. */
  clear?: string
}

export interface DeliveryInput {
  behaviour?: string
  docs?: string[]
  docsReason?: string
  decisions?: string[]
  /**
   * Paths this call's work touched, for a caller whose edits were made by another
   * session or are already committed (an integrator). This input is delivery-owned;
   * git's staged and unstaged paths are report-only because the checkout may
   * contain another session's work. The session's own paths are never dropped.
   */
  changed?: string[]
  /** A commit range (`A..B`, `A...B`) or a single commit whose diff is added to the changed paths. */
  changedSince?: string
  check?: string
  /** The exit status the caller observed when it ran the check with its own shell. */
  checkStatus?: number
  /**
   * Project-relative path of the file that holds the command's captured output.
   * A successful status is only accepted next to this file: it must exist, be
   * non-empty, be inside the project, be at least as new as the newest change
   * the command verifies, and be no older than the age bound. The tool stats and
   * hashes it; it never runs anything.
   */
  checkLog?: string
  /** Optional pin: the sha256 of the log, e.g. the digest a previous call returned. */
  checkLogSha256?: string
}

export interface Conventions {
  source: string | null
  base: string
  docs: string[]
  planning: string
  artifacts: string
  memory: string
  check: string | null
}

export interface CommandRun {
  text: string
  source: "argument" | "project"
  /** The command the project records, when it records one. */
  expected: string | null
  /** The exit status the caller reported. The plugin never executes commands. */
  status: number | null
  observed: "declared"
}

/** What the tool statted and hashed to corroborate a declared exit status. */
export interface CheckLogEvidence {
  /** Project-relative path of the log. */
  path: string
  bytes: number
  /** ISO timestamp of the log's last write. */
  modified: string
  sha256: string
  /** What the freshness rule compared the log against: a changed file, deletion commit, or age bound. */
  freshSince: { at: string; source: "changed" | "range" | "staged" | "removed" | "window" }
}

export interface DecisionState {
  id: string
  state: string
}

/** Where a declared decision was looked up, and which root supplied its state. */
export interface DecisionResolution {
  id: string
  state: string
  /** Project-relative memory root the note was read from; null when no note existed in any root searched. */
  root: string | null
  /** Project-relative roots visited in order: the session root first, then the owning component's root when the note was absent there. */
  searched: string[]
}

/** Where the changed paths came from, so a caller can see why a path is in the list. */
export interface ChangeSource {
  /** Paths the calling session's own edit, write or patch calls recorded. Never dropped. */
  session: string[]
  /** Paths this call declared in `changed`. */
  explicit: string[]
  /** Checkout-wide staged/unstaged paths and an explicitly requested range. */
  git: GitChanges
  /** Paths owned by this delivery, eligible for docs and memory checks. */
  eligible: string[]
}

export interface DeliveryResult {
  ok: boolean
  root: string
  behaviour: string
  changed: string[]
  /** The union above, split by where each path came from. */
  changeSource: ChangeSource
  conventions: Conventions
  command: CommandRun | null
  decisions: DecisionState[]
  /** Per declared decision: the roots searched and the root that supplied its state. */
  decisionResolution: DecisionResolution[]
  /** The log the tool statted and hashed for a declared status, when one was accepted. */
  log: CheckLogEvidence | null
  failures: DeliveryFailure[]
  /** Human-readable notes, including the explicit "scratch not evaluated" line. */
  notes: string[]
  /** What the scratch gate saw, whether or not it could evaluate it. */
  scratch: ScratchReport
}


const CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".rb",
  ".java",
  ".kt",
  ".cs",
  ".c",
  ".h",
  ".cc",
  ".cpp",
  ".hpp",
  ".swift",
  ".php",
  ".sh",
  ".ps1",
  ".sql",
  ".vue",
  ".svelte",
  ".css",
  ".scss",
  ".html",
])

const DOC_EXTENSIONS = new Set([".md", ".mdx", ".txt", ".rst", ".adoc", ".asciidoc"])
const DOC_FILENAMES = /^(readme|changelog|changes|contributing|install|handoff|architecture|security|testing|releasing)(\.|$)/i
// repo_memory.py writes archived, merged, renamed and forgotten; superseded and removed are kept for
// older layouts. `merged` was missing until 2026-12-15 (Veyra 08.5): a merged note whose file, index row
// and provenance hash were still intact passed as an active decision, and one whose file had moved to
// docs/memory/archive/ was reported as "missing" instead of by its real state.
const INACTIVE_STATES = new Set(["forgotten", "renamed", "archived", "merged", "superseded", "removed"])

export function toPosix(value: string): string {
  return value.replace(/\\/g, "/")
}

export function normalizeRelative(value: string): string {
  let candidate = toPosix(String(value ?? "").trim())
  while (candidate.startsWith("./")) candidate = candidate.slice(2)
  candidate = candidate.replace(/\/+$/, "")
  return candidate
}

/** The file's path relative to the project root, or the absolute path when it is outside it. */
export function projectRelative(root: string, file: string): string {
  const value = String(file ?? "").trim()
  if (!value) return ""
  const base = path.resolve(root)
  const full = path.resolve(base, value)
  const relative = toPosix(path.relative(base, full))
  if (relative === "") return "."
  if (relative.startsWith("..") || path.isAbsolute(relative)) return toPosix(full)
  return normalizeRelative(relative)
}

/** A normalized path that has already been resolved against `root`. */
function isProjectRelative(file: string): boolean {
  return Boolean(file) && file !== "." && !path.isAbsolute(file) && file !== ".." && !file.startsWith("../")
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8")
  } catch {
    return null
  }
}

function readJson(file: string): any {
  const text = readText(file)
  if (text === null) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

function isDirectory(file: string): boolean {
  try {
    return fs.statSync(file).isDirectory()
  } catch {
    return false
  }
}

function isWithinPath(directory: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(directory), path.resolve(candidate))
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

/**
 * Resolve an existing candidate, or the nearest existing parent when the leaf
 * was deleted, and rebuild its missing suffix under that real parent.
 */
function realPathOrNearest(candidate: string): string | null {
  try {
    let current = path.resolve(candidate)
    const missing: string[] = []
    for (;;) {
      try {
        const realCurrent = fs.realpathSync.native(current)
        return path.resolve(realCurrent, ...missing)
      } catch {
        // A link that exists but cannot be resolved (for example, a broken
        // junction) is not a missing leaf. Fail closed instead of rebuilding a
        // plausible in-boundary path through it.
        try {
          fs.lstatSync(current)
          return null
        } catch (error: any) {
          if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") return null
        }
        const parent = path.dirname(current)
        if (parent === current) return null
        missing.unshift(path.basename(current))
        current = parent
      }
    }
  } catch {
    return null
  }
}

/** Resolve through links and missing leaves before deciding whether ownership stays inside. */
function realPathWithin(candidate: string, boundary: string): boolean {
  try {
    const lexicalBoundary = path.resolve(boundary)
    const lexicalCandidate = path.resolve(candidate)
    if (!isWithinPath(lexicalBoundary, lexicalCandidate)) return false
    const realBoundary = fs.realpathSync.native(boundary)
    const realCandidate = realPathOrNearest(candidate)
    return realCandidate !== null && isWithinPath(realBoundary, realCandidate)
  } catch {
    return false
  }
}

/** A component root must resolve to its own lexical location, not a sibling junction. */
function componentRootInside(root: string, component: string): string | null {
  const project = path.resolve(root)
  const directory = path.resolve(project, component)
  try {
    const realProject = fs.realpathSync.native(project)
    const realDirectory = fs.realpathSync.native(directory)
    const expected = path.resolve(realProject, path.relative(project, directory))
    return isWithinPath(realProject, realDirectory) && isWithinPath(realDirectory, expected) && isWithinPath(expected, realDirectory)
      ? directory
      : null
  } catch {
    return null
  }
}

function isFileWithin(file: string, boundary: string): boolean {
  return isFile(file) && realPathWithin(file, boundary)
}

export function sha256(file: string): string | null {
  try {
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex")
  } catch {
    return null
  }
}

export function detectDocs(root: string): string[] {
  const docs = ["README.md", ...["docs", "doc", "website/docs"].filter((name) => isDirectory(path.join(root, name)))]
  return docs
}

function findMarkers(root: string): { project: string | null; base: string } {
  let current = path.resolve(root)
  for (let depth = 0; depth < 24; depth += 1) {
    const candidate = path.join(current, ".opencode", "project.json")
    if (isFile(candidate)) return { project: candidate, base: current }
    const atRepositoryRoot = fs.existsSync(path.join(current, ".git"))
    const parent = path.dirname(current)
    if (atRepositoryRoot || parent === current) break
    current = parent
  }
  return { project: null, base: path.resolve(root) }
}

export function loadConventions(root: string): Conventions {
  const marked = findMarkers(root)
  const base = marked.base
  const file = marked.project ? readJson(marked.project) : null
  const value = file && typeof file === "object" ? file : {}
  const docs = Array.isArray(value.docs) && value.docs.length ? value.docs.map((entry: unknown) => normalizeRelative(String(entry))) : detectDocs(base)
  const planningFile = readJson(path.join(base, "docs", "memory", "planning-directory.json"))
  const planning = typeof value.planning === "string" && value.planning.trim() ? normalizeRelative(value.planning) : typeof planningFile?.path === "string" && planningFile.path.trim() ? normalizeRelative(planningFile.path) : "docs/planning"
  const artifacts = typeof value.artifacts === "string" && value.artifacts.trim() ? normalizeRelative(value.artifacts) : "artifacts"
  const memory = typeof value.memory === "string" && value.memory.trim() ? normalizeRelative(value.memory) : "."
  const command = typeof value.check === "string" && value.check.trim() ? value.check.trim() : null
  return {
    source: marked.project ? toPosix(path.relative(path.resolve(root), marked.project)) || ".opencode/project.json" : null,
    base,
    docs,
    planning,
    artifacts,
    memory,
    // With no project manifest there is no recorded check. The caller supplies
    // the exact command it ran; guessing one from file names (a `tests/` folder
    // used to resolve to `pytest`) makes `command-mismatch` reject honest calls.
    check: command,
  }
}

export function isDocumentation(file: string, conventions: Conventions): boolean {
  const value = normalizeRelative(file)
  if (!value) return false
  const name = path.posix.basename(value)
  if (DOC_FILENAMES.test(name)) return true
  if (DOC_EXTENSIONS.has(path.posix.extname(value).toLowerCase())) return true
  return conventions.docs.some((docs) => value === docs || value.startsWith(`${docs}/`))
}

/** Resolve a session-relative changed path before comparing it with manifest-relative areas. */
function changedPathFromBase(file: string, sessionRoot: string, conventions: Conventions): string | null {
  try {
    const realBase = fs.realpathSync.native(conventions.base)
    const candidate = realPathOrNearest(path.resolve(sessionRoot, file))
    if (!candidate || !isWithinPath(realBase, candidate)) return null
    return toPosix(path.relative(realBase, candidate)) || "."
  } catch {
    return null
  }
}

/** A changed file the check's result depends on: not docs, planning evidence, artifacts or memory notes. */
function isWithinEvidenceArea(file: string, area: string, verifiedRoot: string): boolean {
  const normalizedArea = normalizeRelative(area)
  if (!normalizedArea || normalizedArea === "." || !(file === normalizedArea || file.startsWith(`${normalizedArea}/`))) return false
  try {
    const lexicalRoot = path.resolve(verifiedRoot)
    const realRoot = fs.realpathSync.native(lexicalRoot)
    const expectedArea = path.resolve(realRoot, ...normalizedArea.split("/"))
    const candidate = path.resolve(lexicalRoot, ...file.split("/"))
    const resolvedCandidate = realPathOrNearest(candidate)
    return isWithinPath(realRoot, expectedArea)
      && resolvedCandidate !== null
      && isWithinPath(expectedArea, resolvedCandidate)
  } catch {
    return false
  }
}

/** Resolve evidence areas at a component only when its root is a real in-project directory. */
function componentEvidenceAreas(componentRoot: string, inherited: Conventions): string[] {
  const projectFile = path.join(componentRoot, ".opencode", "project.json")
  if (isFileWithin(projectFile, componentRoot)) {
    const manifest = readJson(projectFile)
    const localPlanningPath = path.join(componentRoot, "docs", "memory", "planning-directory.json")
    const localPlanning = isFileWithin(localPlanningPath, componentRoot) ? readJson(localPlanningPath) : null
    const artifacts = typeof manifest?.artifacts === "string" && manifest.artifacts.trim()
      ? normalizeRelative(manifest.artifacts)
      : "artifacts"
    const planning = typeof manifest?.planning === "string" && manifest.planning.trim()
      ? normalizeRelative(manifest.planning)
      : typeof localPlanning?.path === "string" && localPlanning.path.trim()
        ? normalizeRelative(localPlanning.path)
        : "docs/planning"
    return [artifacts, planning]
  }
  const planningPath = path.join(componentRoot, "docs", "memory", "planning-directory.json")
  const planningFile = isFileWithin(planningPath, componentRoot) ? readJson(planningPath) : null
  const planning = typeof planningFile?.path === "string" && planningFile.path.trim()
    ? normalizeRelative(planningFile.path)
    : inherited.planning
  return [inherited.artifacts, planning]
}

export function isVerifiedChange(file: string, conventions: Conventions, sessionRoot = conventions.base): boolean {
  const value = normalizeRelative(file)
  if (!value) return false
  const fromBase = changedPathFromBase(value, sessionRoot, conventions)
  // An unresolved or external path is never exempt evidence.
  if (!fromBase) return true
  if (isDocumentation(fromBase, conventions)) return false
  if ([conventions.artifacts, conventions.planning].some((area) => isWithinEvidenceArea(fromBase, area, conventions.base))) return false
  if (conventions.memory && conventions.memory !== "." && (fromBase === conventions.memory || fromBase.startsWith(`${conventions.memory}/`))) return false

  const component = componentOf(fromBase)
  if (!component) return true
  const componentRoot = componentRootInside(conventions.base, component)
  if (!componentRoot) return true
  const componentRelative = fromBase.slice(component.length + 1)
  return !componentEvidenceAreas(componentRoot, conventions)
    .some((area) => isWithinEvidenceArea(componentRelative, area, componentRoot))
}

/** A changed file that carries behaviour: a verified change with a code extension. */
export function isCode(file: string, conventions: Conventions, sessionRoot = conventions.base): boolean {
  const value = normalizeRelative(file)
  if (!value || !isVerifiedChange(value, conventions, sessionRoot)) return false
  const fromBase = changedPathFromBase(value, sessionRoot, conventions)
  return CODE_EXTENSIONS.has(path.posix.extname(fromBase ?? value).toLowerCase())
}

export function resolveMemoryRoot(root: string, conventions: Conventions): string | null {
  const boundary = path.resolve(conventions.base)
  if (conventions.memory && conventions.memory !== ".") {
    const candidate = path.resolve(conventions.base, conventions.memory)
    if (isWithinPath(boundary, candidate)
      && isFileWithin(path.join(candidate, "MEMORY.md"), candidate)
      && realPathWithin(candidate, boundary)) return candidate
  }
  let current = path.resolve(root)
  for (let depth = 0; depth < 24; depth += 1) {
    if (!isWithinPath(boundary, current)) break
    if (isFileWithin(path.join(current, "MEMORY.md"), current)) return current
    if (current === boundary) break
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return null
}

/**
 * Whether a durable decision is active at a memory root, using the same reviewed
 * layout `repo_memory.py` maintains: the note file, its index row, the provenance
 * hash of the note bytes, and an inactive lifecycle state when one is recorded.
 */
export function decisionState(memoryRoot: string, id: string): DecisionState {
  const noteFile = path.join(memoryRoot, "docs", "memory", `${id}.md`)
  const lifecycleFile = path.join(memoryRoot, "docs", "memory", "lifecycle.json")
  const lifecycle = isFileWithin(lifecycleFile, memoryRoot) ? readJson(lifecycleFile) : null
  const lifecycleState = lifecycle?.notes?.[id]?.state
  if (typeof lifecycleState === "string" && INACTIVE_STATES.has(lifecycleState)) return { id, state: lifecycleState }
  if (!isFileWithin(noteFile, memoryRoot)) return { id, state: "missing" }
  const provenanceFile = path.join(memoryRoot, "docs", "memory", "provenance.json")
  const provenance = isFileWithin(provenanceFile, memoryRoot) ? readJson(provenanceFile) : null
  const record = provenance?.notes?.[id]
  if (!record) return { id, state: "unclaimed" }
  const indexFile = path.join(memoryRoot, "MEMORY.md")
  const index = isFileWithin(indexFile, memoryRoot) ? readText(indexFile) ?? "" : ""
  if (!index.includes(`docs/memory/${id}.md`)) return { id, state: "unlisted" }
  const digest = realPathWithin(noteFile, memoryRoot) ? sha256(noteFile) : null
  if (typeof record.note_sha256 !== "string" || digest !== record.note_sha256) return { id, state: "edited" }
  return { id, state: "active" }
}

/** The component directory that owns a changed path: `plugins/<name>` or `components/<name>`. */
export function componentOf(file: string): string | null {
  const value = normalizeRelative(file)
  const match = /^(plugins|components)\/([^/]+)(?:\/|$)/.exec(value)
  return match ? `${match[1]}/${match[2]}` : null
}

function memoryLabel(root: string, memoryRoot: string): string {
  const relative = toPosix(path.relative(path.resolve(root), memoryRoot))
  return relative === "" ? "." : relative
}

/**
 * Look for a declared decision at the session's memory root first, then at the
 * root of each component that owns a changed path, in changed order. Only a note
 * that does not exist at one root falls through: a note that is present but
 * unclaimed, unlisted, edited or inactive fails where it was found, so a weaker
 * copy in another root can never override it. Components that own no changed
 * path are never searched.
 */
export function resolveDecision(root: string, roots: string[], id: string): DecisionResolution {
  const searched: string[] = []
  for (const memoryRoot of roots) {
    const label = memoryLabel(root, memoryRoot)
    searched.push(label)
    const state = decisionState(memoryRoot, id)
    if (state.state !== "missing") return { id, state: state.state, root: label, searched }
  }
  return { id, state: "missing", root: null, searched }
}

// ---------------------------------------------------------------------------
// scratch gate
//
// `scripts/scratch-gc.mjs` owns the scratch policy (pinned evidence, byte and
// file budgets, retention) and the deletion commands. This gate never walks the
// whole tree on a normal call: it reads the policy, a `status` cache when one
// exists, the leases a run registers, and only the directories the run itself
// owns. When neither a cache nor a complete walk is available the budget is
// reported as a lower bound instead of passing silently.
// ---------------------------------------------------------------------------

/** One lease a launcher registered for a run, as documented in the component README. */
export interface ScratchLease {
  id: string
  session: string | null
  agent: string | null
  path: string | null
  port: number | null
  pid: number | null
  /** Epoch milliseconds, or null when the lease records no expiry. */
  expiresAt: number | null
  file: string
}

export interface ScratchOptions {
  /** Milliseconds allowed for the bounded fallback walk. Default 250. */
  walkMs?: number
  /** Entries allowed for the bounded fallback walk. Default 20000. */
  walkEntries?: number
  /** Milliseconds allowed to measure one owned directory. Default 250. */
  ownedMs?: number
  /** Milliseconds for one loopback listener probe. Default 250. */
  portMs?: number
  /** Cache older than this is reported stale and not used. Default 24 hours. */
  cacheMaxAgeMs?: number
}

export interface ScratchReport {
  evaluated: boolean
  /** Repo-relative policy path, when a policy file was found. */
  policy: string | null
  roots: string[]
  source: "cache" | "walk" | null
  /** True when the totals are a lower bound because the walk stopped early. */
  partial: boolean
  totals: { bytes: number; files: number } | null
  budget: { maxBytes: number; maxFiles: number } | null
  headroom: { bytes: number; files: number } | null
  cache: { path: string; generatedAt: string | null; fresh: boolean } | null
  owned: Array<{ path: string; bytes: number; files: number; partial: boolean }>
  leases: Array<{ id: string; path: string | null; port: number | null; pid: number | null; expiresAt: number | null; owner: boolean; listening: boolean | null }>
  walk: { deadlineMs: number; entries: number; stopped: boolean } | null
  note: string
  ms: number
}

export interface CheckOptions {
  root: string
  /** The calling session's own recorded edit paths. Never dropped. */
  changed?: string[]
  input?: DeliveryInput
  /** Git discovery bounds and an optional commit range; the input's `changedSince` is honoured too. */
  git?: GitOptions
  /** Host session id, used to attribute scratch and leases to this run. */
  session?: string
  /** Host agent id, used when a lease records no session. */
  agent?: string
  /** Milliseconds a log may predate the call. Default 30 minutes. */
  logMaxAgeMs?: number
  scratch?: ScratchOptions
}

const SCRATCH_CACHE = ".scratch-gc-status.json"
const SCRATCH_LEASE_DIR = "leases"
const SCRATCH_LEASE_FILE = "leases.json"
const MAX_OWNED_PORT_PROBES = 8

function bytesLabel(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return String(bytes) + " bytes"
  if (bytes >= 1024 * 1024 * 1024) return (bytes / (1024 * 1024 * 1024)).toFixed(2) + " GiB (" + bytes + " bytes)"
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(2) + " MiB (" + bytes + " bytes)"
  if (bytes >= 1024) return (bytes / 1024).toFixed(2) + " KiB (" + bytes + " bytes)"
  return String(bytes) + " bytes"
}

function statSize(file: string): number {
  try {
    const stat = fs.statSync(file, { throwIfNoEntry: false })
    return stat ? stat.size : 0
  } catch {
    return 0
  }
}

/**
 * Symbolic links are never followed and the walk stops at a wall-clock deadline
 * or an entry cap, so a 1.6 M-file tree costs a bounded slice of one call.
 * `opendirSync`/`readSync` reads one entry at a time and is interruptible.
 */
function measureBounded(target: string, deadline: number, entryCap: number): { bytes: number; files: number; folders: number; entries: number; partial: boolean } {
  const acc = { bytes: 0, files: 0, folders: 0, entries: 0, partial: false }
  let stat
  try {
    stat = fs.statSync(target, { throwIfNoEntry: false })
  } catch {
    stat = null
  }
  if (!stat) return acc
  if (stat.isFile()) {
    acc.bytes = stat.size
    acc.files = 1
    return acc
  }
  if (!stat.isDirectory()) return acc
  const stack = [target]
  while (stack.length > 0) {
    if (Date.now() > deadline || acc.entries >= entryCap) {
      acc.partial = true
      break
    }
    const current = stack.pop() as string
    let dir: fs.Dir | null = null
    try {
      dir = fs.opendirSync(current)
    } catch {
      continue
    }
    try {
      for (;;) {
        if (Date.now() > deadline || acc.entries >= entryCap) {
          acc.partial = true
          break
        }
        let entry: fs.Dirent | null = null
        try {
          entry = dir.readSync()
        } catch {
          break
        }
        if (!entry) break
        acc.entries += 1
        if (entry.isSymbolicLink()) continue
        const next = path.join(current, entry.name)
        if (entry.isDirectory()) {
          acc.folders += 1
          stack.push(next)
        } else if (entry.isFile()) {
          acc.files += 1
          acc.bytes += statSize(next)
        }
      }
    } finally {
      try {
        dir.closeSync()
      } catch {
        /* already closed */
      }
    }
    if (acc.partial) break
  }
  return acc
}

function scratchPolicyPath(root: string, conventions: Conventions): string {
  const artifacts = conventions.artifacts && conventions.artifacts !== "." ? conventions.artifacts : "artifacts"
  return path.posix.join(artifacts, "temp", "policy.json")
}

function gcCommand(root: string, policyAbs: string): string {
  let current = path.resolve(root)
  for (let depth = 0; depth < 24; depth += 1) {
    const candidate = path.join(current, "scripts", "scratch-gc.mjs")
    if (isFile(candidate)) {
      const scriptFromRoot = toPosix(path.relative(path.resolve(root), candidate))
      const policyFromRepo = toPosix(path.relative(path.dirname(path.dirname(candidate)), policyAbs))
      return `node ${scriptFromRoot} apply --policy ${policyFromRepo}`
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return `node scripts/scratch-gc.mjs apply --policy ${toPosix(policyAbs)}`
}

function parseTime(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error: any) {
    return error?.code === "EPERM"
  }
}

function probeListening(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      resolve(false)
      return
    }
    let settled = false
    const finish = (value: boolean) => {
      if (settled) return
      settled = true
      try {
        socket.destroy()
      } catch {
        /* already closed */
      }
      resolve(value)
    }
    const socket = net.connect({ host: "127.0.0.1", port })
    socket.setTimeout(timeoutMs, () => finish(false))
    socket.once("connect", () => finish(true))
    socket.once("error", () => finish(false))
  })
}

function readLeases(directory: string, notes: string[]): ScratchLease[] {
  const leases: ScratchLease[] = []
  const parse = (file: string, value: any) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      notes.push(`scratch lease ignored (not an object): ${toPosix(file)}`)
      return
    }
    const port = Number(value.port)
    const pid = Number(value.pid)
    leases.push({
      id: typeof value.id === "string" && value.id.trim() ? value.id.trim() : path.basename(file, ".json"),
      session: typeof value.session === "string" && value.session.trim() ? value.session.trim() : typeof value.sessionID === "string" && value.sessionID.trim() ? value.sessionID.trim() : null,
      agent: typeof value.agent === "string" && value.agent.trim() ? value.agent.trim() : null,
      path: typeof value.path === "string" && value.path.trim() ? value.path.trim() : typeof value.directory === "string" && value.directory.trim() ? value.directory.trim() : null,
      port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : null,
      pid: Number.isInteger(pid) && pid > 0 ? pid : null,
      expiresAt: parseTime(value.expiresAt ?? value.expires),
      file,
    })
  }
  const leaseDir = path.join(directory, SCRATCH_LEASE_DIR)
  let names: string[] = []
  try {
    names = fs.readdirSync(leaseDir).filter((name) => name.endsWith(".json")).sort()
  } catch {
    names = []
  }
  for (const name of names) {
    const file = path.join(leaseDir, name)
    const value = readJson(file)
    if (value === null) {
      notes.push(`scratch lease ignored (unreadable JSON): ${toPosix(file)}`)
      continue
    }
    parse(file, value)
  }
  const single = path.join(directory, SCRATCH_LEASE_FILE)
  if (isFile(single)) {
    const value = readJson(single)
    const rows = Array.isArray(value) ? value : Array.isArray(value?.leases) ? value.leases : null
    if (rows) {
      for (const row of rows) parse(single, row)
    } else {
      notes.push(`scratch lease file ignored (expected an array or { leases: [] }): ${toPosix(single)}`)
    }
  }
  return leases
}

function readScratchCache(policyAbs: string, policy: any, maxAgeMs: number, notes: string[]): { path: string; generatedAt: string | null; fresh: boolean; totals: { bytes: number; files: number } } | null {
  const file = path.join(path.dirname(policyAbs), SCRATCH_CACHE)
  if (!isFile(file)) return null
  const value = readJson(file)
  const totals = value?.totals
  if (!value || !totals || !Number.isFinite(totals.bytes) || !Number.isFinite(totals.files)) {
    notes.push(`scratch status cache ignored (no totals): ${toPosix(file)}`)
    return null
  }
  const cachedRoots = Array.isArray(value.roots) ? value.roots.map((entry: any) => toPosix(String(entry))) : null
  const policyRoots = policy.roots.map((entry: string) => toPosix(entry))
  if (cachedRoots && cachedRoots.join("|") !== policyRoots.join("|")) {
    notes.push(`scratch status cache ignored (roots differ from the policy): ${toPosix(file)}`)
    return null
  }
  const generated = parseTime(value.generatedAt)
  const generatedAt = generated === null ? null : new Date(generated).toISOString()
  const fresh = generated === null ? true : Date.now() - generated <= maxAgeMs
  if (generated === null) notes.push(`scratch status cache has no generatedAt timestamp: ${toPosix(file)}`)
  if (!fresh) notes.push(`scratch status cache is stale (${generatedAt}): ${toPosix(file)}`)
  return { path: toPosix(file), generatedAt, fresh, totals: { bytes: totals.bytes, files: totals.files } }
}

function resolveLeasePath(root: string, policyAbs: string, leasePath: string | null): string | null {
  if (!leasePath) return null
  const candidates = path.isAbsolute(leasePath)
    ? [leasePath]
    : [path.resolve(root, leasePath), path.resolve(path.dirname(policyAbs), leasePath)]
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate, { throwIfNoEntry: false })) return candidate
    } catch {
      /* try the next candidate */
    }
  }
  return candidates[0]
}

async function evaluateScratch(root: string, conventions: Conventions, options: CheckOptions): Promise<{ report: ScratchReport; failures: DeliveryFailure[] }> {
  const started = Date.now()
  const notes: string[] = []
  const failures: DeliveryFailure[] = []
  const opts = options.scratch ?? {}
  const walkMs = Number.isFinite(opts.walkMs) && (opts.walkMs as number) > 0 ? (opts.walkMs as number) : 250
  const walkEntries = Number.isFinite(opts.walkEntries) && (opts.walkEntries as number) > 0 ? (opts.walkEntries as number) : 20000
  const ownedMs = Number.isFinite(opts.ownedMs) && (opts.ownedMs as number) > 0 ? (opts.ownedMs as number) : 250
  const portMs = Number.isFinite(opts.portMs) && (opts.portMs as number) > 0 ? (opts.portMs as number) : 250
  const cacheMaxAgeMs = Number.isFinite(opts.cacheMaxAgeMs) && (opts.cacheMaxAgeMs as number) > 0 ? (opts.cacheMaxAgeMs as number) : 24 * 3600 * 1000
  const session = typeof options.session === "string" && options.session.trim() ? options.session.trim() : null
  const agent = typeof options.agent === "string" && options.agent.trim() ? options.agent.trim() : null

  const report: ScratchReport = {
    evaluated: false,
    policy: null,
    roots: [],
    source: null,
    partial: false,
    totals: null,
    budget: null,
    headroom: null,
    cache: null,
    owned: [],
    leases: [],
    walk: null,
    note: "",
    ms: 0,
  }

  const relPolicy = scratchPolicyPath(root, conventions)
  const policyAbs = path.resolve(root, relPolicy)
  if (!isFile(policyAbs)) {
    report.note = `scratch not evaluated: no scratch policy at ${relPolicy}`
    report.ms = Date.now() - started
    return { report, failures }
  }
  const policy = readJson(policyAbs)
  if (!policy || !Array.isArray(policy.roots) || policy.roots.length === 0 || !Number.isFinite(policy.maxBytes) || !Number.isFinite(policy.maxFiles)) {
    report.policy = relPolicy
    report.note = `scratch not evaluated: ${relPolicy} is not a readable scratch policy (roots, maxBytes and maxFiles are required)`
    report.ms = Date.now() - started
    failures.push({
      check: "scratch",
      code: "scratch-policy-invalid",
      message: `${relPolicy} is not a readable scratch policy; run node scripts/scratch-gc.mjs status to see the policy error`,
      paths: [relPolicy],
      clear: "node scripts/scratch-gc.mjs status",
    })
    return { report, failures }
  }

  const roots: string[] = policy.roots.map((entry: unknown) => toPosix(String(entry)))
  const budget = { maxBytes: Number(policy.maxBytes), maxFiles: Number(policy.maxFiles) }
  const clear = gcCommand(root, policyAbs)
  report.policy = relPolicy
  report.roots = roots
  report.budget = budget

  // 1. Budget: prefer the GC `status` cache, otherwise a bounded walk.
  const cache = readScratchCache(policyAbs, policy, cacheMaxAgeMs, notes)
  if (cache) report.cache = { path: cache.path, generatedAt: cache.generatedAt, fresh: cache.fresh }
  if (cache && cache.fresh) {
    report.source = "cache"
    report.totals = cache.totals
  } else {
    const deadline = Date.now() + walkMs
    const totals = roots.reduce((acc, entry) => {
      if (Date.now() > deadline) {
        acc.partial = true
        return acc
      }
      const measured = measureBounded(path.resolve(root, entry), deadline, walkEntries)
      return {
        bytes: acc.bytes + measured.bytes,
        files: acc.files + measured.files,
        folders: acc.folders + measured.folders,
        entries: acc.entries + measured.entries,
        partial: acc.partial || measured.partial,
      }
    }, { bytes: 0, files: 0, folders: 0, entries: 0, partial: false })
    report.source = "walk"
    report.partial = totals.partial
    report.totals = { bytes: totals.bytes, files: totals.files }
    report.walk = { deadlineMs: walkMs, entries: totals.entries, stopped: totals.partial }
  }
  const totals = report.totals as { bytes: number; files: number }
  report.headroom = { bytes: budget.maxBytes - totals.bytes, files: budget.maxFiles - totals.files }

  if (totals.bytes > budget.maxBytes || totals.files > budget.maxFiles) {
    const measured = report.partial ? "at least " : ""
    failures.push({
      check: "scratch",
      code: "scratch-over-budget",
      message: `scratch tree is over the policy budget: ${measured}${bytesLabel(totals.bytes)} of ${bytesLabel(budget.maxBytes)} and ${measured}${totals.files} of ${budget.maxFiles} files; clear it with ${clear}`,
      paths: roots,
      bytes: totals.bytes,
      clear,
    })
  }

  // 2. Leftovers owned by this session or agent: name matches and lease records.
  const ownedSeen = new Set<string>()
  const addOwned = (targetAbs: string) => {
    if (ownedSeen.has(targetAbs)) return
    ownedSeen.add(targetAbs)
    const measured = measureBounded(targetAbs, Date.now() + ownedMs, walkEntries)
    const entry = {
      path: toPosix(path.relative(path.resolve(root), targetAbs)) || toPosix(targetAbs),
      bytes: measured.bytes,
      files: measured.files,
      partial: measured.partial,
    }
    report.owned.push(entry)
    failures.push({
      check: "scratch",
      code: "scratch-leftover",
      message: `scratch left behind by this run: ${entry.path} (${measured.partial ? "at least " : ""}${bytesLabel(measured.bytes)}, ${measured.files} files); clear it with ${clear}`,
      paths: [entry.path],
      bytes: measured.bytes,
      clear,
    })
  }

  if (session) {
    for (const entry of roots) {
      const rootAbs = path.resolve(root, entry)
      let dir: fs.Dir | null = null
      try {
        dir = fs.opendirSync(rootAbs)
      } catch {
        continue
      }
      const deadline = Date.now() + ownedMs
      try {
        for (;;) {
          if (Date.now() > deadline) break
          let dirent: fs.Dirent | null = null
          try {
            dirent = dir.readSync()
          } catch {
            break
          }
          if (!dirent) break
          if (!dirent.isDirectory()) continue
          if (dirent.name.includes(session)) addOwned(path.join(rootAbs, dirent.name))
        }
      } finally {
        try {
          dir.closeSync()
        } catch {
          /* already closed */
        }
      }
    }
  }

  const leases = readLeases(path.dirname(policyAbs), notes)
  const ownedLeases = leases.filter((lease) => (session && lease.session === session) || (!lease.session && agent && lease.agent === agent))
  const now = Date.now()
  const probePorts: number[] = []
  for (const lease of ownedLeases) {
    if (lease.port) probePorts.push(lease.port)
  }
  const listening = new Map<number, boolean>()
  for (const port of Array.from(new Set(probePorts)).slice(0, MAX_OWNED_PORT_PROBES)) {
    listening.set(port, await probeListening(port, portMs))
  }
  for (const lease of leases) {
    const owner = ownedLeases.includes(lease)
    const isListening = lease.port !== null && listening.has(lease.port) ? (listening.get(lease.port) as boolean) : null
    report.leases.push({ id: lease.id, path: lease.path, port: lease.port, pid: lease.pid, expiresAt: lease.expiresAt, owner, listening: isListening })
    if (!owner) continue
    const targetAbs = resolveLeasePath(root, policyAbs, lease.path)
    const exists = Boolean(targetAbs) && Boolean(fs.statSync(targetAbs as string, { throwIfNoEntry: false }))
    if (exists && targetAbs) addOwned(targetAbs)
    const expired = lease.expiresAt !== null && lease.expiresAt <= now
    const alive = lease.pid !== null && processAlive(lease.pid)
    if (!expired && (alive || isListening === true)) {
      failures.push({
        check: "scratch",
        code: "scratch-lease-live",
        message: `lease ${lease.id} from this run is still live${alive ? ` (pid ${lease.pid} running)` : ""}${lease.expiresAt ? ` (expires ${new Date(lease.expiresAt).toISOString()})` : ""}; stop that run and release ${toPosix(path.relative(path.resolve(root), lease.file))}, then clear its directory with ${clear}`,
        paths: [toPosix(path.relative(path.resolve(root), lease.file))],
        clear,
      })
    }
    if (isListening === true) {
      failures.push({
        check: "scratch",
        code: "scratch-port-listening",
        message: `a private process started by this run is still listening on 127.0.0.1:${lease.port}${lease.pid ? ` (pid ${lease.pid})` : ""}, lease ${lease.id}; stop it and clear its directory with ${clear}`,
        paths: [toPosix(path.relative(path.resolve(root), lease.file))],
        clear,
      })
    }
  }

  const scope = session ? `session ${session}` : agent ? `agent ${agent}` : "no session supplied"
  if (report.source === "cache") {
    report.note = `scratch evaluated from the GC status cache (${report.cache?.generatedAt ?? "no timestamp"}): ${bytesLabel(totals.bytes)} of ${bytesLabel(budget.maxBytes)}, ${totals.files} of ${budget.maxFiles} files`
  } else if (report.partial) {
    report.note = `scratch budget is a lower bound: bounded walk stopped after ${report.walk?.entries ?? 0} entries (${report.totals ? bytesLabel(totals.bytes) : "0 bytes"}) and did not reach the full tree; run node scripts/scratch-gc.mjs status for the exact total`
  } else {
    report.note = `scratch evaluated by bounded walk: ${bytesLabel(totals.bytes)} of ${bytesLabel(budget.maxBytes)}, ${totals.files} of ${budget.maxFiles} files`
  }
  report.note += `; ownership: ${scope}, ${report.owned.length} directory(ies) and ${ownedLeases.length} lease(s)`
  report.evaluated = true
  report.ms = Date.now() - started
  return { report, failures }
}

// ---------------------------------------------------------------------------
// declared-status corroboration
//
// A bare integer is not evidence. A successful status is accepted only beside a
// log the tool itself can stat and hash: an existing, non-empty file inside the
// project, at least as new as the newest change the command verifies, and no
// older than a hard age bound. Freshness is relative to the work, never to the
// instant of this call: an agent that runs the check in one turn and calls the
// tool in the next must not be rejected for a few milliseconds. The tool still
// runs nothing; the log is the artifact a reviewer can re-read, and its digest
// is returned so the next call can pin it through `checkLogSha256`.
// ---------------------------------------------------------------------------

/** Hard bound on a log's age. Long runs can raise it through `logMaxAgeMs` on checkDelivery. */
export const DEFAULT_LOG_MAX_AGE_MS = 30 * 60 * 1000

type FreshnessChange =
  | { kind: "file"; file: string; mtimeMs: number }
  | { kind: "range"; file: string; mtimeMs: number; commitMtimeMs: number; parentMtimeMs: number }
  | { kind: "range-unknown"; file: string; mtimeMs: null }
  | { kind: "staged"; file: string; mtimeMs: number; parentMtimeMs: number }
  | { kind: "removed"; file: string; mtimeMs: number; parentMtimeMs: number }
  | { kind: "deletion-present"; file: string; deletionSource: "range" | "range-unknown" | "staged" }
  | { kind: "parent-unknown"; file: string; reason: string; mtimeMs: null }
  | { kind: "missing"; file: string }

function nearestExistingParentMtime(root: string, file: string): { path: string; mtimeMs: number } | { error: string } {
  const projectRoot = path.resolve(root)
  let directory = path.dirname(path.resolve(projectRoot, file))
  while (true) {
    const relative = path.relative(projectRoot, directory)
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      return { error: "the parent path escaped the project root" }
    }
    try {
      const stat = fs.lstatSync(directory)
      if (stat.isSymbolicLink()) {
        return { error: `nearest existing parent ${relative || "."} is a symbolic link; refusing to follow it` }
      }
      if (!stat.isDirectory()) {
        return { error: `nearest existing parent ${relative || "."} is not a directory` }
      }
      return { path: relative || ".", mtimeMs: stat.mtimeMs }
    } catch (error: any) {
      const code = error?.code
      if ((code === "ENOENT" || code === "ENOTDIR") && directory !== projectRoot) {
        directory = path.dirname(directory)
        continue
      }
      const detail = code ? ` (${code})` : ""
      return { error: `could not stat nearest existing parent ${relative || "."}${detail}` }
    }
  }
}

function deletionFreshnessChange(
  root: string,
  file: string,
  stat: any,
  commitMtimeMs: number | null | undefined,
  stagedDeletion: boolean,
  indexMtimeMs: number | null,
): FreshnessChange | null {
  if (commitMtimeMs === undefined && !stagedDeletion) return null
  if (stat?.isFile()) {
    return {
      kind: "deletion-present",
      file,
      deletionSource: commitMtimeMs === undefined ? "staged" : commitMtimeMs === null ? "range-unknown" : "range",
    }
  }
  if (commitMtimeMs !== undefined) {
    if (commitMtimeMs === null) {
      return { kind: "range-unknown", file, mtimeMs: null }
    }
    const parent = nearestExistingParentMtime(root, file)
    if ("error" in parent) return { kind: "parent-unknown", file, reason: parent.error, mtimeMs: null }
    // Git commit headers store whole seconds. A log inside that second cannot
    // establish whether it ran before or after the deletion was committed.
    // Removing the worktree leaf also updates its nearest existing parent, so
    // require the log to follow both independent freshness anchors.
    const commitBoundaryMs = commitMtimeMs + 1000
    return {
      kind: "range",
      file,
      mtimeMs: Math.max(commitBoundaryMs, parent.mtimeMs),
      commitMtimeMs,
      parentMtimeMs: parent.mtimeMs,
    }
  }
  if (indexMtimeMs === null) return { kind: "missing", file }
  const parent = nearestExistingParentMtime(root, file)
  if ("error" in parent) return { kind: "parent-unknown", file, reason: parent.error, mtimeMs: null }
  return {
    kind: "staged",
    file,
    mtimeMs: Math.max(indexMtimeMs, parent.mtimeMs),
    parentMtimeMs: parent.mtimeMs,
  }
}

/**
 * A file this delivery wrote and removed again, which Git never recorded, such as a helper script.
 * No commit or index can date it, but removing it updated its folder, so a log written after the
 * folder last changed was written after the removal too.
 */
function removedUnrecorded(root: string, file: string): FreshnessChange {
  const parent = nearestExistingParentMtime(root, file)
  if ("error" in parent) return { kind: "parent-unknown", file, reason: parent.error, mtimeMs: null }
  return { kind: "removed", file, mtimeMs: parent.mtimeMs, parentMtimeMs: parent.mtimeMs }
}

/** Whether a log must be written after this moment, not at it: a folder's time also dates the removal itself. */
function needsLaterLog(change: FreshnessChange): boolean {
  return change.kind === "staged" || change.kind === "removed"
    || (change.kind === "range" && change.mtimeMs === change.parentMtimeMs)
}

/** Whether a removal decides the log's earliest time: the later one, or at the same moment the stricter one. */
function outranks(deletion: FreshnessChange & { mtimeMs: number }, newest: FreshnessChange | null): boolean {
  if (newest === null || !("mtimeMs" in newest) || newest.mtimeMs === null) return true
  return deletion.mtimeMs > newest.mtimeMs
    || (deletion.mtimeMs === newest.mtimeMs && needsLaterLog(deletion) && !needsLaterLog(newest))
}

function newestChange(
  root: string,
  changed: string[],
  rangeDeletions: GitChanges["rangeDeletions"],
  stagedDeletions: string[],
  unrecorded: string[],
  indexMtimeMs: number | null,
): FreshnessChange | null {
  const commitTimeByPath = new Map((rangeDeletions ?? []).map(({ path: file, mtimeMs }) => [file, mtimeMs]))
  const stagedDeletionSet = new Set(stagedDeletions)
  const unrecordedSet = new Set(unrecorded)
  let newest: FreshnessChange | null = null
  for (const file of changed) {
    let stat: any = null
    try {
      stat = fs.statSync(path.resolve(root, file), { throwIfNoEntry: false })
    } catch {
      stat = null
    }
    const deletion = !stat && unrecordedSet.has(file) && !commitTimeByPath.has(file)
      ? removedUnrecorded(root, file)
      : deletionFreshnessChange(
        root,
        file,
        stat,
        commitTimeByPath.get(file),
        stagedDeletionSet.has(file),
        indexMtimeMs,
      )
    if (deletion?.kind === "deletion-present" || deletion?.kind === "parent-unknown" || deletion?.kind === "missing") return deletion
    if (deletion) {
      if (deletion.mtimeMs === null) return deletion
      if (outranks(deletion, newest)) newest = deletion
      continue
    }
    if (!stat || !stat.isFile()) return { kind: "missing", file }
    const newestTimestamp = newest ? newest.mtimeMs : null
    if (newestTimestamp === null || stat.mtimeMs > newestTimestamp) {
      newest = { kind: "file", file, mtimeMs: stat.mtimeMs }
    }
  }
  return newest
}

/** Two command strings are the same when they differ only in surrounding and repeated whitespace. */
export function sameCommand(left: string, right: string): boolean {
  return left.trim().replace(/\s+/g, " ") === right.trim().replace(/\s+/g, " ")
}

/** A passing delivery clears the pending paths; a failed check keeps the commit guard active. */
export function reminderPathsAfterCheck(paths: string[], passed: boolean): string[] {
  return passed ? [] : paths
}

/** Whether the optional permission hook must deny a commit or push for pending paths. */
export function shouldBlockCommit(blockCommit: boolean, resources: unknown[], paths: string[]): boolean {
  return blockCommit
    && paths.length > 0
    && resources.some((entry) => /^\s*git\s+(commit|push)\b/.test(String(entry)))
}

function corroborateLog(
  root: string,
  input: DeliveryInput,
  changed: string[],
  rangeDeletions: GitChanges["rangeDeletions"],
  stagedDeletions: string[],
  unrecorded: string[],
  indexMtimeMs: number | null,
  options: { logMaxAgeMs?: number },
  required: boolean,
): { evidence: CheckLogEvidence | null; failures: DeliveryFailure[] } {
  const declared = typeof input.checkLog === "string" ? input.checkLog.trim() : ""
  if (!declared) {
    if (!required) return { evidence: null, failures: [] }
    const status = typeof input.checkStatus === "number" ? input.checkStatus : 0
    return {
      evidence: null,
      failures: [
        {
          check: "tests",
          code: "command-uncorroborated",
          message: `checkStatus ${status} was declared without corroboration: save the command's output to a file and pass its project-relative path as checkLog — the file must exist, be non-empty, be at least as new as the newest change the command verifies, and be no older than 30 minutes, because a declared exit status alone is not evidence`,
        },
      ],
    }
  }
  const absolute = path.resolve(root, declared)
  const relative = toPosix(path.relative(path.resolve(root), absolute))
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    return {
      evidence: null,
      failures: [
        {
          check: "tests",
          code: "check-log-outside",
          message: `check log is outside the project: ${declared}; pass a project-relative path to a file inside ${path.basename(path.resolve(root)) || "the project root"}`,
          paths: [declared],
        },
      ],
    }
  }
  let stat: any = null
  try {
    stat = fs.statSync(absolute, { throwIfNoEntry: false })
  } catch {
    stat = null
  }
  if (!stat || !stat.isFile()) {
    return {
      evidence: null,
      failures: [
        {
          check: "tests",
          code: "check-log-missing",
          message: `check log does not exist: ${relative}; capture the command's output to that file and pass the path as checkLog`,
          paths: [relative],
        },
      ],
    }
  }
  if (!realPathWithin(absolute, root)) {
    return {
      evidence: null,
      failures: [
        {
          check: "tests",
          code: "check-log-outside",
          message: `check log resolves outside the project: ${relative}; pass a project-relative path to a regular file inside ${path.basename(path.resolve(root)) || "the project root"}`,
          paths: [relative],
        },
      ],
    }
  }
  if (stat.size === 0) {
    return {
      evidence: null,
      failures: [
        {
          check: "tests",
          code: "check-log-empty",
          message: `check log is empty (0 bytes): ${relative}; capture the command's full output, including its summary line`,
          paths: [relative],
        },
      ],
    }
  }
  const digest = sha256(absolute) ?? ""
  const pin = typeof input.checkLogSha256 === "string" ? input.checkLogSha256.trim().toLowerCase() : ""
  if (pin && pin !== digest) {
    return {
      evidence: null,
      failures: [
        {
          check: "tests",
          code: "check-log-hash-mismatch",
          message: `check log ${relative} does not match checkLogSha256: declared ${pin}, read ${digest || "nothing"}; the file changed after that digest was taken, so record the digest of the log you just wrote`,
          paths: [relative],
        },
      ],
    }
  }
  const change = newestChange(root, changed, rangeDeletions, stagedDeletions, unrecorded, indexMtimeMs)
  const boundMs = typeof options.logMaxAgeMs === "number" && Number.isFinite(options.logMaxAgeMs) && options.logMaxAgeMs >= 0 ? options.logMaxAgeMs : DEFAULT_LOG_MAX_AGE_MS
  if (change?.kind === "deletion-present") {
    const message = change.deletionSource === "range"
      ? `check log freshness cannot be established: ${change.file} is recorded as deleted by the requested range but still present in the worktree; delete the leftover file or restore/revert the committed deletion before checking`
      : change.deletionSource === "range-unknown"
        ? `check log freshness cannot be established: ${change.file} is deleted by the requested range, but its deletion time is unknown and the file is still present in the worktree; deletion time unknown: commit the deletion and pass a range whose deleting commit is readable, then rerun tests`
      : `check log freshness cannot be established: ${change.file} is staged for deletion but still present in the worktree; delete the file or unstage the deletion before checking`
    return {
      evidence: null,
      failures: [
        {
          check: "tests",
          code: "check-log-stale",
          message,
          paths: [relative, change.file],
        },
      ],
    }
  }
  if (change?.kind === "missing") {
    return {
      evidence: null,
      failures: [
        {
          check: "tests",
          code: "check-log-stale",
          message: `check log freshness cannot be established: changed source path ${change.file} is deleted or not a regular file and has no filesystem timestamp, verifiable deleting-commit timestamp, or staged-deletion timestamp; worktree deletions fail closed`,
          paths: [relative, change.file],
        },
      ],
    }
  }
  if (change?.kind === "parent-unknown") {
    return {
      evidence: null,
      failures: [
        {
          check: "tests",
          code: "check-log-stale",
          message: `check log freshness cannot be established for deleted path ${change.file}: ${change.reason}; rerun tests after the parent directory can be safely stat'ed`,
          paths: [relative, change.file],
        },
      ],
    }
  }
  if (change?.kind === "range-unknown") {
    return {
      evidence: null,
      failures: [
        {
          check: "tests",
          code: "check-log-stale",
          message: `check log freshness cannot be established: ${change.file} has an unknown deletion time in the requested range; deletion time unknown: commit the deletion and pass a range whose deleting commit is readable, then rerun tests`,
          paths: [relative, change.file],
        },
      ],
    }
  }
  const parentNotNewer = (change?.kind === "range" || change?.kind === "staged" || change?.kind === "removed")
    && stat.mtimeMs <= change.parentMtimeMs
  if (change && change.mtimeMs !== null
    && (stat.mtimeMs < change.mtimeMs || (change.kind === "staged" && stat.mtimeMs <= change.mtimeMs) || parentNotNewer)) {
    const sameCommitSecond = change.kind === "range"
      && Math.floor(stat.mtimeMs / 1000) === Math.floor(change.commitMtimeMs / 1000)
    const description = change.kind === "range"
      ? sameCommitSecond
        ? `${change.file} was deleted by the requested commit in the same second; ordering is ambiguous`
        : stat.mtimeMs <= change.parentMtimeMs
          ? `${change.file} was removed from the worktree after the log was written (parent directory ${path.dirname(change.file)} modified at ${new Date(change.parentMtimeMs).toISOString()})`
          : `${change.file} was deleted by the requested commit`
      : change.kind === "staged"
        ? stat.mtimeMs <= change.parentMtimeMs
          ? `${change.file} was removed from the worktree after the log was written (parent directory ${path.dirname(change.file)} modified at ${new Date(change.parentMtimeMs).toISOString()})`
          : `${change.file} was staged for deletion`
        : change.kind === "removed"
          ? `${change.file} was removed from the worktree after the log was written (parent directory ${path.dirname(change.file)} modified at ${new Date(change.parentMtimeMs).toISOString()})`
        : `${change.file} was changed`
    const nextAction = parentNotNewer
      ? "rerun the command after the parent directory's current modification time, then capture fresh output"
      : "rerun the command after the deletion was staged or after the commit's whole-second boundary, then capture fresh output"
    return {
      evidence: null,
      failures: [
        {
          check: "tests",
          code: "check-log-stale",
          message: `check log ${relative} was last written at ${new Date(stat.mtimeMs).toISOString()}, before ${description} (freshness threshold ${new Date(change.mtimeMs).toISOString()}); ${nextAction}`,
          paths: [relative],
        },
      ],
    }
  }
  const bound = Date.now() - boundMs
  if (stat.mtimeMs < bound) {
    return {
      evidence: null,
      failures: [
        {
          check: "tests",
          code: "check-log-stale",
          message: `check log ${relative} was last written at ${new Date(stat.mtimeMs).toISOString()}, older than the ${Math.round(boundMs / 60000)} minute bound a check log must fall inside (${new Date(bound).toISOString()}); re-run the command and capture fresh output`,
          paths: [relative],
        },
      ],
    }
  }
  return {
    evidence: {
      path: relative,
      bytes: stat.size,
      modified: new Date(stat.mtimeMs).toISOString(),
      sha256: digest,
      freshSince: change?.kind === "range"
        ? { at: new Date(change.mtimeMs).toISOString(), source: "range" }
        : change?.kind === "staged" || change?.kind === "removed"
          ? { at: new Date(change.mtimeMs).toISOString(), source: change.kind }
          : change?.kind === "file"
            ? { at: new Date(change.mtimeMs).toISOString(), source: "changed" }
            : { at: new Date(bound).toISOString(), source: "window" },
    },
    failures: [],
  }
}

export async function checkDelivery(options: CheckOptions): Promise<DeliveryResult> {
  const root = path.resolve(options.root)
  const input = options.input ?? {}
  // Three sources, unioned in this order. The session's own recorded edit paths
  // are first and are never dropped, so a committer that wrote nothing itself can
  // still resolve the component whose work it is delivering.
  const sessionChanged = Array.from(new Set((options.changed ?? []).map((file) => projectRelative(root, file)).filter(Boolean)))
  const explicitChanged = Array.from(new Set((input.changed ?? []).map((file) => projectRelative(root, String(file))).filter(Boolean)))
  const git = gitChanges(root, {
    ...(options.git ?? {}),
    range: options.git?.range ?? (typeof input.changedSince === "string" ? input.changedSince : null),
    lookup: [...sessionChanged, ...explicitChanged].filter((file) => isProjectRelative(file) && !fs.existsSync(path.resolve(root, file))),
  })
  const requestedRange = options.git?.range ?? (typeof input.changedSince === "string" ? input.changedSince : null)
  const gitChanged = [...git.staged, ...git.dirty, ...(git.range ?? [])]
  const changed = Array.from(new Set([...sessionChanged, ...explicitChanged, ...gitChanged]))
  // Dirty/staged paths are useful reporting, but belong to the whole checkout:
  // another session's work must neither satisfy this delivery's docs/memory checks
  // nor move its log freshness bound. The caller owns its session paths, explicit
  // paths and the paths in an explicitly declared committed range.
  const eligibleChanged = Array.from(new Set([...sessionChanged, ...explicitChanged, ...(git.range ?? [])]))
    .filter(isProjectRelative)
  const conventions = loadConventions(root)
  const failures: DeliveryFailure[] = []
  if (requestedRange && git.rangeError) {
    failures.push({
      check: "tests",
      code: "git-range-unresolved",
      message: `changedSince range ${requestedRange} was not resolved: ${git.rangeError}`,
      paths: [requestedRange],
    })
  }
  const codeChanged = eligibleChanged.filter((file) => isCode(file, conventions, root))
  const verifiedChanged = eligibleChanged.filter((file) => isVerifiedChange(file, conventions, root))

  const argument = typeof input.check === "string" ? input.check.trim() : ""
  const recorded = conventions.check
  const command = argument ? { text: argument, source: "argument" as const } : recorded ? { text: recorded, source: "project" as const } : null
  const status = typeof input.checkStatus === "number" && Number.isFinite(input.checkStatus) ? Math.trunc(input.checkStatus) : null
  let commandRun: CommandRun | null = null
  let log: CheckLogEvidence | null = null
  if (command) {
    // This tool never executes a command and never asks the host to: the caller
    // runs it with its own shell, under its own policy, and reports the status.
    // A status is accepted only beside a log the tool can stat and hash, and a
    // command the project records must be the command that was actually run.
    if (status === null) {
      failures.push({ check: "tests", code: "command-unverified", message: `delivery_check does not execute commands: run ${command.text} with your own shell tool and pass the exit status you observed as checkStatus` })
    } else {
      commandRun = { text: command.text, source: command.source, expected: recorded, status, observed: "declared" }
      if (argument && recorded && !sameCommand(argument, recorded)) {
        failures.push({
          check: "tests",
          code: "command-mismatch",
          message: `the project records its check as \`${recorded}\`; this call declared \`${argument}\` — run the recorded command ${recorded}, or update .opencode/project.json if the recorded command is out of date`,
        })
      }
      if (status !== 0) {
        failures.push({ check: "tests", code: "command-failed", message: `check command ${command.text} was declared with exit status ${status}` })
      }
      const corroboration = corroborateLog(
        root,
        input,
        verifiedChanged,
        git.rangeDeletions,
        git.stagedDeletions,
        git.unrecorded,
        git.indexMtimeMs,
        options,
        status === 0,
      )
      log = corroboration.evidence
      failures.push(...corroboration.failures)
    }
  } else if (status !== null) {
    failures.push({ check: "tests", code: "command-missing", message: `checkStatus ${status} was declared but no check command is recorded in .opencode/project.json and none was given in this call` })
  } else if (codeChanged.length > 0) {
    failures.push({ check: "tests", code: "command-missing", message: `code changed (${codeChanged.slice(0, 5).join(", ")}${codeChanged.length > 5 ? ", …" : ""}) and no check command was recorded in .opencode/project.json or given in this call`, paths: codeChanged })
  }

  const reason = typeof input.docsReason === "string" ? input.docsReason.trim() : ""
  const declared = Array.from(new Set((input.docs ?? []).map((entry) => normalizeRelative(String(entry))).filter(Boolean)))
  const changedDocs: string[] = []
  for (const entry of declared) {
    const absolute = path.resolve(root, entry)
    const relative = toPosix(path.relative(root, absolute))
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      failures.push({ check: "docs", code: "docs-outside", message: `declared docs path escapes the project: ${entry}`, paths: [entry] })
      continue
    }
    const owner = componentOf(entry)
    const boundary = owner ? componentRootInside(root, owner) : path.resolve(root)
    if (!boundary || !realPathWithin(absolute, boundary)) {
      failures.push({
        check: "docs",
        code: "docs-outside",
        message: owner
          ? `declared docs path escapes its owning component ${owner}: ${entry}`
          : `declared docs path resolves outside the project: ${entry}`,
        paths: [entry],
      })
      continue
    }
    if (!isFile(absolute) && !isDirectory(absolute)) {
      failures.push({ check: "docs", code: "docs-path-missing", message: `declared docs path does not exist: ${entry}`, paths: [entry] })
      continue
    }
    const ownerBoundary = boundary
    if (eligibleChanged.some((file) => {
      if (file !== entry && !file.startsWith(`${entry}/`)) return false
      return realPathWithin(path.resolve(root, file), ownerBoundary)
    })) changedDocs.push(entry)
  }
  if (codeChanged.length > 0 && declared.length === 0 && !reason) {
    failures.push({ check: "docs", code: "docs-missing", message: `code changed (${codeChanged.slice(0, 5).join(", ")}${codeChanged.length > 5 ? ", …" : ""}) and no docs path was declared`, paths: codeChanged })
  }
  if (codeChanged.length > 0 && declared.length > 0 && changedDocs.length === 0 && !reason) {
    failures.push({ check: "docs", code: "docs-unchanged", message: `declared docs were not among the changed files: ${declared.join(", ")}`, paths: declared })
  }

  const decisions = Array.from(new Set((input.decisions ?? []).map((entry) => String(entry).trim()).filter(Boolean)))
  const decisionStates: DecisionState[] = []
  const decisionResolution: DecisionResolution[] = []
  if (decisions.length > 0) {
    // First root: the memory root reachable from the session directory.
    const sessionRoot = resolveMemoryRoot(root, conventions)
    // Then the memory root of every component that owns a changed path, in
    // changed order. Bounded by this delivery's own paths — a component that owns
    // nothing here is never searched, so this is not a sweep of every component.
    const realRoot = realPathOrNearest(root)
    const components = Array.from(new Set(eligibleChanged.map((file) => {
      if (!realRoot) return null
      const candidate = realPathOrNearest(path.resolve(root, file))
      if (!candidate || !isWithinPath(realRoot, candidate)) return null
      const actualPath = toPosix(path.relative(realRoot, candidate))
      return componentOf(actualPath)
    }).filter((entry): entry is string => Boolean(entry))))
    const componentRoots = components
      .map((component) => componentRootInside(root, component))
      .filter((directory): directory is string => Boolean(directory))
      .filter((directory) => isFileWithin(path.join(directory, "MEMORY.md"), directory))
    const roots: string[] = []
    for (const candidate of [sessionRoot, ...componentRoots]) {
      if (candidate && !roots.includes(candidate)) roots.push(candidate)
    }
    if (roots.length === 0) {
      failures.push({ check: "memory", code: "memory-root-missing", message: `declared decisions need a memory root with MEMORY.md, none was found from ${root}`, paths: decisions })
    } else {
      for (const id of decisions) {
        const resolution = resolveDecision(root, roots, id)
        decisionResolution.push(resolution)
        decisionStates.push({ id, state: resolution.state })
        if (resolution.state === "active") continue
        const noteAt = (label: string) => `${label === "." ? "" : `${label}/`}docs/memory/${id}.md`
        const messages: Record<string, string> = {
          missing: resolution.searched.length > 1
            ? `decision ${id} has no note in any memory root searched: ${resolution.searched.map(noteAt).join(", ")}`
            : `decision ${id} has no note at ${noteAt(resolution.searched[0] ?? ".")}`,
          unclaimed: `decision ${id} has no active claim in docs/memory/provenance.json`,
          unlisted: `decision ${id} is not linked from MEMORY.md`,
          edited: `decision ${id} was edited outside the reviewed writer (its note hash does not match provenance)`,
        }
        failures.push({ check: "memory", code: `decision-${resolution.state}`, message: messages[resolution.state] ?? `decision ${id} is ${resolution.state}`, paths: [id] })
      }
    }
  }

  const notes: string[] = [git.note]
  const scratch = await evaluateScratch(root, conventions, options)
  notes.push(scratch.report.note)
  failures.push(...scratch.failures)

  return {
    ok: failures.length === 0,
    root,
    behaviour: typeof input.behaviour === "string" ? input.behaviour.trim() : "",
    changed,
    changeSource: { session: sessionChanged, explicit: explicitChanged, git, eligible: eligibleChanged },
    conventions,
    command: commandRun,
    decisions: decisionStates,
    decisionResolution,
    log,
    failures,
    notes,
    scratch: scratch.report,
  }
}

/** Extract the file paths a built-in edit, write or patch call touched. */
export function changedPaths(tool: string, input: unknown): string[] {
  const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {}
  const files: string[] = []
  const single = value.filePath ?? value.path ?? value.file
  if (typeof single === "string" && single.trim()) files.push(single.trim())
  const many = value.filePaths ?? value.paths
  if (Array.isArray(many)) {
    for (const entry of many) if (typeof entry === "string" && entry.trim()) files.push(entry.trim())
  }
  if (tool === "patch") {
    const text = typeof value.patchText === "string" ? value.patchText : typeof value.patch === "string" ? value.patch : ""
    for (const line of text.split(/\r?\n/)) {
      const match = /^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/.exec(line.trim())
      if (match) files.push(match[1].trim())
      const move = /^\*\*\* Move to:\s*(.+)$/.exec(line.trim())
      if (move) files.push(move[1].trim())
    }
  }
  return Array.from(new Set(files))
}
