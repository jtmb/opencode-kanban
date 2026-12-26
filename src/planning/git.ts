// Read-only git path discovery. No plugin imports, so `node --test` can import
// this file directly.
//
// The component's no-execution rule (docs/DELIVERY-CHECK.md) forbids spawning
// any process, and `test/delivery-check.test.mjs` enforces it for the plugin's
// own modules: `git status` is not available here. This file reads the
// repository's own files instead — `.git/HEAD`, refs, `packed-refs`, the index,
// and the object database both loose and packed (with delta resolution) — and
// reports exactly what it could read: an unreadable or unsupported index leaves
// staged/dirty paths empty, while an explicitly requested commit range is
// attempted first and retained if that optional checkout scan later degrades.
// No read failure is guessed into a path list or thrown to the caller.

import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import zlib from "node:zlib"

export interface GitOptions {
  /** Set false to skip discovery entirely. */
  enabled?: boolean
  /** A commit range (`A..B`, `A...B`) or a single commit whose own diff is added. */
  range?: string | null
  /**
   * Milliseconds allowed for the entire read, beginning before repository discovery. Default 1000; with a
   * `range` or `lookup`, whose answer the caller depends on, 10000, of which the worktree scan still gets
   * only what is left of the first 1000.
   */
  deadlineMs?: number
  /** Worktree entries compared before the result is marked partial. Default 20000. */
  entries?: number
  /** Tree entries read while resolving a commit. Default 200000. */
  treeEntries?: number
  /** Total file bytes to read across metadata, objects, packs and worktree files. Default 256 MiB. */
  maxReadBytes?: number
  /** Total work units for attribute parsing and glob matching. Default 1,000,000. */
  attributeWork?: number
  /** Re-read file contents even when the index stat appears clean. Intended for verification and tests. */
  forceWorktreeCheck?: boolean
  /** Project-relative paths to look up in the index and in HEAD's tree; the answer is `unrecorded`. */
  lookup?: string[]
}

export interface GitChanges {
  /** True when a git repository containing the project root was found, its index read and its HEAD tree resolved. */
  available: boolean
  /** Project-relative worktree root, when a repository was found. */
  worktree: string | null
  /** The commit HEAD points at, when it could be read. */
  head: string | null
  /** Explicit HEAD/ref failure, distinct from a genuinely unborn branch. */
  headError: string | null
  /** Index paths whose content differs from HEAD: what a commit would record. */
  staged: string[]
  /** Paths deleted from the index relative to HEAD. */
  stagedDeletions: string[]
  /** Paths of `lookup` that are in neither the index nor HEAD. Empty when either could not be read. */
  unrecorded: string[]
  /** Millisecond mtime of the current index, used as the staged-deletion freshness anchor. */
  indexMtimeMs: number | null
  /** Index paths whose file on disk differs from the index: unstaged work. */
  dirty: string[]
  /** Paths from the requested commit range, when one was given and resolved. */
  range: string[] | null
  /** Deleted range paths and their deleting-commit time; null means the time is unknown. */
  rangeDeletions: Array<{ path: string; mtimeMs: number | null }> | null
  /** Whole-second timestamp of the right-side endpoint commit, when available. */
  rangeEndpointMtimeMs: number | null
  /** A range that was rejected rather than guessed. */
  rangeError: string | null
  /** The range as the caller wrote it. */
  rangeArgument: string | null
  /** True when a bound stopped the comparison, so the lists are a lower bound. */
  partial: boolean
  /** What was read, in words, or why nothing was. */
  note: string
}

interface GitLocation {
  /** Directory holding the worktree; index paths are relative to it. */
  worktree: string
  /** Directory holding HEAD and this worktree's index. */
  gitDir: string
  /** Directory holding objects and shared refs (differs in a linked worktree). */
  commonDir: string
}

interface GitObject {
  type: string
  body: Buffer
}

interface PackIndex {
  packFile: string
  /** Object id -> byte offset in the pack file. */
  offsets: Map<string, number>
}

interface GitStore {
  location: GitLocation
  budget: ReadBudget
  packs: PackIndex[] | null
  /** Objects already read, by `oid` or by `<packFile>:<offset>`. */
  cache: Map<string, GitObject>
  /** Open pack file handles, closed by `closeStore`. */
  handles: Map<string, number>
  metadata: Map<string, string | null>
}

interface IndexEntry {
  name: string
  oid: string
  mode: number
  /** 0 for a normal entry, 1-3 for a merge conflict stage. */
  stage: number
  ctimeSec: number
  ctimeNsec: number
  mtimeSec: number
  mtimeNsec: number
  dev: number
  ino: number
  uid: number
  gid: number
  size: number
}

interface ReadBudget {
  deadlineAt: number
  /** When the optional worktree scan stops; never later than `deadlineAt`. */
  scanDeadlineAt: number
  timedOut: boolean
  partial: boolean
  reasons: string[]
  bytesRead: number
  maxReadBytes: number
  attributeWorkLeft: number
  maxAttributeWork: number
  attributeWorkUsed: number
  metadataBytes: number
  inflatedBytes: number
  packIndexBytes: number
  packCount: number
  treeEntries: number
}

const MAX_FILE_HASH_BYTES = 8 * 1024 * 1024
const MIN_PACK_WINDOW = 64 * 1024
const MAX_PACK_WINDOW = 32 * 1024 * 1024
const MAX_INDEX_BYTES = 64 * 1024 * 1024
const MAX_METADATA_BYTES = 16 * 1024 * 1024
const MAX_PACK_INDEX_BYTES = 64 * 1024 * 1024
const MAX_PACK_INDEX_TOTAL_BYTES = 128 * 1024 * 1024
const MAX_PACK_INDEXES = 64
const MAX_OBJECT_BYTES = 32 * 1024 * 1024
const MAX_INFLATED_BYTES = 128 * 1024 * 1024
const MAX_TREE_ENTRIES = 200000
const MAX_COMMIT_PARENTS = 256
const MAX_RANGE_DELETION_COMMITS = 20_000
const MAX_TOTAL_READ_BYTES = 256 * 1024 * 1024
const MAX_METADATA_TOTAL_BYTES = 32 * 1024 * 1024
const MAX_ATTRIBUTE_WORK = 1_000_000
const MAX_ATTRIBUTE_PATTERN_LENGTH = 4096
const MAX_READ_DEADLINE_MS = 10_000
const DEFAULT_READ_DEADLINE_MS = 1000
const MAX_WORKTREE_ENTRIES = 100_000
const MAX_PACK_OBJECTS = 500_000

function notePartial(budget: ReadBudget, message: string): void {
  budget.partial = true
  if (!budget.reasons.includes(message)) budget.reasons.push(message)
}

function budgetExpired(budget: ReadBudget, stage: string): boolean {
  if (budget.timedOut) return true
  if (Date.now() < budget.deadlineAt) return false
  budget.timedOut = true
  notePartial(budget, `git read budget expired during ${stage}`)
  return true
}

function createBudget(options: GitOptions): ReadBudget {
  const startedAt = Date.now()
  const deadlineMs = Number.isFinite(options.deadlineMs) && (options.deadlineMs as number) >= 0
    ? Math.min(Number(options.deadlineMs), MAX_READ_DEADLINE_MS)
    : options.range?.trim() || options.lookup?.length ? MAX_READ_DEADLINE_MS : DEFAULT_READ_DEADLINE_MS
  const maxReadBytes = Number.isFinite(options.maxReadBytes) && (options.maxReadBytes as number) >= 0
    ? Math.min(Number(options.maxReadBytes), MAX_TOTAL_READ_BYTES)
    : MAX_TOTAL_READ_BYTES
  const maxAttributeWork = Number.isFinite(options.attributeWork) && (options.attributeWork as number) >= 0
    ? Math.min(Number(options.attributeWork), MAX_ATTRIBUTE_WORK)
    : MAX_ATTRIBUTE_WORK
  return {
    deadlineAt: startedAt + deadlineMs,
    scanDeadlineAt: startedAt + (Number.isFinite(options.deadlineMs) ? deadlineMs : DEFAULT_READ_DEADLINE_MS),
    timedOut: false,
    partial: false,
    reasons: [],
    bytesRead: 0,
    maxReadBytes,
    attributeWorkLeft: maxAttributeWork,
    maxAttributeWork,
    attributeWorkUsed: 0,
    metadataBytes: 0,
    inflatedBytes: 0,
    packIndexBytes: 0,
    packCount: 0,
    treeEntries: 0,
  }
}

function readBytes(file: string, maxBytes: number, budget: ReadBudget, label: string): Buffer | null {
  if (budgetExpired(budget, label)) return null
  let handle: number | null = null
  try {
    handle = fs.openSync(file, "r")
    const stat = fs.fstatSync(handle)
    if (!stat.isFile()) return null
    const remainingTotal = budget.maxReadBytes - budget.bytesRead
    if (remainingTotal <= 0) {
      notePartial(budget, `git read bytes exceed the ${budget.maxReadBytes}-byte total limit`)
      return null
    }
    const allowed = Math.min(maxBytes, remainingTotal)
    if (stat.size > allowed) {
      notePartial(budget, `${label} is over its ${allowed}-byte read limit`)
      return null
    }
    const value = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < value.length) {
      if (budgetExpired(budget, label)) return null
      const length = Math.min(64 * 1024, value.length - offset)
      const read = fs.readSync(handle, value, offset, length, offset)
      if (read === 0) {
        notePartial(budget, `${label} was truncated while being read`)
        return null
      }
      offset += read
      budget.bytesRead += read
    }
    const after = fs.fstatSync(handle)
    if (after.size > allowed) {
      notePartial(budget, `${label} grew beyond its ${allowed}-byte read limit`)
      return null
    }
    if (budgetExpired(budget, label)) return null
    return value
  } catch (error: any) {
    if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") {
      notePartial(budget, `could not read ${label}`)
    }
    return null
  } finally {
    if (handle !== null) {
      try {
        fs.closeSync(handle)
      } catch {
        /* already closed */
      }
    }
  }
}

