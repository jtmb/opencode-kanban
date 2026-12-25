/**
 * Layout rules for the multi-project sync repository.
 *
 * One private repository holds every project on its default branch:
 *
 *   boards/index.json          the only directory a reader consults
 *   boards/<slug>.json         one board document per project (schema 2)
 *   boards/archive/<slug>-<stamp>.json
 *
 * This module is pure: slugs, the index document, and the collision, rename and
 * archive rules. No network, no filesystem, no clock.
 */
import { stableStringify } from "./projection"
import { validEpochIndex, type EpochRef } from "./epochs"

export const BOARD_DIR = "boards"
export const INDEX_PATH = "boards/index.json"
/** The old single-file board path. It is read and migrated explicitly, never imported implicitly. */
export const LEGACY_PATH = "board.json"
export const ARCHIVE_DIR = "boards/archive"
export const SLUG_MAX = 48
export const NAME_MAX = 200
export const ID_MAX = 512
export const MAX_PROJECTS = 500
export const MAX_INDEX_BYTES = 1024 * 1024

/** `index` would collide with the index file; `archive` would collide with its directory. */
export const RESERVED_SLUGS: readonly string[] = ["index", "archive"]

export type ProjectRef = { id: string; name: string }
export type IndexEntry = { id: string; name: string; file: string }
export type ArchivedEntry = IndexEntry & { archive: string; archivedAt: string }
export type BoardIndex = {
  schema: 2 | 3
  receiptEpochs?: EpochRef[]
  updatedAt: string
  projects: IndexEntry[]
  archived: ArchivedEntry[]
  /** Files a slug migration left behind. Their slugs stay taken so nothing overwrites them. */
  retired: string[]
}

export type IndexProblem =
  | "schema" | "updated_at" | "projects" | "archived" | "duplicate_id" | "duplicate_name"
  | "duplicate_file" | "unsafe_file" | "unsafe_name" | "unsafe_id" | "reserved_file" | "too_many"

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
const exact = (value: Record<string, unknown>, keys: string) => {
  const expected = keys.split(" ")
  return Object.keys(value).length === expected.length && expected.every((key) => Object.hasOwn(value, key))
}
const validUnicode = (value: string) => !/[\uD800-\uDFFF]/u.test(value)
const control = /[\x00-\x1f\x7f]/
const safeText = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max && value === value.trim() &&
  validUnicode(value) && !control.test(value)
export const safeId = (value: unknown): value is string => safeText(value, ID_MAX)
export const safeName = (value: unknown): value is string => safeText(value, NAME_MAX)
export const isoStamp = (value: unknown): value is string =>
  typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value

/** Stable lowercase-hyphen slug. Empty or emoji-only names become `project`. */
export function slugFor(name: string): string {
  const ascii = name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
  const slug = ascii.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, SLUG_MAX).replace(/-+$/, "")
  return slug || "project"
}

export const fileFor = (slug: string) => `${BOARD_DIR}/${slug}.json`
export const archiveFileFor = (slug: string, stamp: string) => `${ARCHIVE_DIR}/${slug}-${stamp.replace(/:/g, "-")}.json`

const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const slugFromFile = (file: unknown): string | undefined => {
  if (typeof file !== "string") return undefined
  const match = /^boards\/([a-z0-9]+(?:-[a-z0-9]+)*)\.json$/.exec(file)
  return match && match[1] !== "index" ? match[1] : undefined
}
const archiveFromFile = (file: unknown): string | undefined => {
  if (typeof file !== "string") return undefined
  const match = /^boards\/archive\/([a-z0-9]+(?:-[a-z0-9]+)*)-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z\.json$/.exec(file)
  return match?.[1]
}

/** Every slug already spoken for: active, archived, retired, and the reserved names. */
export function takenSlugs(index: Pick<BoardIndex, "projects" | "archived"> & { retired?: readonly string[] }): Set<string> {
  const taken = new Set(RESERVED_SLUGS)
  for (const entry of [...index.projects, ...index.archived]) {
    const slug = slugFromFile(entry.file)
    if (slug) taken.add(slug)
  }
  for (const file of index.retired ?? []) {
    const slug = slugFromFile(file)
    if (slug) taken.add(slug)
  }
  return taken
}

/**
 * The collision rule: the first project keeps the plain slug, later projects get
 * `-2`, `-3`, ... and an existing file is never overwritten. Archived slugs stay
 * taken so an old link cannot resolve to a different project.
 */