/** Read a pack window through the same byte and time budget as every other file. */
function readHandleWindow(store: GitStore, handle: number, length: number, position: number, label: string): Buffer | null {
  const budget = store.budget
  if (budgetExpired(budget, label)) return null
  let stat: fs.Stats
  try {
    stat = fs.fstatSync(handle)
  } catch {
    notePartial(budget, `could not stat ${label}`)
    return null
  }
  if (!stat.isFile()) {
    notePartial(budget, `${label} is not a regular file`)
    return null
  }
  const remainingFileBytes = Math.max(0, stat.size - position)
  const readLength = Math.min(length, remainingFileBytes)
  const remainingBudget = budget.maxReadBytes - budget.bytesRead
  if (readLength > remainingBudget) {
    notePartial(budget, `git read bytes exceed the ${budget.maxReadBytes}-byte total limit`)
    return null
  }
  const buffer = Buffer.allocUnsafe(readLength)
  let offset = 0
  try {
    while (offset < readLength) {
      if (budgetExpired(budget, label)) return null
      const read = fs.readSync(handle, buffer, offset, readLength - offset, position + offset)
      if (read === 0) {
        notePartial(budget, `${label} was truncated while being read`)
        return null
      }
      offset += read
      budget.bytesRead += read
    }
  } catch {
    notePartial(budget, `could not read ${label}`)
    return null
  }
  if (budgetExpired(budget, label)) return null
  return buffer
}

function readText(file: string, budget: ReadBudget, label = path.basename(file)): string | null {
  const remaining = MAX_METADATA_TOTAL_BYTES - budget.metadataBytes
  if (remaining <= 0) {
    notePartial(budget, `git metadata exceeds the ${MAX_METADATA_TOTAL_BYTES}-byte total limit`)
    return null
  }
  const value = readBytes(file, Math.min(MAX_METADATA_BYTES, remaining), budget, label)
  if (value) budget.metadataBytes += value.length
  return value ? value.toString("utf8") : null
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

function commonDirOf(gitDir: string, budget: ReadBudget): string {
  const text = readText(path.join(gitDir, "commondir"), budget, "git commondir metadata")
  if (text && text.trim()) return path.resolve(gitDir, text.trim())
  return gitDir
}

/** Walk up from the project root for a `.git` directory, or a `.git` file naming one. */
function gitLocation(root: string, budget: ReadBudget): GitLocation | null {
  let current = path.resolve(root)
  for (let depth = 0; depth < 32; depth += 1) {
    if (budgetExpired(budget, "repository discovery")) return null
    const dotgit = path.join(current, ".git")
    if (isDirectory(dotgit)) return { worktree: current, gitDir: dotgit, commonDir: commonDirOf(dotgit, budget) }
    if (isFile(dotgit)) {
      const text = readText(dotgit, budget, "git directory pointer")
      const match = text ? /^gitdir:\s*(.+)$/m.exec(text) : null
      if (!match) return null
      const gitDir = path.resolve(current, match[1].trim())
      return { worktree: current, gitDir, commonDir: commonDirOf(gitDir, budget) }
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return null
}

function createStore(location: GitLocation, budget: ReadBudget): GitStore {
  return { location, budget, packs: null, cache: new Map(), handles: new Map(), metadata: new Map() }
}

function closeStore(store: GitStore): void {
  for (const handle of store.handles.values()) {
    try {
      fs.closeSync(handle)
    } catch {
      /* already closed */
    }
  }
  store.handles.clear()
  store.cache.clear()
  store.metadata.clear()
}

function metadataText(store: GitStore, file: string, label: string): string | null {
  if (store.metadata.has(file)) return store.metadata.get(file) ?? null
  const value = readText(file, store.budget, label)
  store.metadata.set(file, value)
  return value
}

type RefResolution =
  | { state: "resolved"; oid: string }
  | { state: "missing" }
  | { state: "invalid"; error: string }

function validRefTarget(name: string): boolean {
  if (!name.startsWith("refs/") || name.includes("..") || name.includes("//") || name.includes("@{") || name.endsWith("/") || name.endsWith(".")) {
    return false
  }
  const forbidden = new Set(["~", "^", ":", "?", "*", "[", "\\"])
  return name.split("/").every((part) => {
    if (!part || part.startsWith(".") || part.endsWith(".lock")) return false
    for (const character of part) {
      const code = character.charCodeAt(0)
      if (code <= 0x20 || code === 0x7f || forbidden.has(character)) return false
    }
    return true
  })
}

function pathPresence(file: string): "present" | "missing" | "unreadable" {
  try {
    fs.lstatSync(file)
    return "present"
  } catch (error: any) {
    return error?.code === "ENOENT" || error?.code === "ENOTDIR" ? "missing" : "unreadable"
  }
}

function resolveRef(store: GitStore, name: string, depth = 0): RefResolution {
  if (depth > 5) return { state: "invalid", error: `symbolic ref ${name} is nested too deeply` }
  if (!name) return { state: "invalid", error: "ref name is empty" }
  if (path.isAbsolute(name) || name.includes("\\") || name.split("/").some((part) => !part || part === "." || part === "..")) {
    return { state: "invalid", error: `ref name ${name} is not safely relative` }
  }
  if (budgetExpired(store.budget, "ref resolution")) {
    return { state: "invalid", error: store.budget.reasons.at(-1) ?? "ref resolution exceeded its read budget" }
  }
  const { location } = store
  for (const base of [location.gitDir, location.commonDir]) {
    const file = path.join(base, name)
    const presence = pathPresence(file)
    if (presence === "missing") continue
    if (presence === "unreadable") return { state: "invalid", error: `ref ${name} exists but its path could not be inspected` }
    const text = metadataText(store, file, `git ref ${name}`)
    if (text === null) return { state: "invalid", error: `ref ${name} exists but could not be read` }
    const value = text.trim()
    if (!value) return { state: "invalid", error: `ref ${name} is empty` }
    const symbolic = /^ref:\s*(.+)$/.exec(value)
    if (symbolic) {
      const target = symbolic[1].trim()
      const resolved = resolveRef(store, target, depth + 1)
      if (resolved.state === "missing") return { state: "invalid", error: `symbolic ref ${name} points to missing ref ${target}` }
      return resolved
    }
    if (/^[0-9a-f]{40}$/i.test(value)) return { state: "resolved", oid: value.toLowerCase() }
    return { state: "invalid", error: `ref ${name} contains an invalid object id or symbolic-ref value` }
  }
  for (const base of [location.commonDir, location.gitDir]) {
    const file = path.join(base, "packed-refs")
    const presence = pathPresence(file)
    if (presence === "missing") continue
    if (presence === "unreadable") return { state: "invalid", error: "packed refs exist but their path could not be inspected" }
    const text = metadataText(store, file, "git packed-refs metadata")
    if (text === null) return { state: "invalid", error: "packed refs exist but could not be read" }
    let lineStart = 0
    while (lineStart <= text.length) {
      if (budgetExpired(store.budget, "packed-ref parsing")) {
        return { state: "invalid", error: store.budget.reasons.at(-1) ?? "packed-ref parsing exceeded its read budget" }
      }
      const newline = text.indexOf("\n", lineStart)
      const lineEnd = newline < 0 ? text.length : newline
      const line = text.slice(lineStart, lineEnd).trim()
      lineStart = newline < 0 ? text.length + 1 : newline + 1
      if (!line || line.startsWith("#") || line.startsWith("^")) continue
      const [oid, refName] = line.trim().split(/\s+/)
      if (refName !== name) continue
      if (/^[0-9a-f]{40}$/i.test(oid)) return { state: "resolved", oid: oid.toLowerCase() }
      return { state: "invalid", error: `packed ref ${name} contains an invalid object id` }
    }
  }
  return { state: "missing" }
}

function resolveHead(store: GitStore): { oid: string | null; unborn: boolean; error: string | null } {
  const file = path.join(store.location.gitDir, "HEAD")
  const presence = pathPresence(file)
  if (presence === "missing") return { oid: null, unborn: false, error: "HEAD file is missing" }
  if (presence === "unreadable") return { oid: null, unborn: false, error: "HEAD exists but its path could not be inspected" }
  const text = metadataText(store, file, "git HEAD metadata")
  if (text === null) return { oid: null, unborn: false, error: "HEAD exists but could not be read" }
  const value = text.trim()
  const symbolic = /^ref:\s*(.+)$/.exec(value)
  if (symbolic) {
    const target = symbolic[1].trim()
    if (!validRefTarget(target)) return { oid: null, unborn: false, error: `HEAD points to invalid ref ${target}` }
    const resolved = resolveRef(store, target)
    if (resolved.state === "resolved") return { oid: resolved.oid, unborn: false, error: null }
    if (resolved.state === "missing" && /^refs\/heads\/[^/]+(?:\/[^/]+)*$/.test(target)) {
      return { oid: null, unborn: true, error: null }
    }
    if (resolved.state === "missing") return { oid: null, unborn: false, error: `symbolic HEAD points to missing ref ${target}` }
    return { oid: null, unborn: false, error: resolved.error }
  }
  if (/^[0-9a-f]{40}$/i.test(value)) return { oid: value.toLowerCase(), unborn: false, error: null }
  return { oid: null, unborn: false, error: "HEAD contains an invalid object id or symbolic-ref value" }
}

// ---------------------------------------------------------------------------
// object database: loose objects, then packs with delta resolution
// ---------------------------------------------------------------------------

function parsePackIndex(file: string, store: GitStore): PackIndex | null {
  const budget = store.budget
  if (budget.packCount >= MAX_PACK_INDEXES) {
    notePartial(budget, `git pack-index count exceeds the ${MAX_PACK_INDEXES}-index limit`)
    return null
  }
  if (budget.packIndexBytes >= MAX_PACK_INDEX_TOTAL_BYTES) {
    notePartial(budget, `git pack-index bytes exceed the ${MAX_PACK_INDEX_TOTAL_BYTES}-byte total limit`)
    return null
  }
  const remaining = MAX_PACK_INDEX_TOTAL_BYTES - budget.packIndexBytes
  const buffer = readBytes(file, Math.min(MAX_PACK_INDEX_BYTES, remaining), budget, "git pack index")
  if (!buffer || buffer.length < 4) {
    if (buffer) notePartial(budget, "git pack index is truncated")
    return null
  }
  budget.packCount += 1
  budget.packIndexBytes += buffer.length
  const offsets = new Map<string, number>()
  if (buffer.readUInt32BE(0) === 0xff744f63) {
    // Version 2: fanout, sorted ids, crcs, 32-bit offsets, 64-bit offsets.
    if (buffer.length < 8 + 256 * 4 || buffer.readUInt32BE(4) !== 2) {
      notePartial(budget, "git pack index has an unsupported or truncated version")
      return null
    }
    const count = buffer.readUInt32BE(8 + 255 * 4)
    const ids = 8 + 256 * 4
    const crcs = ids + count * 20
    const table = crcs + count * 4
    const large = table + count * 4
    if (count > MAX_PACK_OBJECTS || large > buffer.length) {
      notePartial(budget, "git pack index object table is invalid or exceeds its entry limit")
      return null
    }
    for (let index = 0; index < count; index += 1) {
      if ((index & 0x3fff) === 0 && budgetExpired(budget, "pack-index parsing")) return null
      const oid = buffer.toString("hex", ids + index * 20, ids + index * 20 + 20)
      const value = buffer.readUInt32BE(table + index * 4)
      if (value & 0x80000000) {
        const at = large + (value & 0x7fffffff) * 8
        if (at + 8 > buffer.length) {
          notePartial(budget, "git pack index has a truncated large-offset table")
          return null
        }
        offsets.set(oid, buffer.readUInt32BE(at) * 0x100000000 + buffer.readUInt32BE(at + 4))
      } else {
        offsets.set(oid, value)
      }
    }
  } else {
    // Version 1: fanout, then (offset, id) pairs.
    if (buffer.length < 256 * 4) {
      notePartial(budget, "git pack index v1 fanout is truncated")
      return null
    }
    const count = buffer.readUInt32BE(255 * 4)
    const start = 256 * 4
    if (count > MAX_PACK_OBJECTS || start + count * 24 > buffer.length) {
      notePartial(budget, "git pack index v1 object table is invalid or exceeds its entry limit")
      return null
    }
    for (let index = 0; index < count; index += 1) {
      if ((index & 0x3fff) === 0 && budgetExpired(budget, "pack-index parsing")) return null
      const at = start + index * 24
      offsets.set(buffer.toString("hex", at + 4, at + 24), buffer.readUInt32BE(at))
    }
  }
  return { packFile: file.replace(/\.idx$/i, ".pack"), offsets }
}

function packs(store: GitStore): PackIndex[] {
  if (store.packs) return store.packs
  if (budgetExpired(store.budget, "pack-index discovery")) return []
  const directory = path.join(store.location.commonDir, "objects", "pack")
  let names: string[] = []
  let dir: fs.Dir | null = null
  try {
    dir = fs.opendirSync(directory)
    for (;;) {
      if (budgetExpired(store.budget, "pack-index discovery")) break
      const entry = dir.readSync()
      if (!entry) break
      if (!entry.isFile() || !entry.name.endsWith(".idx")) continue
      if (names.length >= MAX_PACK_INDEXES) {
        notePartial(store.budget, `git pack-index count exceeds the ${MAX_PACK_INDEXES}-index limit`)
        break
      }
      names.push(entry.name)
    }
  } catch {
    names = []
  } finally {
    try {
      dir?.closeSync()
    } catch {
      /* already closed */
    }
  }
  names.sort()
  store.packs = names
    .map((name) => parsePackIndex(path.join(directory, name), store))
    .filter((entry): entry is PackIndex => Boolean(entry))
  return store.packs
}

function packHandle(store: GitStore, packFile: string): number | null {
  const open = store.handles.get(packFile)
  if (open !== undefined) return open
  try {
    const handle = fs.openSync(packFile, "r")
    store.handles.set(packFile, handle)
    return handle
  } catch {
    return null
  }
}

/** Read a window and inflate it, growing the window until the stream ends. */
function inflateAt(store: GitStore, packFile: string, offset: number): Buffer | null {
  const budget = store.budget
  const handle = packHandle(store, packFile)
  if (handle === null) return null
  const remainingOutput = Math.min(MAX_OBJECT_BYTES, MAX_INFLATED_BYTES - budget.inflatedBytes)
  if (remainingOutput <= 0) {
    notePartial(budget, `inflated git object output exceeds the ${MAX_INFLATED_BYTES}-byte total limit`)
    return null
  }
  let size = MIN_PACK_WINDOW
  for (;;) {
    if (budgetExpired(budget, "packed-object inflation")) return null
    const buffer = readHandleWindow(store, handle, size, offset, "packed git object")
    if (!buffer || buffer.length === 0) return null
    try {
      const inflated = zlib.inflateSync(buffer, { maxOutputLength: remainingOutput })
      budget.inflatedBytes += inflated.length
      if (budgetExpired(budget, "packed-object inflation")) return null
      return inflated
    } catch (error: any) {
      if (error?.code === "ERR_BUFFER_TOO_LARGE") {
        notePartial(budget, `inflated git object exceeds the ${remainingOutput}-byte output limit`)
        return null
      }
      if (buffer.length < size || size >= MAX_PACK_WINDOW) return null
      size = Math.min(size * 4, MAX_PACK_WINDOW)
    }
  }
}

function applyDelta(base: Buffer, delta: Buffer, budget: ReadBudget): Buffer | null {
  let offset = 0
  const varint = (): number => {
    let value = 0
    let shift = 1
    for (;;) {
      const byte = delta[offset]
      offset += 1
      if (byte === undefined) return -1
      value += (byte & 0x7f) * shift
      if (!(byte & 0x80)) return value
      shift *= 128
      if (shift > 2 ** 42) return -1
    }
  }
  const sourceSize = varint()
  const targetSize = varint()
  if (sourceSize < 0 || targetSize < 0 || sourceSize !== base.length) return null
  if (targetSize > MAX_OBJECT_BYTES || targetSize > MAX_INFLATED_BYTES - budget.inflatedBytes) {
    notePartial(budget, `delta output exceeds the ${Math.min(MAX_OBJECT_BYTES, MAX_INFLATED_BYTES - budget.inflatedBytes)}-byte output limit`)
    return null
  }
  const out = Buffer.alloc(targetSize)
  let written = 0
  let operations = 0
  while (offset < delta.length) {
    operations += 1
    if ((operations & 0x3fff) === 0 && budgetExpired(budget, "delta application")) return null
    const command = delta[offset]
    offset += 1
    if (command & 0x80) {
      let copyOffset = 0
      let copySize = 0
      if (command & 0x01) copyOffset += delta[offset++] ?? 0
      if (command & 0x02) copyOffset += (delta[offset++] ?? 0) * 0x100
      if (command & 0x04) copyOffset += (delta[offset++] ?? 0) * 0x10000
      if (command & 0x08) copyOffset += (delta[offset++] ?? 0) * 0x1000000
      if (command & 0x10) copySize += delta[offset++] ?? 0
      if (command & 0x20) copySize += (delta[offset++] ?? 0) * 0x100
      if (command & 0x40) copySize += (delta[offset++] ?? 0) * 0x10000
      if (copySize === 0) copySize = 0x10000
      if (copyOffset + copySize > base.length || written + copySize > out.length) return null
      base.copy(out, written, copyOffset, copyOffset + copySize)
      written += copySize
    } else if (command > 0) {
      if (offset + command > delta.length || written + command > out.length) return null
      delta.copy(out, written, offset, offset + command)
      offset += command
      written += command
    } else {
      return null
    }
  }
  if (written !== out.length) return null
  budget.inflatedBytes += out.length
  return out
}

function readPackedObject(store: GitStore, packFile: string, at: number, depth = 0): GitObject | null {
  if (budgetExpired(store.budget, "packed-object read")) return null
  if (depth > 32) return null
  const key = `${packFile}:${at}`
  const cached = store.cache.get(key)
  if (cached) return cached
  const handle = packHandle(store, packFile)
  if (handle === null) return null
  const header = readHandleWindow(store, handle, 32, at, "packed git object header")
  if (!header || header.length < 2) return null
  const read = header.length
  let offset = 0
  let byte = header[offset]
  offset += 1
  const kind = (byte >> 4) & 0x7
  let size = byte & 0x0f
  let shift = 4
  while (byte & 0x80) {
    if (offset >= read) return null
    byte = header[offset]
    offset += 1
    size += (byte & 0x7f) * 2 ** shift
    shift += 7
    if (shift > 49 || size > MAX_OBJECT_BYTES) {
      notePartial(store.budget, `packed git object exceeds the ${MAX_OBJECT_BYTES}-byte object limit`)
      return null
    }
  }
  const names: Record<number, string> = { 1: "commit", 2: "tree", 3: "blob", 4: "tag" }
  let body: Buffer | null = null
  if (names[kind]) {
    body = inflateAt(store, packFile, at + offset)
    if (!body || body.length !== size) {
      if (body) notePartial(store.budget, "packed git object size does not match its header")
      return null
    }
    const object = { type: names[kind], body }
    store.cache.set(key, object)
    return object
  }
  if (kind === 6) {
    // Offset delta: the base offset is encoded backwards from this object.
    let value = 0
    let byte2 = header[offset]
    offset += 1
    value = byte2 & 0x7f
    while (byte2 & 0x80) {
      if (offset >= read) return null
      byte2 = header[offset]
      offset += 1
      value = (value + 1) * 128 + (byte2 & 0x7f)
    }
    const delta = inflateAt(store, packFile, at + offset)
    if (!delta || delta.length !== size) {
      if (delta) notePartial(store.budget, "packed git delta size does not match its header")
      return null
    }
    const base = readPackedObject(store, packFile, at - value, depth + 1)
    if (!base) return null
    const patched = applyDelta(base.body, delta, store.budget)
    if (!patched) return null
    const object = { type: base.type, body: patched }
    store.cache.set(key, object)
    return object
  }
  if (kind === 7) {
    // Reference delta: a 20-byte base object id follows the header.
    if (offset + 20 > read) return null
    const baseOid = header.toString("hex", offset, offset + 20)
    offset += 20
    const delta = inflateAt(store, packFile, at + offset)
    if (!delta || delta.length !== size) {
      if (delta) notePartial(store.budget, "packed git delta size does not match its header")
      return null
    }
    const base = readObject(store, baseOid, depth + 1)
    if (!base) return null
    const patched = applyDelta(base.body, delta, store.budget)
    if (!patched) return null
    const object = { type: base.type, body: patched }
    store.cache.set(key, object)
    return object
  }
  return null
}

function readObject(store: GitStore, oid: string, depth = 0): GitObject | null {
  if (budgetExpired(store.budget, "object lookup")) return null
  if (!/^[0-9a-f]{40}$/i.test(oid)) return null
  const id = oid.toLowerCase()
  const cached = store.cache.get(id)
  if (cached) return cached
  const { commonDir, gitDir } = store.location
  const candidates = [path.join(commonDir, "objects", id.slice(0, 2), id.slice(2))]
  if (commonDir !== gitDir) candidates.push(path.join(gitDir, "objects", id.slice(0, 2), id.slice(2)))
  for (const file of candidates) {
    const compressed = readBytes(file, MAX_OBJECT_BYTES, store.budget, "loose git object")
    if (!compressed) continue
    const remainingOutput = Math.min(MAX_OBJECT_BYTES, MAX_INFLATED_BYTES - store.budget.inflatedBytes)
    if (remainingOutput <= 0) {
      notePartial(store.budget, `inflated git object output exceeds the ${MAX_INFLATED_BYTES}-byte total limit`)
      return null
    }
    try {
      const raw = zlib.inflateSync(compressed, { maxOutputLength: remainingOutput })
      store.budget.inflatedBytes += raw.length
      if (budgetExpired(store.budget, "loose-object inflation")) return null
      const nul = raw.indexOf(0)
      if (nul < 0) continue
      const header = raw.toString("latin1", 0, nul)
      const gap = header.indexOf(" ")
      if (gap < 0) continue
      const size = Number(header.slice(gap + 1))
      if (!Number.isSafeInteger(size) || size < 0 || size > MAX_OBJECT_BYTES || size !== raw.length - nul - 1) {
        notePartial(store.budget, "loose git object has an invalid or over-limit body size")
        return null
      }
      const object = { type: header.slice(0, gap), body: raw.subarray(nul + 1) }
      store.cache.set(id, object)
      return object
    } catch (error: any) {
      if (error?.code === "ERR_BUFFER_TOO_LARGE") {
        notePartial(store.budget, `loose git object exceeds the ${remainingOutput}-byte output limit`)
        return null
      }
      /* try the next location */
    }
  }
  for (const pack of packs(store)) {
    const at = pack.offsets.get(id)
    if (at === undefined) continue
    const object = readPackedObject(store, pack.packFile, at, depth)
    if (object) {
      store.cache.set(id, object)
      return object
    }
  }
  return null
}

interface CommitData {
  tree: string
  parents: string[]
  committerTimeMs: number | null
}

/** Parse a whole commit header; a missing object is not a root commit. */
function readCommit(store: GitStore, oid: string): CommitData | null {
  const object = readObject(store, oid)
  if (!object) {
    notePartial(store.budget, `commit object ${oid.slice(0, 12)} could not be read`)
    return null
  }
  if (object.type !== "commit") {
    notePartial(store.budget, `object ${oid.slice(0, 12)} is ${object.type}, not a commit`)
    return null
  }
  const text = object.body.toString("utf8")
  const headerEnd = text.indexOf("\n\n")
  if (headerEnd < 0) {
    notePartial(store.budget, `commit ${oid.slice(0, 12)} has no complete header`)
    return null
  }
  let tree: string | null = null
  const parents: string[] = []
  let committerTimeMs: number | null = null
  for (const line of text.slice(0, headerEnd).split("\n")) {
    if (line.startsWith("tree ")) {
      const value = line.slice(5)
      if (tree !== null || !/^[0-9a-f]{40}$/i.test(value)) {
        notePartial(store.budget, `commit ${oid.slice(0, 12)} has a malformed tree header`)
        return null
      }
      tree = value.toLowerCase()
    } else if (line.startsWith("parent ")) {
      const value = line.slice(7)
      if (!/^[0-9a-f]{40}$/i.test(value) || parents.length >= MAX_COMMIT_PARENTS) {
        notePartial(store.budget, `commit ${oid.slice(0, 12)} has a malformed or over-limit parent list`)
        return null
      }
      parents.push(value.toLowerCase())
    } else if (line.startsWith("committer ")) {
      const match = /^committer .+ (-?\d+) [+-]\d{4}$/.exec(line)
      const seconds = match ? Number(match[1]) : Number.NaN
      const milliseconds = seconds * 1000
      if (!Number.isSafeInteger(seconds) || !Number.isSafeInteger(milliseconds)) {
        notePartial(store.budget, `commit ${oid.slice(0, 12)} has no valid committer timestamp`)
      } else {
        committerTimeMs = milliseconds
      }
    }
  }
  if (!tree) {
    notePartial(store.budget, `commit ${oid.slice(0, 12)} has no tree header`)
    return null
  }
  return { tree, parents, committerTimeMs }
}

/** Flatten a tree into `<path> -> blob id`, skipping subtrees outside `only` (a `dir/` prefix). False when a bound or a read stopped it. */
interface TreeEntry {
  oid: string
  mode: number
}

function readTree(store: GitStore, treeOid: string, prefix: string, out: Map<string, TreeEntry>, budget: { left: number }, only = ""): boolean {
  if (budgetExpired(store.budget, "tree traversal")) return false
  const object = readObject(store, treeOid)
  if (!object || object.type !== "tree") {
    notePartial(store.budget, `tree object ${treeOid.slice(0, 12)} could not be read`)
    return false
  }
  const body = object.body
  let offset = 0
  let visited = 0
  while (offset < body.length) {
    visited += 1
    if ((visited & 0x3ff) === 0 && budgetExpired(store.budget, "tree traversal")) return false
    const space = body.indexOf(0x20, offset)
    if (space < 0) return false
    const nul = body.indexOf(0, space + 1)
    if (nul < 0 || nul + 21 > body.length) return false
    const mode = body.toString("latin1", offset, space).replace(/^0+/, "")
    const name = body.toString("utf8", space + 1, nul)
    const sha = body.toString("hex", nul + 1, nul + 21)
    offset = nul + 21
    const full = prefix ? `${prefix}/${name}` : name
    const inside = only === "" || full.startsWith(only)
    const ancestor = only !== "" && only.startsWith(`${full}/`)
    if (!inside && !ancestor) continue
    if (budget.left <= 0 || store.budget.treeEntries >= MAX_TREE_ENTRIES) {
      notePartial(store.budget, `git tree traversal exceeds the ${MAX_TREE_ENTRIES}-entry limit`)
      return false
    }
    budget.left -= 1
    store.budget.treeEntries += 1
    // A submodule (160000) is a leaf path here: its contents belong to another repository.
    if (mode === "40000") {
      if (!readTree(store, sha, full, out, budget, only)) return false
    } else if (inside) {
      out.set(full, { oid: sha, mode: Number.parseInt(mode, 8) })
    }
  }
  return true
}

function treeOfCommitData(store: GitStore, commit: CommitData, budget: { left: number }, only = ""): Map<string, TreeEntry> | null {
  const out = new Map<string, TreeEntry>()
  return readTree(store, commit.tree, "", out, budget, only) ? out : null
}

function treeOfCommit(store: GitStore, oid: string, budget: { left: number }, only = ""): Map<string, TreeEntry> | null {
  const commit = readCommit(store, oid)
  return commit ? treeOfCommitData(store, commit, budget, only) : null
}

// ---------------------------------------------------------------------------
// index and worktree
// ---------------------------------------------------------------------------

/** Parse a version 2 or 3 index. Version 4 (prefix compression) is reported, not guessed. */
function readIndex(file: string, budget: ReadBudget): { entries: IndexEntry[] } | { error: string } {
  const buffer = readBytes(file, MAX_INDEX_BYTES, budget, "git index")
  if (!buffer) return { error: budget.reasons.at(-1) ?? "no index file" }
  if (buffer.length < 12 || buffer.toString("latin1", 0, 4) !== "DIRC") return { error: "the index header is not DIRC" }
  const version = buffer.readUInt32BE(4)
  const count = buffer.readUInt32BE(8)
  if (version !== 2 && version !== 3) return { error: `index version ${version} is not supported (v2 and v3 are)` }
  const entries: IndexEntry[] = []
  const dataEnd = buffer.length - 20
  let offset = 12
  for (let index = 0; index < count; index += 1) {
    if (budgetExpired(budget, "index parsing")) return { error: "the read budget expired while parsing the index" }
    if (offset + 62 > dataEnd) return { error: "the index is truncated" }
    const ctimeSec = buffer.readUInt32BE(offset)
    const ctimeNsec = buffer.readUInt32BE(offset + 4)
    const mtimeSec = buffer.readUInt32BE(offset + 8)
    const mtimeNsec = buffer.readUInt32BE(offset + 12)
    const dev = buffer.readUInt32BE(offset + 16)
    const ino = buffer.readUInt32BE(offset + 20)
    const mode = buffer.readUInt32BE(offset + 24)
    const uid = buffer.readUInt32BE(offset + 28)
    const gid = buffer.readUInt32BE(offset + 32)
    const size = buffer.readUInt32BE(offset + 36)
    const oid = buffer.toString("hex", offset + 40, offset + 60)
    const flags = buffer.readUInt16BE(offset + 60)
    const extended = (flags & 0x4000) !== 0
    if (extended && version < 3) return { error: "an extended index entry requires index version 3" }
    const start = offset + 62 + (extended && version >= 3 ? 2 : 0)
    const length = flags & 0x0fff
    let end = start + length
    if (length === 0x0fff) {
      end = buffer.indexOf(0, start)
      if (end < 0 || end >= dataEnd) return { error: "an index entry has no name" }
    }
    if (end > dataEnd) return { error: "the index is truncated" }
    const name = buffer.toString("utf8", start, end)
    const segments = name.split("/")
    if (!name || name.startsWith("/") || name.includes("\\") || /^[a-z]:/i.test(name) || segments.some((part) => !part || part === "." || part === "..")) {
      return { error: "the index contains a path that is not safely worktree-relative" }
    }
    entries.push({ name, oid, mode, stage: (flags >> 12) & 0x3, ctimeSec, ctimeNsec, mtimeSec, mtimeNsec, dev, ino, uid, gid, size })
    const entryLength = end - offset
    offset += entryLength + 8 - (entryLength % 8)
  }
  while (offset < dataEnd) {
    if (budgetExpired(budget, "index extension parsing")) return { error: "the read budget expired while parsing index extensions" }
    if (offset + 8 > dataEnd) return { error: "the index extension header is truncated" }
    const signature = buffer.toString("latin1", offset, offset + 4)
    const extensionSize = buffer.readUInt32BE(offset + 4)
    if (signature === "link") return { error: "split index metadata (`link` extension) is unsupported" }
    if (signature === "sdir") return { error: "sparse index metadata (`sdir` extension) is unsupported" }
    if (signature && signature[0] >= "a" && signature[0] <= "z") {
      return { error: `required index extension ${signature} is unsupported` }
    }
    offset += 8
    if (extensionSize > dataEnd - offset) return { error: `the ${signature} index extension is truncated` }
    offset += extensionSize
  }
  return { entries }
}

function blobHash(body: Buffer): string {
  return createHash("sha1").update(`blob ${body.length}\u0000`).update(body).digest("hex")
}

function gitCoreSettings(store: GitStore): {
  autocrlf: "true" | "input" | "false" | null
  eol: "lf" | "crlf" | "native" | null
  filemode: boolean
} {
  const configFile = path.join(store.location.gitDir, "config")
  const text = metadataText(store, configFile, "git config metadata")
  if (text === null) {
    return {
      autocrlf: isFile(configFile) ? null : "false",
      eol: isFile(configFile) ? null : "native",
      filemode: process.platform !== "win32",
    }
  }
  let inCore = false
  let autocrlf: "true" | "input" | "false" | null = "false"
  let eol: "lf" | "crlf" | "native" | null = "native"
  let filemode = process.platform !== "win32"
  for (const raw of text.split(/\r?\n/)) {
    const section = /^\s*\[([^\]]+)\]/.exec(raw)
    if (section) {
      inCore = section[1].trim().split(/\s+/)[0].toLowerCase() === "core"
      continue
    }
    if (!inCore) continue
    const setting = /^\s*autocrlf\s*=\s*(.*?)\s*(?:[#;].*)?$/i.exec(raw)
    if (setting) {
      const value = setting[1].trim().toLowerCase()
      if (value === "true" || value === "yes" || value === "1") autocrlf = "true"
      else if (value === "input") autocrlf = "input"
      else if (value === "false" || value === "no" || value === "0") autocrlf = "false"
      else autocrlf = null
    }
    const eolSetting = /^\s*eol\s*=\s*(.*?)\s*(?:[#;].*)?$/i.exec(raw)
    if (eolSetting) {
      const value = eolSetting[1].trim().toLowerCase()
      if (value === "lf" || value === "crlf" || value === "native") eol = value
      else eol = null
    }
    const filemodeSetting = /^\s*filemode\s*=\s*(.*?)\s*(?:[#;].*)?$/i.exec(raw)
    if (filemodeSetting) {
      const value = filemodeSetting[1].trim().toLowerCase()
      if (value === "true" || value === "yes" || value === "1") filemode = true
      if (value === "false" || value === "no" || value === "0") filemode = false
    }
  }
  return { autocrlf, eol, filemode }
}

function consumeAttributeWork(store: GitStore, units: number, stage: string): boolean {
  const budget = store.budget
  if (budgetExpired(budget, `attribute ${stage}`)) return false
  if (units > budget.attributeWorkLeft) {
    notePartial(budget, `git attribute ${stage} exceeds the ${budget.maxAttributeWork}-unit work limit`)
    return false
  }
  budget.attributeWorkLeft -= units
  budget.attributeWorkUsed += units
  if ((budget.attributeWorkUsed & 0xff) === 0 && budgetExpired(budget, `attribute ${stage}`)) return false
  return true
}

type GlobToken =
  | { kind: "literal"; value: string }
  | { kind: "one" }
  | { kind: "star"; crossesSlash: boolean }
  | { kind: "globstarDir" }

/** Bounded NFA glob matching: no generated regular expression or backtracking. */
function globMatch(pattern: string, value: string, store: GitStore): boolean | null {
  if (!pattern || pattern.startsWith("!") || pattern.includes("\\") || pattern.includes("[") || pattern.includes("]")) return null
  if (pattern.length > MAX_ATTRIBUTE_PATTERN_LENGTH || value.length > MAX_ATTRIBUTE_PATTERN_LENGTH) {
    notePartial(store.budget, `git attribute pattern or path exceeds the ${MAX_ATTRIBUTE_PATTERN_LENGTH}-character match limit`)
    return null
  }
  const raw = pattern.startsWith("/") ? pattern.slice(1) : pattern
  const tokens: GlobToken[] = []
  for (let index = 0; index < raw.length; index += 1) {
    if (!consumeAttributeWork(store, 1, "pattern parsing")) return null
    const character = raw[index]
    if (character === "*") {
      let runEnd = index + 1
      while (raw[runEnd] === "*") {
        if (!consumeAttributeWork(store, 1, "pattern parsing")) return null
        runEnd += 1
      }
      const runLength = runEnd - index
      const wholeComponent = (index === 0 || raw[index - 1] === "/")
        && (runEnd === raw.length || raw[runEnd] === "/")
      if (runLength >= 2 && wholeComponent && raw[runEnd] === "/") {
        // Git's wildmatch treats any whole component of two or more stars as
        // the directory wildcard; it can match zero or more full segments.
        tokens.push({ kind: "globstarDir" })
        if (!consumeAttributeWork(store, 1, "pattern parsing")) return null
        index = runEnd
      } else if (runLength >= 2 && wholeComponent) {
        // A whole trailing run of at least two stars may also cross slashes.
        tokens.push({ kind: "star", crossesSlash: true })
        index = runEnd - 1
      } else {
        // In every other position, each star behaves like an ordinary `*`.
        for (let star = 0; star < runLength; star += 1) {
          tokens.push({ kind: "star", crossesSlash: false })
        }
        index = runEnd - 1
      }
    } else if (character === "?") {
      tokens.push({ kind: "one" })
    } else {
      tokens.push({ kind: "literal", value: character })
    }
  }

  const closeWildcards = (states: Uint8Array): boolean => {
    for (let index = 0; index < tokens.length; index += 1) {
      if (!consumeAttributeWork(store, 1, "glob matching")) return false
      if (states[index] && (tokens[index].kind === "star" || tokens[index].kind === "globstarDir")) {
        states[index + 1] = 1
      }
    }
    return true
  }

  let states = new Uint8Array(tokens.length + 1)
  let directorySegments = new Uint8Array(tokens.length)
  states[0] = 1
  if (!closeWildcards(states)) return null
  for (const character of value) {
    const next = new Uint8Array(tokens.length + 1)
    const nextDirectorySegments = new Uint8Array(tokens.length)
    for (let index = 0; index < tokens.length; index += 1) {
      if (!consumeAttributeWork(store, 1, "glob matching")) return null
      const token = tokens[index]
      if (directorySegments[index]) {
        if (character === "/") next[index] = 1
        else nextDirectorySegments[index] = 1
      }
      if (!states[index]) continue
      if (token.kind === "star") {
        if (token.crossesSlash || character !== "/") next[index] = 1
      } else if (token.kind === "globstarDir") {
        if (character !== "/") nextDirectorySegments[index] = 1
      } else if (token.kind === "one") {
        if (character !== "/") next[index + 1] = 1
      } else if (token.value === character) {
        next[index + 1] = 1
      }
    }
    if (!closeWildcards(next)) return null
    states = next
    directorySegments = nextDirectorySegments
  }
  return closeWildcards(states) && states[tokens.length] === 1
}

function attributeTokens(line: string): string[] {
  const tokens: string[] = []
  let offset = 0
  while (offset < line.length) {
    while (offset < line.length && (line[offset] === " " || line[offset] === "\t" || line[offset] === "\r")) offset += 1
    if (offset >= line.length) break
    const start = offset
    while (offset < line.length && line[offset] !== " " && line[offset] !== "\t" && line[offset] !== "\r") offset += 1
    tokens.push(line.slice(start, offset))
  }
  return tokens
}

type TextConversion = "force" | "auto" | "input" | "none" | null
type AttributeConversion = "text" | "auto" | "none" | "crlf" | "lf" | null

/** Whether attributes decide conversion, and null when a matched rule is ambiguous. */
function textConversionFromAttributes(store: GitStore, name: string): { applies: boolean; value: AttributeConversion } {
  const pieces = name.split("/")
  let text: AttributeConversion = null
  let eol: "crlf" | "lf" | null = null
  let uncertain = false
  let scope = ""
  for (let depth = 0; depth < pieces.length; depth += 1) {
    const attributesFile = path.join(store.location.worktree, scope, ".gitattributes")
    const attributes = metadataText(store, attributesFile, "git attributes metadata")
    if (attributes === null && isFile(attributesFile)) {
      notePartial(store.budget, `could not read attributes for ${name}`)
      uncertain = true
    }
    if (attributes !== null) {
      const relative = pieces.slice(depth).join("/")
      let lineStart = 0
      while (lineStart <= attributes.length) {
        let lineEnd = lineStart
        let overlong = false
        while (lineEnd < attributes.length && attributes[lineEnd] !== "\n") {
          if (!consumeAttributeWork(store, 1, "parsing")) {
            uncertain = true
            break
          }
          lineEnd += 1
          if (lineEnd - lineStart > MAX_ATTRIBUTE_PATTERN_LENGTH) {
            overlong = true
            break
          }
        }
        if (store.budget.timedOut || (uncertain && store.budget.attributeWorkLeft === 0)) break
        if (overlong) {
          notePartial(store.budget, `git attribute line exceeds the ${MAX_ATTRIBUTE_PATTERN_LENGTH}-character parsing limit`)
          uncertain = true
          while (lineEnd < attributes.length && attributes[lineEnd] !== "\n") {
            if (!consumeAttributeWork(store, 1, "parsing")) break
            lineEnd += 1
          }
          if (store.budget.timedOut || store.budget.attributeWorkLeft === 0) break
          lineStart = lineEnd < attributes.length ? lineEnd + 1 : attributes.length + 1
          continue
        }
        const line = attributes.slice(lineStart, lineEnd).trim()
        lineStart = lineEnd < attributes.length ? lineEnd + 1 : attributes.length + 1
        if (!line || line.startsWith("#")) continue
        const tokens = attributeTokens(line)
        const pattern = tokens.shift() ?? ""
        if (!pattern) continue
        const matchValue = pattern.includes("/") || pattern.startsWith("/")
          ? relative
          : pieces[pieces.length - 1]
        const matches = globMatch(pattern, matchValue, store)
        if (matches === null) {
          notePartial(store.budget, `unsupported .gitattributes pattern for ${name}`)
          uncertain = true
          continue
        }
        if (!matches) continue
        for (const attribute of tokens) {
          if (!consumeAttributeWork(store, 1, "attribute application")) {
            uncertain = true
            break
          }
          if (attribute === "text") {
            text = "text"
          } else if (attribute === "text=auto") {
            text = "auto"
          } else if (attribute === "-text") {
            text = "none"
          } else if (attribute === "eol=crlf") {
            eol = "crlf"
          } else if (attribute === "eol=lf") {
            eol = "lf"
          } else if (attribute === "!text") {
            text = null
          } else if (attribute === "!eol") {
            eol = null
          } else if (attribute.startsWith("text=")) {
            text = null
            uncertain = true
          } else if (attribute.startsWith("eol=")) {
            eol = null
            uncertain = true
          }
        }
        if (store.budget.timedOut || store.budget.attributeWorkLeft === 0) {
          notePartial(store.budget, `git attribute parsing exhausted its ${store.budget.maxAttributeWork}-unit work limit`)
          uncertain = true
          break
        }
      }
    }
    scope = scope ? path.join(scope, pieces[depth]) : pieces[depth]
  }
  if (uncertain) return { applies: true, value: null }
  if (eol !== null) return { applies: true, value: eol }
  return text === null ? { applies: false, value: null } : { applies: true, value: text }
}

function textConversion(store: GitStore, name: string): TextConversion {
  const attributes = textConversionFromAttributes(store, name)
  const settings = gitCoreSettings(store)
  if (attributes.applies) {
    if (attributes.value === "none") return "none"
    if (attributes.value === null) return null
    if (attributes.value === "crlf") return "force"
    return "input"
  }
  // `input` is kept separate from checkout conversion: Git records the
  // worktree size when CRLF bytes are added, and a later mtime-only change
  // still hashes as clean after CRLF-to-LF input normalization.
  if (settings.autocrlf === "true") return "auto"
  if (settings.autocrlf === "input") return "input"
  if (settings.autocrlf === "false") return "none"
  return null
}

function normalizeCrlf(body: Buffer): Buffer {
  const output = Buffer.allocUnsafe(body.length)
  let read = 0
  let written = 0
  while (read < body.length) {
    const byte = body[read]
    if (byte === 0x0d && body[read + 1] === 0x0a) {
      output[written++] = 0x0a
      read += 2
    } else {
      output[written++] = byte
      read += 1
    }
  }
  return output.subarray(0, written)
}

type WorktreeState = "clean" | "changed" | "incomplete"

function checkWorktreeParents(store: GitStore, entry: IndexEntry): WorktreeState | null {
  const components = entry.name.split("/")
  let parent = store.location.worktree
  for (const component of components.slice(0, -1)) {
    if (budgetExpired(store.budget, "worktree parent check")) return "incomplete"
    parent = path.join(parent, component)
    let stat: ReturnType<typeof fs.lstatSync> | undefined
    try {
      stat = fs.lstatSync(parent, { bigint: true, throwIfNoEntry: false }) ?? undefined
    } catch {
      notePartial(store.budget, `could not stat parent directory of worktree path ${entry.name}`)
      return "incomplete"
    }
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return "changed"
  }
  return null
}

function compareWorktree(store: GitStore, entry: IndexEntry, full: string, force: boolean, indexMtimeSec: number): WorktreeState {
  if (budgetExpired(store.budget, "worktree comparison")) return "incomplete"
  const parentState = checkWorktreeParents(store, entry)
  if (parentState) return parentState
  let stat: ReturnType<typeof fs.lstatSync> | undefined
  try {
    stat = fs.lstatSync(full, { bigint: true, throwIfNoEntry: false }) ?? undefined
  } catch {
    notePartial(store.budget, `could not stat worktree path ${entry.name}`)
    return "incomplete"
  }
  if (!stat) return "changed"
  if (stat.size > BigInt(MAX_FILE_HASH_BYTES)) {
    notePartial(store.budget, `worktree path ${entry.name} exceeds the ${MAX_FILE_HASH_BYTES}-byte hash limit`)
    return "incomplete"
  }

  const indexedType = entry.mode & 0o170000
  const typeMatches = indexedType === 0o100000
    ? stat.isFile()
    : indexedType === 0o120000
      ? stat.isSymbolicLink()
      : false
  const filemode = indexedType === 0o100000 ? gitCoreSettings(store).filemode : false
  const modeMatches = typeMatches && (!filemode || indexedType === 0o120000
    || ((stat.mode & 0o111n) !== 0n) === ((entry.mode & 0o111) !== 0))
  const ctimeSec = Number(stat.ctimeNs / 1_000_000_000n)
  const ctimeNsec = Number(stat.ctimeNs % 1_000_000_000n)
  const mtimeSec = Number(stat.mtimeNs / 1_000_000_000n)
  const mtimeNsec = Number(stat.mtimeNs % 1_000_000_000n)
  const unsigned32 = (value: bigint): number => Number(BigInt.asUintN(32, value))
  const statMatchesIndex = modeMatches
    && ctimeSec === entry.ctimeSec
    && ctimeNsec === entry.ctimeNsec
    && mtimeSec === entry.mtimeSec
    && mtimeNsec === entry.mtimeNsec
    && unsigned32(stat.dev) === entry.dev
    && unsigned32(stat.ino) === entry.ino
    && unsigned32(stat.uid) === entry.uid
    && unsigned32(stat.gid) === entry.gid
    && stat.size === BigInt(entry.size)
  const sizeMatchesIndex = stat.size === BigInt(entry.size)
  if (!force && statMatchesIndex && entry.mtimeSec < indexMtimeSec) return "clean"

  if (indexedType === 0o160000) {
    notePartial(store.budget, `submodule worktree state is unsupported for ${entry.name}`)
    return "incomplete"
  }
  if (indexedType === 0o120000 && !stat.isSymbolicLink()) return "changed"
  if (indexedType === 0o100000 && !stat.isFile()) return "changed"
  if (indexedType !== 0o120000 && indexedType !== 0o100000) {
    notePartial(store.budget, `unsupported index mode for ${entry.name}`)
    return "incomplete"
  }
  if (indexedType === 0o100000 && filemode) {
    const executable = (stat.mode & 0o111n) !== 0n
    if (executable !== ((entry.mode & 0o111) !== 0)) return "changed"
  }

  let body: Buffer
  try {
    if (stat.isSymbolicLink()) body = Buffer.from(fs.readlinkSync(full), "utf8")
    else if (stat.isFile()) {
      const contents = readBytes(full, MAX_FILE_HASH_BYTES, store.budget, `worktree path ${entry.name}`)
      if (!contents) {
        notePartial(store.budget, `could not hash worktree path ${entry.name}`)
        return "incomplete"
      }
      body = contents
    } else {
      notePartial(store.budget, `worktree path ${entry.name} is not a regular file`)
      return "incomplete"
    }
  } catch {
    notePartial(store.budget, `could not read worktree path ${entry.name}`)
    return "incomplete"
  }

  const rawHash = blobHash(body)
  if (rawHash === entry.oid) return "clean"
  if (body.includes(0x0d) && body.includes(0x0a)) {
    const conversion = textConversion(store, entry.name)
    if (conversion === null) {
      notePartial(store.budget, `line-ending normalization is unknown for ${entry.name}; the path was not classified as changed`)
      return "incomplete"
    }
    if (conversion === "force"
      || (conversion === "auto" && !body.includes(0))
      || (conversion === "input" && sizeMatchesIndex && !body.includes(0))) {
      const normalized = normalizeCrlf(body)
      return blobHash(normalized) === entry.oid ? "clean" : "changed"
    }
  }
  return "changed"
}

function diffTree(index: Map<string, TreeEntry>, head: Map<string, TreeEntry> | null): string[] {
  const changed = new Set<string>()
  for (const [name, entry] of index) {
    const old = head?.get(name)
    if (!old || old.oid !== entry.oid || old.mode !== entry.mode) changed.add(name)
  }
  if (head) {
    for (const name of head.keys()) {
      if (!index.has(name)) changed.add(name)
    }
  }
  return Array.from(changed).sort()
}

function diffTrees(left: Map<string, TreeEntry>, right: Map<string, TreeEntry>): string[] {
  const changed = new Set<string>()
  for (const [name, entry] of left) {
    const next = right.get(name)
    if (!next || next.oid !== entry.oid || next.mode !== entry.mode) changed.add(name)
  }
  for (const name of right.keys()) {
    if (!left.has(name)) changed.add(name)
  }
  return Array.from(changed).sort()
}

type RangeRequest =
  | { kind: "single"; revision: string }
  | { kind: "two"; left: string | null; right: string | null }
  | { kind: "three"; left: string; right: string }
  | { kind: "invalid"; reason: string }

function splitRange(value: string): RangeRequest {
  const text = String(value ?? "").trim()
  if (!text) return { kind: "invalid", reason: "the range is empty" }
  const triple = text.indexOf("...")
  if (triple >= 0) {
    const left = text.slice(0, triple).trim()
    const right = text.slice(triple + 3).trim()
    if (!left || !right || text.indexOf("...", triple + 3) >= 0 || left.includes("..") || right.includes("..")) {
      return { kind: "invalid", reason: "a three-dot range needs exactly two revisions" }
    }
    return { kind: "three", left, right }
  }
  const double = text.indexOf("..")
  if (double >= 0) {
    const left = text.slice(0, double).trim()
    const right = text.slice(double + 2).trim()
    if (text.indexOf("..", double + 2) >= 0 || (!left && !right)) {
      return { kind: "invalid", reason: "a two-dot range needs one or two revisions" }
    }
    return { kind: "two", left: left || null, right: right || null }
  }
  if (text.includes(" ")) return { kind: "invalid", reason: "a single revision cannot contain spaces" }
  return { kind: "single", revision: text }
}

/** The one commit whose id starts with `prefix`; null when none or more than one object does. */
function resolveAbbreviation(store: GitStore, prefix: string): string | null {
  const matches = new Set<string>()
  try {
    const folder = path.join(store.location.commonDir, "objects", prefix.slice(0, 2))
    for (const name of fs.readdirSync(folder)) {
      if (/^[0-9a-f]{38}$/.test(name) && name.startsWith(prefix.slice(2))) matches.add(prefix.slice(0, 2) + name)
    }
  } catch {
    /* no loose object starts this way */
  }
  for (const pack of packs(store)) {
    for (const oid of pack.offsets.keys()) if (oid.startsWith(prefix)) matches.add(oid)
  }
  // An unread pack could hold a second match.
  if (matches.size !== 1 || store.budget.partial) return null
  const [oid] = matches
  return readCommit(store, oid) ? oid : null
}

/** Resolve `HEAD`, a full or shortened object id, a branch/tag name, or a `~N` / `^N` suffix to a commit id. */
function resolveRevision(store: GitStore, revision: string): string | null {
  if (budgetExpired(store.budget, "revision resolution")) return null
  const value = String(revision ?? "").trim()
  if (!value) return null
  if (/^[0-9a-f]{40}$/i.test(value)) return value.toLowerCase()
  const suffix = /^(.*?)([~^])(\d*)$/.exec(value)
  if (suffix && suffix[1]) {
    const baseOid = resolveRevision(store, suffix[1])
    if (!baseOid) return null
    if (suffix[2] === "^") {
      const parent = suffix[3] ? Number(suffix[3]) : 1
      if (!Number.isSafeInteger(parent) || parent < 0 || parent > MAX_COMMIT_PARENTS) return null
      if (parent === 0) return baseOid
      const index = parent - 1
      return readCommit(store, baseOid)?.parents[index] ?? null
    }
    const steps = suffix[3] ? Number(suffix[3]) : 1
    if (!Number.isSafeInteger(steps) || steps < 0 || steps > MAX_TREE_ENTRIES) return null
    let oid = baseOid
    for (let step = 0; step < steps; step += 1) {
      if (budgetExpired(store.budget, "revision ancestry")) return null
      const commit = readCommit(store, oid)
      if (!commit || commit.parents.length === 0) return null
      oid = commit.parents[0]
    }
    return oid
  }
  for (const candidate of [value, `refs/${value}`, `refs/heads/${value}`, `refs/tags/${value}`, `refs/remotes/${value}`]) {
    const resolved = resolveRef(store, candidate)
    if (resolved.state === "resolved") return resolved.oid
    if (resolved.state === "invalid") return null
  }
  return /^[0-9a-f]{7,39}$/i.test(value) ? resolveAbbreviation(store, value.toLowerCase()) : null
}

interface AncestorGraph {
  distances: Map<string, number>
  parents: Map<string, string[]>
}

function collectAncestors(store: GitStore, start: string): AncestorGraph | null {
  const distances = new Map<string, number>([[start, 0]])
  const parentsByCommit = new Map<string, string[]>()
  const queue = [start]
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    if (budgetExpired(store.budget, "merge-base search")) return null
    if (distances.size > MAX_TREE_ENTRIES) {
      notePartial(store.budget, `merge-base search exceeds the ${MAX_TREE_ENTRIES}-commit limit`)
      return null
    }
    const oid = queue[cursor]
    const distance = distances.get(oid) ?? 0
    const commit = readCommit(store, oid)
    if (!commit) return null
    parentsByCommit.set(oid, commit.parents)
    for (const parent of commit.parents) {
      if (distances.has(parent)) continue
      distances.set(parent, distance + 1)
      queue.push(parent)
    }
  }
  return { distances, parents: parentsByCommit }
}

function mergeBase(store: GitStore, left: string, right: string): string | null {
  const leftAncestors = collectAncestors(store, left)
  const rightAncestors = collectAncestors(store, right)
  if (!leftAncestors || !rightAncestors) return null
  const common = new Set<string>()
  for (const oid of leftAncestors.distances.keys()) {
    if (rightAncestors.distances.has(oid)) common.add(oid)
  }
  if (common.size === 0) return null

  // A common ancestor is a merge base only if it is not an ancestor of another
  // common commit. Walk the left ancestry once from every common node's parents;
  // the shared visited set bounds this to O(commits + parent edges), unlike
  // choosing the common commit with the shortest combined distance.
  const dominated = new Set<string>()
  const visited = new Set<string>()
  const queue: string[] = []
  for (const oid of common) queue.push(...(leftAncestors.parents.get(oid) ?? []))
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    if (budgetExpired(store.budget, "merge-base ancestry")) return null
    if (visited.size >= MAX_TREE_ENTRIES) {
      notePartial(store.budget, `merge-base ancestry exceeds the ${MAX_TREE_ENTRIES}-commit limit`)
      return null
    }
    const oid = queue[cursor]
    if (visited.has(oid)) continue
    visited.add(oid)
    if (common.has(oid)) dominated.add(oid)
    queue.push(...(leftAncestors.parents.get(oid) ?? []))
  }
  for (const oid of common) if (!dominated.has(oid)) return oid
  return null
}

/** Return whether one exact file is present in a commit tree; null means it could not be verified. */
function commitHasPath(store: GitStore, oid: string, file: string, treeCap: number): boolean | null {
  if (budgetExpired(store.budget, "deletion commit tree lookup")) return null
  const commit = readCommit(store, oid)
  if (!commit) return null
  const tree = new Map<string, TreeEntry>()
  if (!readTree(store, commit.tree, "", tree, { left: treeCap }, file)) return null
  return tree.has(file)
}

/**
 * Find the nearest commit on the requested right-side history that changed a
 * file from present in at least one parent to absent in its own tree.
 */
function deletingCommitTime(store: GitStore, start: string, file: string, treeCap: number): number | null {
  const queue: Array<{ oid: string; depth: number }> = [{ oid: start, depth: 0 }]
  const visited = new Set<string>()
  const queued = new Set<string>([start])
  let nearestDepth: number | null = null
  const deletionTimes: number[] = []
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    if (budgetExpired(store.budget, "deletion commit ancestry")) return null
    const { oid, depth } = queue[cursor]
    if (nearestDepth !== null && depth > nearestDepth) break
    if (visited.has(oid)) continue
    visited.add(oid)
    if (visited.size > MAX_RANGE_DELETION_COMMITS) {
      notePartial(store.budget, `deletion commit search exceeds the ${MAX_RANGE_DELETION_COMMITS}-commit limit`)
      return null
    }
    const commit = readCommit(store, oid)
    if (!commit) return null
    const present = commitHasPath(store, oid, file, treeCap)
    if (present === null) return null
    if (present) continue

    const parentStates: Array<{ oid: string; present: boolean }> = []
    for (const parent of commit.parents) {
      const parentHasPath = commitHasPath(store, parent, file, treeCap)
      if (parentHasPath === null) return null
      parentStates.push({ oid: parent, present: parentHasPath })
    }
    if (parentStates.some((parent) => parent.present)) {
      if (commit.committerTimeMs === null) return null
      nearestDepth = depth
      deletionTimes.push(commit.committerTimeMs)
      continue
    }
    for (const parent of parentStates) {
      if (!visited.has(parent.oid) && !queued.has(parent.oid)) {
        queued.add(parent.oid)
        queue.push({ oid: parent.oid, depth: depth + 1 })
      }
    }
  }
  return deletionTimes.length ? deletionTimes.reduce((newest, value) => Math.max(newest, value), Number.NEGATIVE_INFINITY) : null
}

function deriveRange(
  store: GitStore,
  rangeArgument: string | null,
  treeCap: number,
  only: string,
  keep: (files: string[]) => string[],
): {
  paths: string[] | null
  deletions: Array<{ path: string; mtimeMs: number | null }> | null
  endpointMtimeMs: number | null
  error: string | null
  notes: string[]
} {
  if (!rangeArgument) return { paths: null, deletions: null, endpointMtimeMs: null, error: null, notes: [] }
  let rightOid: string | null = null
  let leftOid: string | null = null
  let rightCommit: CommitData | null = null
  let emptyLeft = false
  let error: string | null = null
  const request = splitRange(rangeArgument)
  if (request.kind === "invalid") {
    error = request.reason
  } else if (request.kind === "single") {
    rightOid = resolveRevision(store, request.revision)
    if (!rightOid) {
      error = `revision ${request.revision} could not be resolved`
    } else {
      rightCommit = readCommit(store, rightOid)
      if (!rightCommit) error = `revision ${request.revision} is not a readable commit`
      else {
        leftOid = rightCommit.parents[0] ?? null
        emptyLeft = leftOid === null
      }
    }
  } else if (request.kind === "two") {
    const leftText = request.left ?? "HEAD"
    const rightText = request.right ?? "HEAD"
    leftOid = resolveRevision(store, leftText)
    rightOid = resolveRevision(store, rightText)
    if (!leftOid || !rightOid) error = `range endpoint could not be resolved (${leftText}..${rightText})`
  } else {
    const leftText = request.left
    const rightText = request.right
    leftOid = resolveRevision(store, leftText)
    rightOid = resolveRevision(store, rightText)
    if (!leftOid || !rightOid) {
      error = `three-dot range endpoint could not be resolved (${leftText}...${rightText})`
    } else {
      const baseOid = mergeBase(store, leftOid, rightOid)
      if (!baseOid) error = `no complete merge base could be resolved for ${leftText}...${rightText}`
      leftOid = baseOid
    }
  }

  if (rightOid && !error && !rightCommit) rightCommit = readCommit(store, rightOid)
  const rightTree = rightCommit ? treeOfCommitData(store, rightCommit, { left: treeCap }, only) : null
  const leftTree = leftOid && !error
    ? treeOfCommit(store, leftOid, { left: treeCap }, only)
    : emptyLeft && !error
      ? new Map<string, TreeEntry>()
      : null
  const notes: string[] = []
  if (error) {
    notePartial(store.budget, `range ${rangeArgument} was rejected: ${error}`)
    notes.push(`range ${rangeArgument} was not derived: ${error}`)
    return { paths: [], deletions: [], endpointMtimeMs: null, error, notes }
  }
  if (!rightTree || !leftTree) {
    error = `one or both commit trees could not be read for ${rangeArgument}`
    notePartial(store.budget, error)
    notes.push(`range ${rangeArgument} was not derived: ${error}`)
    return { paths: [], deletions: [], endpointMtimeMs: rightCommit?.committerTimeMs ?? null, error, notes }
  }
  const changed = diffTrees(leftTree, rightTree)
  const deletions: Array<{ path: string; mtimeMs: number | null }> = []
  for (const file of changed) {
    if (!leftTree.has(file) || rightTree.has(file)) continue
    const projectPath = keep([file])[0]
    if (!projectPath) continue
    const mtimeMs = deletingCommitTime(store, rightOid as string, file, treeCap)
    deletions.push({ path: projectPath, mtimeMs })
  }
  return {
    paths: keep(changed),
    deletions,
    endpointMtimeMs: rightCommit?.committerTimeMs ?? null,
    error: null,
    notes,
  }
}

function emptyChanges(
  note: string,
  partial = false,
  rangeArgument: string | null = null,
  rangeError: string | null = null,
): GitChanges {
  return {
    available: false,
    worktree: null,
    head: null,
    headError: null,
    staged: [],
    stagedDeletions: [],
    unrecorded: [],
    indexMtimeMs: null,
    dirty: [],
    range: rangeArgument ? [] : null,
    rangeDeletions: rangeArgument ? [] : null,
    rangeEndpointMtimeMs: null,
    rangeError,
    rangeArgument,
    partial,
    note,
  }
}

/** A short, portable label for a directory: relative to the cwd when that is shorter, else its basename. */
function toLabel(directory: string): string {
  const relative = path.relative(process.cwd(), directory)
  if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) return relative.split(path.sep).join("/")
  return path.basename(directory) || directory
}

/**
 * Derive changed paths from git without spawning anything: the index against
 * HEAD (what a commit would record), the worktree against the index (unstaged
 * work), and optionally a commit range. `root` may be a subdirectory of the
 * worktree; every returned path is relative to `root`, and paths outside it are
 * dropped.
 */
export function gitChanges(root: string, options: GitOptions = {}): GitChanges {
  const rangeArgument = typeof options.range === "string" && options.range.trim() ? options.range.trim() : null
  if (options.enabled === false) {
    return emptyChanges(
      "git paths not derived: discovery is disabled for this call",
      false,
      rangeArgument,
      rangeArgument ? "git discovery is disabled" : null,
    )
  }
  // The deadline starts before repository discovery, not after the index load.
  const budget = createBudget(options)
  const base = path.resolve(root)
  const location = gitLocation(base, budget)
  if (!location) {
    const error = rangeArgument ? "no git repository was found for the requested range" : null
    if (budget.partial) return emptyChanges(`git paths not derived: ${budget.reasons.join("; ")}`, true, rangeArgument, error)
    return emptyChanges(`git paths not derived: no git repository above ${toLabel(base)}`, false, rangeArgument, error)
  }

  const store = createStore(location, budget)
  try {
    return discover(store, base, options)
  } catch (error: any) {
    // A read failure must degrade to a note, never fail the delivery itself.
    return {
      ...emptyChanges(
        `git paths not derived: ${String(error?.message ?? error ?? "the repository could not be read")}`,
        true,
        rangeArgument,
        rangeArgument ? "the repository could not be read for the requested range" : null,
      ),
      worktree: toLabel(location.worktree),
    }
  } finally {
    closeStore(store)
  }
}

function discover(store: GitStore, base: string, options: GitOptions): GitChanges {
  const { location } = store
  const worktreeLabel = toLabel(location.worktree)
  const toProject = (file: string): string | null => {
    const full = path.resolve(location.worktree, file)
    const relative = path.relative(base, full)
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null
    return relative.split(path.sep).join("/")
  }
  const keep = (files: string[]): string[] => {
    const seen = new Set<string>()
    for (const file of files) {
      const value = toProject(file)
      if (value) seen.add(value)
    }
    return Array.from(seen).sort()
  }
  const entryCap = Number.isFinite(options.entries) && (options.entries as number) > 0
    ? Math.min(Number(options.entries), MAX_WORKTREE_ENTRIES)
    : 20000
  const treeCap = Number.isFinite(options.treeEntries) && (options.treeEntries as number) > 0
    ? Math.min(Number(options.treeEntries), MAX_TREE_ENTRIES)
    : MAX_TREE_ENTRIES
  // When the project root is a subdirectory of the worktree, only index paths
  // under it can become changed paths here. Filtering first keeps a session
  // checkout from paying for the whole repository on every call.
  const prefix = (() => {
    const relative = path.relative(location.worktree, base)
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return ""
    return relative.split(path.sep).join("/") + "/"
  })()
  const withinRoot = (name: string): boolean => prefix === "" || name.startsWith(prefix)

  // A caller-requested committed range is an owned source, while the worktree
  // scan is optional checkout-wide context. Derive the range before the index
  // and worktree reads can consume the shared budget.
  const rangeArgument = typeof options.range === "string" && options.range.trim() ? options.range.trim() : null
  const rangeResult = deriveRange(store, rangeArgument, treeCap, prefix, keep)
  const indexFile = path.join(location.gitDir, "index")
  const index = readIndex(indexFile, store.budget)
  if ("error" in index) {
    const rangeNote = rangeArgument
      ? `; ${rangeResult.paths?.length ?? 0} in ${rangeArgument}${rangeResult.error ? `; range not derived: ${rangeResult.error}` : ""}`
      : ""
    return {
      ...emptyChanges(
        `git paths only partly derived: ${index.error} in ${worktreeLabel}; pass the paths as changed${rangeNote}`,
        true,
        rangeArgument,
        rangeResult.error,
      ),
      range: rangeResult.paths,
      rangeDeletions: rangeResult.deletions,
      rangeEndpointMtimeMs: rangeResult.endpointMtimeMs,
      worktree: worktreeLabel,
    }
  }
  let indexMtimeSec = 0
  let indexMtimeMs: number | null = null
  try {
    indexMtimeMs = fs.statSync(indexFile).mtimeMs
    indexMtimeSec = Math.floor(indexMtimeMs / 1000)
  } catch {
    indexMtimeSec = 0
  }

  const headResolution = resolveHead(store)
  const head = headResolution.oid
  const headError = headResolution.error
  const unborn = headResolution.unborn
  const notes: string[] = [...rangeResult.notes]
  let staged: string[] = []
  let stagedDeletions: string[] = []
  let unrecorded: string[] = []
  let dirty: string[] = []

  // 1. Staged: index content against HEAD's tree, i.e. what a commit would record.
  const indexMap = new Map(
    index.entries
      .filter((entry) => entry.stage === 0 && withinRoot(entry.name))
      .map((entry) => [entry.name, { oid: entry.oid, mode: entry.mode }] as [string, TreeEntry]),
  )
  const indexedNames = new Set(index.entries.filter((entry) => withinRoot(entry.name)).map((entry) => entry.name))
  let headTree: Map<string, TreeEntry> | null = null
  if (head) {
    headTree = treeOfCommit(store, head, { left: treeCap }, prefix)
    if (!headTree) {
      // Never guess: an unreadable HEAD would make every tracked file look staged.
      notes.push(`staged paths not derived: the tree of HEAD ${head.slice(0, 12)} could not be read`)
      notePartial(store.budget, "HEAD tree is unreadable")
    }
  } else if (unborn) {
    headTree = new Map()
    notes.push("HEAD is unborn; staged paths are compared with an empty tree")
  } else {
    const reason = headError ?? "HEAD could not be resolved"
    notes.push(`staged paths not derived: ${reason}`)
    notePartial(store.budget, reason)
  }
  if (headTree) {
    staged = keep(diffTree(indexMap, headTree))
    stagedDeletions = keep(Array.from(headTree.keys()).filter((name) => withinRoot(name) && !indexedNames.has(name)))
    // Case-insensitive, so a differently written name of a recorded file never counts as unrecorded.
    const recorded = new Set([...indexedNames, ...headTree.keys()].map((name) => name.toLowerCase()))
    unrecorded = (options.lookup ?? []).filter((file) => !recorded.has((prefix + file).toLowerCase()))
  }

  // 2. Dirty: compare the worktree against the index, honouring known CRLF
  // clean filters. Unreadable/over-limit comparisons are partial, never dirty.
  // This is report-only context, so a slow disk may cost it, but never the range above.
  store.budget.deadlineAt = Math.min(store.budget.deadlineAt, store.budget.scanDeadlineAt)
  const dirtySeen = new Set<string>()
  let compared = 0
  for (const entry of index.entries) {
    if (!withinRoot(entry.name)) continue
    if (compared >= entryCap) {
      notePartial(store.budget, `worktree comparison hit the ${entryCap}-entry cap`)
      break
    }
    if (budgetExpired(store.budget, "worktree comparison")) break
    compared += 1
    if (entry.stage !== 0) {
      dirtySeen.add(entry.name)
      continue
    }
    const full = path.resolve(location.worktree, entry.name)
    const comparison = compareWorktree(store, entry, full, options.forceWorktreeCheck === true, indexMtimeSec)
    if (comparison === "changed") dirtySeen.add(entry.name)
  }
  dirty = keep(Array.from(dirtySeen))

  const parts = [`${staged.length} staged`, `${dirty.length} unstaged`]
  const range = rangeResult.paths
  const rangeError = rangeResult.error
  if (range) parts.push(`${range.length} in ${rangeArgument}`)
  let note = `git paths from ${worktreeLabel}: ${parts.join(", ")}`
  if (store.budget.partial) note += `; partial: ${store.budget.reasons.join("; ")}`
  if (notes.length > 0) note += `; ${notes.join("; ")}`

  return {
    available: true,
    worktree: worktreeLabel,
    head,
    headError,
    staged,
    stagedDeletions,
    unrecorded,
    indexMtimeMs,
    dirty,
    range,
    rangeDeletions: rangeResult.deletions,
    rangeEndpointMtimeMs: rangeResult.endpointMtimeMs,
    rangeError,
    rangeArgument,
    partial: store.budget.partial,
    note,
  }
}