export function allocateSlug(name: string, taken: ReadonlySet<string>): string {
  const base = slugFor(name)
  for (let attempt = 1; ; attempt++) {
    const suffix = attempt === 1 ? "" : `-${attempt}`
    const stem = attempt === 1 ? base : base.slice(0, SLUG_MAX - suffix.length).replace(/-+$/, "") || "project"
    const slug = `${stem}${suffix}`
    if (!taken.has(slug)) return slug
  }
}

export const entryById = (index: BoardIndex, id: string) => index.projects.find((entry) => entry.id === id)
export const archivedById = (index: BoardIndex, id: string) =>
  index.archived.find((entry) => entry.id === id)
/** Exact match wins; otherwise a single case-insensitive match. Ambiguity is not a guess. */
export function entriesByName(index: BoardIndex, name: string): IndexEntry[] {
  const exactMatch = index.projects.filter((entry) => entry.name === name)
  if (exactMatch.length) return exactMatch
  const folded = name.toLowerCase()
  return index.projects.filter((entry) => entry.name.toLowerCase() === folded)
}

export function emptyIndex(updatedAt: string): BoardIndex {
  return { schema: 2, updatedAt, projects: [], archived: [], retired: [] }
}

/** Structural consistency: every project maps to exactly one distinct, well-formed file. */
export function indexProblems(index: BoardIndex): IndexProblem[] {
  const problems: IndexProblem[] = []
  if (index.schema !== 2 && index.schema !== 3 || (index.schema === 3) !== Object.hasOwn(index, "receiptEpochs")) problems.push("schema")
  if (!isoStamp(index.updatedAt)) problems.push("updated_at")
  if (!Array.isArray(index.projects) || index.projects.length > MAX_PROJECTS) problems.push("projects")
  if (!Array.isArray(index.archived) || index.archived.length > MAX_PROJECTS) problems.push("archived")
  if (!Array.isArray(index.retired) || index.retired.length > MAX_PROJECTS) problems.push("unsafe_file")
  if (problems.length) return problems
  const ids = new Set<string>(), names = new Set<string>(), files = new Set<string>()
  for (const project of index.projects) {
    if (!object(project) || !exact(project, "id name file") || !safeId(project.id) || !safeName(project.name)) {
      problems.push("unsafe_id"); continue
    }
    const slug = slugFromFile(project.file)
    if (!slug || !slugPattern.test(slug)) problems.push(project.file === INDEX_PATH ? "reserved_file" : "unsafe_file")
    if (ids.has(project.id)) problems.push("duplicate_id")
    if (names.has(project.name.toLowerCase())) problems.push("duplicate_name")
    if (files.has(project.file)) problems.push("duplicate_file")
    ids.add(project.id); names.add(project.name.toLowerCase()); files.add(project.file)
  }
  for (const project of index.archived) {
    if (!object(project) || !exact(project, "id name file archive archivedAt") ||
        !safeId(project.id) || !safeName(project.name) || !isoStamp(project.archivedAt)) {
      problems.push("unsafe_id"); continue
    }
    if (!archiveFromFile(project.archive)) problems.push("unsafe_file")
    if (ids.has(project.id)) problems.push("duplicate_id")
    if (files.has(project.archive) || files.has(project.file)) problems.push("duplicate_file")
    files.add(project.file); files.add(project.archive)
    ids.add(project.id)
  }
  for (const file of index.retired) {
    if (!slugFromFile(file)) problems.push("unsafe_file")
    if (files.has(file)) problems.push("duplicate_file")
    files.add(file)
  }
  if (index.schema === 3 && !validEpochIndex(index.receiptEpochs, ids)) problems.push("schema")
  return [...new Set(problems)]
}

export function parseIndex(bytes: string | Uint8Array): { value: BoardIndex } | { error: IndexProblem | "corrupt" | "oversize" } {
  const size = typeof bytes === "string" ? Buffer.byteLength(bytes) : bytes.byteLength
  if (size > MAX_INDEX_BYTES) return { error: "oversize" }
  let value: unknown
  try { value = JSON.parse(typeof bytes === "string" ? bytes : new TextDecoder("utf-8", { fatal: true }).decode(bytes)) } catch {
    return { error: "corrupt" }
  }
  if (!object(value) || !exact(value, `schema updatedAt projects archived retired${value.schema === 3 ? " receiptEpochs" : ""}`)) return { error: "corrupt" }
  const problems = indexProblems(value as unknown as BoardIndex)
  return problems.length ? { error: problems[0]! } : { value: value as unknown as BoardIndex }
}

/**
 * Canonical text for an index the caller has already built. Refuses to encode an
 * inconsistent index: a bad index is never written.
 */
export function encodeIndex(index: BoardIndex): string {
  const problems = indexProblems(index)
  if (problems.length) throw new Error(`Invalid Kanban board index: ${problems[0]}`)
  const text = stableStringify(index)
  if (Buffer.byteLength(text) > MAX_INDEX_BYTES) throw new Error("Kanban board index is too large.")
  return text
}

/** Register a brand-new project. Existing IDs and names are never reused silently. */
export function addProject(index: BoardIndex, project: ProjectRef, updatedAt: string):
  { index: BoardIndex; entry: IndexEntry } | { error: "duplicate_id" | "duplicate_name" | "too_many" | "unsafe" } {
  if (!safeId(project.id) || !safeName(project.name)) return { error: "unsafe" }
  if (entryById(index, project.id) || archivedById(index, project.id)) return { error: "duplicate_id" }
  if (entriesByName(index, project.name).length) return { error: "duplicate_name" }
  if (index.projects.length >= MAX_PROJECTS) return { error: "too_many" }
  const slug = allocateSlug(project.name, takenSlugs(index))
  const entry: IndexEntry = { id: project.id, name: project.name, file: fileFor(slug) }
  return { index: { ...index, updatedAt, projects: [...index.projects, entry] }, entry }
}

/**
 * Rename keeps the slug and the file. A rename that would make the index
 * ambiguous is refused; it never reassigns another project's file.
 */
export function renameProject(index: BoardIndex, id: string, name: string, updatedAt: string):
  { index: BoardIndex; entry: IndexEntry } | { error: "unknown_project" | "duplicate_name" | "unsafe" } {
  if (!safeName(name)) return { error: "unsafe" }
  const entry = entryById(index, id)
  if (!entry) return { error: "unknown_project" }
  if (entry.name === name) return { index, entry }
  if (entriesByName(index, name).some((other) => other.id !== id)) return { error: "duplicate_name" }
  const renamed = { ...entry, name }
  return {
    index: { ...index, updatedAt, projects: index.projects.map((item) => item.id === id ? renamed : item) },
    entry: renamed,
  }
}

/** Archive keeps the board recoverable and frees the ID for nothing until restored. */
export function archiveProject(index: BoardIndex, id: string, at: string):
  { index: BoardIndex; entry: ArchivedEntry } | { error: "unknown_project" | "already_archived" } {
  if (archivedById(index, id)) return { error: "already_archived" }
  const entry = entryById(index, id)
  if (!entry) return { error: "unknown_project" }
  const slug = slugFromFile(entry.file)
  if (!slug) return { error: "unknown_project" }
  const archived: ArchivedEntry = { ...entry, archive: archiveFileFor(slug, at), archivedAt: at }
  return {
    index: { ...index, updatedAt: at, projects: index.projects.filter((item) => item.id !== id),
      archived: [...index.archived, archived] },
    entry: archived,
  }
}

/** Explicit slug migration only: the file name follows the name the caller chose. */
export function migrateEntrySlug(index: BoardIndex, id: string, updatedAt: string):
  { index: BoardIndex; entry: IndexEntry; previous: string } | { error: "unknown_project" | "unsafe_file" } {
  const entry = entryById(index, id)
  if (!entry) return { error: "unknown_project" }
  const current = slugFromFile(entry.file)
  if (!current) return { error: "unsafe_file" }
  if (slugFor(entry.name) === current) return { index, entry, previous: entry.file }
  // A collision means the migration lands on a suffixed slug, never on another project's file.
  const taken = takenSlugs({ projects: index.projects.filter((item) => item.id !== id), archived: index.archived,
    retired: index.retired })
  const slug = allocateSlug(entry.name, taken)
  const moved: IndexEntry = { ...entry, file: fileFor(slug) }
  const retired = index.retired.includes(entry.file) ? index.retired : [...index.retired, entry.file]
  return { index: { ...index, updatedAt, retired, projects: index.projects.map((item) => item.id === id ? moved : item) },
    entry: moved, previous: entry.file }
}
