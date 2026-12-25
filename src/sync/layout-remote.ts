/**
 * The wired multi-project remote.
 *
 * `layout.ts` holds the pure file rules and `library.ts` the repository
 * operations. This module connects them to the code that actually syncs: it
 * presents the project's `boards/<slug>.json` as the same wire document the
 * worker and binding already understand, and it turns every write into the
 * layout's atomic commit.
 *
 * Identity is the project's board ID: the index entry `id` equals the wire
 * document's `boardId`, so a read can never pick another project's file. The
 * board file path comes from the index, never from the old config path, so a
 * slug allocated at registration does not have to be written back into owner
 * settings.
 *
 * Refusals, not merges: a read is always at an exact commit and a write always
 * carries the head it read. A head that moved reaches the transport as a
 * conflict; a stale document version is refused before the commit. A legacy
 * `board.json` is reported as `legacy_layout` and is only migrated explicitly.
 *
 * A missing root index is not proof that the repository is empty. At the same
 * head there may already be a layout under the fixed `.kanban/` namespace (an
 * approved checkout on `kanban/data`, or a moved registration on `main`). An
 * ordinary unscoped transport detects those publication paths before it offers
 * `absent` or allows a root Seed, and refuses with an actionable Join message.
 * The check is the shared `nested-layout.ts` guard, which reads both nested
 * markers exactly at the head (also without a listing) and verifies the wrapper
 * identity first, so it never asks a `.kanban/` transport for
 * `.kanban/.kanban/...` and its scope, moved and checkout guards stay untouched.
 */
import {
  GitHubError, validateRemote, type CommitRequest, type ConditionalPoll, type GitHubTransport, type RemoteValue, type ReplayCommit,
} from "./github"
import { allAccepted, appendEpochs, loadBoardEpochs, preservesReceipts, type EpochBatch } from "./epochs"
import type { Accepted } from "./receipts"
import {
  LEGACY_PATH, BoardLibraryError, boardLibrary, branchPolicyProblem, encodeBoardFile, validateBoardFile, wireDocument,
  type BoardFile, type BranchPolicy, type LibraryDependencies,
} from "./library"
import {
  ARCHIVE_DIR, BOARD_DIR, INDEX_PATH, addProject, archivedById, emptyIndex, encodeIndex, entryById, parseIndex, safeId,
  type BoardIndex, type IndexEntry,
} from "./layout"
import { NestedLayoutError, nestedLayoutPaths } from "./nested-layout"
import { equal, fingerprint, stableStringify } from "./projection"

export { NestedLayoutError }

export type LayoutTarget = {
  transport: Pick<GitHubTransport, "repo" | "head" | "read" | "commit" | "assertDescendant"> &
    Partial<Pick<GitHubTransport, "locate" | "proveAbsent" | "probeHead" | "probeDocument" | "check" | "list">>
  repo: LibraryDependencies["repo"]
  branch: string
  /** The project's stable board ID; also its index entry ID. */
  projectId: string
  /** Display name used only when a write has to register the project. */
  name?: string
  /** The old single-file path, read only to detect a legacy layout. */
  legacyPath?: string
  /** The repository's default branch, when the caller already knows it. */
  defaultBranch?: string
  /** Explicit branch policy; omitted means the default-branch-only rule. */
  branchPolicy?: BranchPolicy
  now?: () => string
}

/** The layout view of one project: the reads and writes the sync code uses, plus pass-throughs. */
export type LayoutRead = Awaited<ReturnType<GitHubTransport["read"]>> & { sealed?: Accepted }
export type DocumentValidator = Readonly<{ mapping: string; etag: string; rawBlob: string }>
type DocumentPoll = ConditionalPoll<LayoutRead> & { validator?: DocumentValidator }

export type LayoutTransport = Pick<GitHubTransport, "repo" | "head" | "commit" | "assertDescendant"> & {
  read: (...args: Parameters<GitHubTransport["read"]>) => Promise<LayoutRead>
  commitReplay: (ref: LibraryDependencies["repo"], request: CommitRequest, batches: readonly EpochBatch[],
    observed?: RemoteValue) => ReturnType<ReplayCommit>
  locate?: GitHubTransport["locate"]
  check?: GitHubTransport["check"]
  proveAbsent: NonNullable<GitHubTransport["proveAbsent"]>
  probeHead?: GitHubTransport["probeHead"]
  probeDocument: (...args: Parameters<NonNullable<GitHubTransport["probeDocument"]>>) => Promise<ConditionalPoll<LayoutRead>>
  /** The worker can reuse a tag only for the mapping that issued it. */
  watchDocument: (at: string, previous?: DocumentValidator) => Promise<DocumentPoll>
  /** Read-only project list used when a caller must choose which registered board to join. */
  catalog: (at: string) => Promise<LayoutCatalog>
}

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

/**
 * A transport that speaks the multi-project layout for one project. Every
 * document method accepts the arguments the old single-file transport took and
 * resolves the project's own file through `boards/index.json`.
 */
export function layoutTransport(target: LayoutTarget): LayoutTransport {
  const { transport, repo, branch, projectId, name } = target
  if (!safeId(projectId)) throw new GitHubError("unsafe")
  // Every board lives on the default branch unless the caller supplies the one
  // explicit internal policy. A caller that knows the default branch cannot
  // quietly point the binding at a feature branch instead.
  const policyProblem = branchPolicyProblem({
    ...(target.branchPolicy && { policy: target.branchPolicy }), transport, repo, branch,
    ...(target.defaultBranch !== undefined && { defaultBranch: target.defaultBranch }),
  })
  if (policyProblem === "not_default_branch") throw new GitHubError("not_default_branch")
  if (policyProblem) throw new GitHubError("unsafe")
  const legacyPath = target.legacyPath ?? LEGACY_PATH
  const now = target.now ?? (() => new Date().toISOString())

  const assertTarget = (ref: LibraryDependencies["repo"], refBranch: string) => {
    if (ref.id !== repo.id || ref.nameWithOwner !== repo.nameWithOwner || refBranch !== branch) throw new GitHubError("unsafe")
  }

  async function readOptional(path: string, at: string): Promise<{ text: string; blob: string } | undefined> {
    let file
    try {
      file = await transport.read(repo, branch, path, at)
    } catch (error) {
      if (error instanceof GitHubError && error.code === "missing") return undefined
      throw error instanceof GitHubError ? error : new GitHubError("unknown")
    }
    // A read at an exact commit must answer for that commit. A disagreeing
    // answer is the documented read race, retried by the caller.
    if (file.commit !== at) throw new GitHubError("unsafe")
    return { text: file.text, blob: file.blob }
  }

  /**
   * At the same head, look for a layout already published under `.kanban/`.
   * Only called when the root index and the root legacy board are both
   * missing, so an existing root layout or a genuine legacy board keeps its
   * established report. The shared guard reads both markers exactly at `at`,
   * never at another branch's head, and verifies the wrapper identity first.
   */
  async function refuseNestedLayout(at: string): Promise<void> {
    const paths = await nestedLayoutPaths({ transport, repo, branch }, at)
    if (paths.length) throw new NestedLayoutError(paths)
  }

  // One entry per observed head: the index and its entry. Retries within one
  // observation reuse it; a new head always re-reads the index.
  type LoadedIndex = {
    at: string; index: BoardIndex | null; entry: IndexEntry | null
    legacy: boolean; unreadable: boolean
  }
  let cached: LoadedIndex | undefined
  async function load(at: string): Promise<LoadedIndex> {
    if (cached?.at === at) return cached
    const indexText = await readOptional(INDEX_PATH, at)
    if (indexText === undefined) {
      // An old-layout repository is reported, never imported and never overwritten.
      const legacy = await readOptional(legacyPath, at) !== undefined
      // A missing root index is not an empty repository: refuse before the
      // caller can offer `absent` or Seed a duplicate root beside `.kanban/`.
      if (!legacy) await refuseNestedLayout(at)
      cached = { at, index: null, entry: null, legacy, unreadable: false }
      return cached
    }
    const parsed = parseIndex(indexText.text)
    // A corrupt index is not an empty one: the caller is told, never shown an
    // empty list that would invite a Seed beside the owner's registered projects.
    cached = "error" in parsed
      ? { at, index: null, entry: null, legacy: false, unreadable: true }
      : { at, index: parsed.value, entry: entryById(parsed.value, projectId) ?? null, legacy: false, unreadable: false }
    return cached
  }
  async function resolve(at: string): Promise<{ index: BoardIndex | null; entry: IndexEntry | null }> {
    const loaded = await load(at)
    if (loaded.unreadable) throw new GitHubError("unsafe")
    if (!loaded.index && loaded.legacy) throw new GitHubError("legacy_layout")
    return { index: loaded.index, entry: loaded.entry }
  }

  // On an unchanged head the worker retains its verified view. At a new head,
  // each selected board's segments are read at most once (including commit and catalog).
  let epochHead: string | undefined
  const epochCache = new Map<string, Promise<Accepted | undefined>>()
  async function epochs(file: BoardFile, index: BoardIndex, at: string) {
    const refs = (index.receiptEpochs ?? []).filter((ref) => ref.boardId === file.projectId)
    if (refs.length !== (file.epochCount ?? 0)) throw new GitHubError("receipt_epoch_invalid")
    if (!refs.length) return undefined
    if (at !== epochHead) {
      epochCache.clear()
      epochHead = at
    }
    const load = epochCache.get(file.projectId) ??
      loadBoardEpochs(file.projectId, file.epochCount, refs, async (path) => (await readOptional(path, at))?.text,
        errors => {
          // Both requests have settled. Never hide a cooldown behind a
          // different failure or shorten the longer of two retry delays.
          const delays = errors.flatMap(error => error instanceof GitHubError && error.code === "rate_limit"
            ? [error.retryAfterMs ?? 60_000] : [])
          return delays.length ? new GitHubError("rate_limit", Math.max(...delays)) : errors[0]
        })
    epochCache.set(file.projectId, load)
    try {
      const sealed = await load
      allAccepted(file.accepted, sealed)
      return sealed
    } catch (error) {
      if (epochCache.get(file.projectId) === load) epochCache.delete(file.projectId)
      // Let the worker persist GitHub's cooldown even mid-receipt download.
      if (error instanceof GitHubError && error.code === "rate_limit") throw error
      throw new GitHubError("receipt_epoch_invalid")
    }
  }

  /**
   * Read-only list of every project the index registers, with the board file's
   * own `updatedAt`. An unreadable index is reported as such, never as an empty
   * list: a caller choosing a project must be able to tell "nothing registered"
   * from "cannot tell what is registered".
   */
  async function catalog(at: string): Promise<LayoutCatalog> {
    const loaded = await load(at)
    if (loaded.unreadable) return { state: "unreadable", projects: [] }
    if (!loaded.index) return { state: loaded.legacy ? "legacy" : "absent", projects: [] }
    const projects: LayoutProjectStatus[] = []
    for (const entry of loaded.index.projects) {
      const file = await readOptional(entry.file, at)
      if (file === undefined) {
        projects.push({ id: entry.id, name: entry.name, file: entry.file, present: false, updatedAt: null })
        continue
      }
      const parsed = validateBoardFile(file.text, { projectId: entry.id })
      const agrees = !("error" in parsed) && parsed.value.projectName === entry.name && parsed.value.boardId === entry.id
      if (agrees) await epochs(parsed.value, loaded.index, at)
      projects.push({ id: entry.id, name: entry.name, file: entry.file, present: agrees,
        updatedAt: agrees ? (parsed as { value: BoardFile }).value.updatedAt : null })
    }
    return { state: projects.length ? "listed" : "empty", projects }
  }

  async function resolveDocument(at: string) {
    const { index, entry } = await resolve(at)
    // No index means nothing is registered yet; no entry means this project is
    // not registered. Both are "absent", never another project's board.
    if (!index || !entry) throw new GitHubError("missing")
    return { index, entry }
  }

  async function decodeDocument(text: string, index: BoardIndex, entry: IndexEntry, at: string) {
    const parsed = validateBoardFile(text, { projectId })
    if ("error" in parsed) throw new GitHubError(parsed.error === "oversize" ? "oversize" : parsed.error === "schema" ? "schema" : "unsafe")
    if (parsed.value.boardId !== projectId || parsed.value.projectName !== entry.name) throw new GitHubError("unsafe")
    const sealed = await epochs(parsed.value, index, at)
    return { text: stableStringify(wireDocument(parsed.value)), sealed }
  }

  async function readDocument(at: string, { index, entry }: Awaited<ReturnType<typeof resolveDocument>>): Promise<LayoutRead> {
    const saved = await readOptional(entry.file, at)
    if (saved === undefined) throw new GitHubError("unsafe")
    const doc = await decodeDocument(saved.text, index, entry, at)
    return { ...doc, commit: at, blob: fingerprint(doc.text) }
  }

  async function probeResolved(at: string, resolved: Awaited<ReturnType<typeof resolveDocument>>,
    etag?: string, cachedBlob?: string): Promise<ConditionalPoll<LayoutRead>> {
    const { index, entry } = resolved
    // The board representation cannot prove anything about separate sealed
    // receipt files. Always read and verify them at the new exact head.
    if (!transport.probeDocument || index.schema === 3) {
      return { notModified: false, value: await readDocument(at, resolved) }
    }
    const request = (tag?: string) => transport.probeDocument!(repo, branch, entry.file, at, tag).catch((error: unknown) => {
      // An index that names an unreadable board is unsafe, just as in read().
      if (error instanceof GitHubError && error.code === "missing") throw new GitHubError("unsafe")
      throw error
    })
    let probe = await request(etag)
    let pollAfterMs = probe.pollAfterMs
    if (probe.notModified) {
      if (!etag || !probe.verifiedBlob) throw new GitHubError("unsafe")
      if (probe.verifiedBlob === cachedBlob) return probe
      // The exact-path blob disagrees with the cached raw bytes. Ignore the
      // validator and read those contents again without a tag.
      const expectedBlob = probe.verifiedBlob
      probe = await request()
      if (probe.notModified || probe.value.blob !== expectedBlob) throw new GitHubError("unsafe")
      pollAfterMs = Math.max(pollAfterMs ?? 0, probe.pollAfterMs ?? 0) || undefined
    }
    if (probe.value.commit !== at) throw new GitHubError("unsafe")
    const doc = await decodeDocument(probe.value.text, index, entry, at)
    return { ...probe, pollAfterMs, value: { ...doc, commit: at, blob: probe.value.blob } }
  }

  async function commit(_ref: LibraryDependencies["repo"], request: CommitRequest, batches: readonly EpochBatch[] = [],
    observed?: RemoteValue) {
    assertTarget(_ref, request.branch)
    const files = request.files ?? [{ path: request.path, text: request.text }]
    // One incoming wire document. Registration adds the index itself; a caller
    // never supplies a raw layout file here.
    if (files.length !== 1) throw new GitHubError("unsafe")
    const text = files[0]!.text
    let json: unknown
    try { json = JSON.parse(text) } catch { throw new GitHubError("unsafe") }
    if (!object(json) || typeof json.boardId !== "string") throw new GitHubError("unsafe")
    const checked = validateRemote(text, { boardId: json.boardId })
    if ("error" in checked) throw new GitHubError(checked.error === "oversize" ? "oversize" : checked.error === "schema" ? "schema" : "unsafe")
    const doc = checked.value
    if (doc.boardId !== projectId) throw new GitHubError("unsafe")
    const at = request.expectedHead
    let next: { path: string; text: string }[]
    let nextSealed: Accepted | undefined
    try {
      const { index, entry } = await resolve(at)
      if (!entry) {
        // A write may register its project only when it carries a display name.
        // The worker never does; an explicit register or a Seed does.
        if (observed || !name || batches.length) throw new GitHubError("missing")
        const base = index ?? emptyIndex(now())
        if (archivedById(base, projectId)) throw new GitHubError("missing")
        const added = addProject(base, { id: projectId, name }, now())
        if ("error" in added) throw new GitHubError("unsafe")
        const file: BoardFile = {
          schema: 2, projectId, projectName: added.entry.name, version: 1, updatedAt: doc.updatedAt,
          boardId: projectId, board: doc.board, accepted: doc.accepted, conflicts: [...doc.conflicts],
        }
        next = [{ path: INDEX_PATH, text: encodeIndex(added.index) }, { path: added.entry.file, text: encodeBoardFile(file) }]
      } else {
        const saved = await readOptional(entry.file, at)
        if (saved === undefined) throw new GitHubError("unsafe")
        const parsed = validateBoardFile(saved.text, { projectId })
        if ("error" in parsed) {
          throw new GitHubError(parsed.error === "oversize" ? "oversize" : parsed.error === "schema" ? "schema" : "unsafe")
        }
        if (parsed.value.boardId !== projectId || parsed.value.projectName !== entry.name) throw new GitHubError("unsafe")
        // The version is the publish revision. A write always increments the
        // revision it read at this head; it never rewrites an older version.
        if (!index) throw new GitHubError("unsafe")
        const sealed = await epochs(parsed.value, index, at)
        // The head and receipt IDs can agree even if a conditional reply
        // supplied stale board bytes. Only the full verified replay base at
        // this exact head can authorize the outgoing mutation.
        if (observed && (observed.commit !== at || !equal(wireDocument(parsed.value), observed.value) ||
            !equal(sealed, observed.sealed))) throw new GitHubError("unsafe")
        const added = appendEpochs(index.receiptEpochs ?? [], projectId, batches)
        const pendingSealed = new Map(Object.entries(sealed ?? {}).map(([id, receipt]) => [id, { ids: [...receipt.ids] }]))
        for (const { replica, ids } of batches) {
          const current = pendingSealed.get(replica) ?? { ids: [] }
          current.ids.push(...ids)
          if (new Set(current.ids).size !== current.ids.length) throw new GitHubError("unsafe")
          pendingSealed.set(replica, current)
        }
        const before = allAccepted(parsed.value.accepted, sealed)
        nextSealed = pendingSealed.size ? Object.fromEntries(pendingSealed) : undefined
        const after = allAccepted(doc.accepted, nextSealed)
        if (!preservesReceipts(before, after)) throw new GitHubError("unsafe")
        const file: BoardFile = {
          ...parsed.value, version: parsed.value.version + 1,
          updatedAt: doc.updatedAt > parsed.value.updatedAt ? doc.updatedAt : parsed.value.updatedAt,
          board: doc.board, accepted: doc.accepted, conflicts: [...doc.conflicts],
          ...(added.epochCount && { epochCount: added.epochCount }),
        }
        next = [{ path: entry.file, text: encodeBoardFile(file) }]
        if (added.files.length) {
          if (!transport.proveAbsent) throw new GitHubError("unsafe")
          for (const item of added.files) await transport.proveAbsent(repo, item.path, at)
          next.push({ path: INDEX_PATH, text: encodeIndex({ ...index, schema: 3, receiptEpochs: added.refs,
            updatedAt: file.updatedAt > index.updatedAt ? file.updatedAt : index.updatedAt }) }, ...added.files)
        }
      }
    } catch (error) {
      if (error instanceof GitHubError || error instanceof NestedLayoutError) throw error
      if (error instanceof BoardLibraryError && error.code === "oversize") throw new GitHubError("oversize")
      // A codec refusal (an inconsistent index, an oversized document) is unsafe,
      // never a reason to retry or to publish something else.
      throw new GitHubError("unsafe")
    }
    const result = await transport.commit(repo, { branch, expectedHead: at, message: request.message, files: next })
    cached = undefined
    if (!result.head || result.head === at) throw new GitHubError("unsafe")
    epochCache.clear()
    epochHead = result.head
    if (nextSealed) epochCache.set(projectId, Promise.resolve(nextSealed))
    return { head: result.head }
  }

  return {
    ...(transport.locate && { locate: (name: string) => transport.locate!(name) }),
    repo: (ref) => transport.repo(ref),
    head: async (ref, refBranch) => { assertTarget(ref, refBranch); return transport.head(repo, branch) },
    async read(ref, refBranch, _path, atCommit) {
      assertTarget(ref, refBranch)
      const at = atCommit ?? await transport.head(repo, branch)
      if (!at) throw new GitHubError("missing")
      return readDocument(at, await resolveDocument(at))
    },
    async proveAbsent(ref, _path, at) {
      const { index } = await resolve(at)
      // An index at this exact commit with no entry for this project proves the
      // document is absent; a missing index is proven by the tree itself.
      if (index) return
      if (transport.proveAbsent) return transport.proveAbsent(repo, INDEX_PATH, at)
      throw new GitHubError("unsafe")
    },
    catalog,
    commit,
    commitReplay: commit,
    ...(transport.check && { check: (ref) => transport.check!(ref) }),
    assertDescendant: (ref, previous, current) => transport.assertDescendant(ref, previous, current),
    ...(transport.probeHead && { probeHead: (ref, refBranch, etag, live) => {
      assertTarget(ref, refBranch)
      return transport.probeHead!(repo, branch, etag, live)
    } }),
    async probeDocument(ref, refBranch, _path, at, etag) {
      assertTarget(ref, refBranch)
      return probeResolved(at, await resolveDocument(at), etag)
    },
    async watchDocument(at, previous) {
      const resolved = await resolveDocument(at)
      const { index, entry } = resolved
      const mapping = JSON.stringify([repo.id, repo.nameWithOwner, branch, INDEX_PATH, index.schema, entry.id, entry.file, entry.name])
      const matching = previous?.mapping === mapping ? previous : undefined
      const probe = await probeResolved(at, resolved, matching?.etag, matching?.rawBlob)
      if (probe.notModified) return { ...probe, validator: matching }
      return { ...probe, validator: probe.etag ? { mapping, etag: probe.etag, rawBlob: probe.value.blob } : undefined }
    },
  }
}

export type LayoutProjectStatus = {
  id: string; name: string; file: string; present: boolean
  /** The board file's own published timestamp; null when the file is missing or unreadable. */
  updatedAt: string | null
}
/**
 * `absent` is no index on the branch, `empty` an index with no projects,
 * `listed` a readable index with projects, `legacy` the old one-file-per-branch
 * layout, and `unreadable` an index that could not be parsed or validated.
 */
export type LayoutCatalogState = "absent" | "empty" | "listed" | "legacy" | "unreadable"
export type LayoutCatalog = { state: LayoutCatalogState; projects: LayoutProjectStatus[] }
export type LayoutArchiveStatus = LayoutProjectStatus & { archive: string }
export type LayoutStatus = {
  branch: string
  head: string | null
  index: { present: boolean; projects: number; archived: number; retired: number }
  /** The requested project, when the caller asked about one. */
  registered: boolean
  file: string | null
  projects: LayoutProjectStatus[]
  archived: LayoutArchiveStatus[]
  /** `.json` files under `boards/` not named by the index; null when listing is unavailable. */
  unregistered: string[] | null
  legacy: boolean
  problems: string[]
}

/** Read-only layout report for verify/status. Never writes, never guesses. */
export async function layoutStatus(target: Omit<LayoutTarget, "name"> & { projectId?: string }): Promise<LayoutStatus> {
  const { transport, repo, branch, projectId } = target
  const policyProblem = branchPolicyProblem({
    ...(target.branchPolicy && { policy: target.branchPolicy }), transport, repo, branch,
    ...(target.defaultBranch !== undefined && { defaultBranch: target.defaultBranch }),
  })
  if (policyProblem === "not_default_branch") throw new GitHubError("not_default_branch")
  if (policyProblem) throw new GitHubError("unsafe")
  const legacyPath = target.legacyPath ?? LEGACY_PATH
  const empty = (head: string | null): LayoutStatus => ({ branch, head, index: { present: false, projects: 0, archived: 0, retired: 0 },
    registered: false, file: null, projects: [], archived: [], unregistered: [], legacy: false, problems: [] })
  const head = await transport.head(repo, branch)
  if (!head) return empty(null)
  let indexText: string | undefined
  try { indexText = (await transport.read(repo, branch, INDEX_PATH, head)).text } catch (error) {
    if (!(error instanceof GitHubError) || error.code !== "missing") throw error
  }
  if (indexText === undefined) {
    let legacy = false
    try { legacy = (await transport.read(repo, branch, legacyPath, head)).text !== undefined } catch (error) {
      if (!(error instanceof GitHubError) || error.code !== "missing") throw error
    }
    const listed = await listJson(transport, repo, branch, head)
    return { ...empty(head), unregistered: listed, legacy, problems: legacy ? ["legacy_layout"] : [] }
  }
  const library = boardLibrary({ transport, repo, branch, legacyPath,
    ...(target.defaultBranch !== undefined && { defaultBranch: target.defaultBranch }),
    ...(target.branchPolicy && { branchPolicy: target.branchPolicy }) })
  const verified = await library.verify()
  const file = projectId ? verified.projects.find((entry) => entry.id === projectId)?.file ?? null : null
  const registered = !!projectId && verified.projects.some((entry) => entry.id === projectId)
  return { branch, head: verified.head, index: {
    present: true, projects: verified.index.projects.length, archived: verified.index.archived.length,
    retired: verified.index.retired.length,
  }, registered, file, projects: verified.projects,
  archived: verified.archived.map(({ id, name, file: board, archive, present, updatedAt }) =>
    ({ id, name, file: board, archive, present, updatedAt })),
  unregistered: verified.unregistered, legacy: false, problems: verified.problems }
}

async function listJson(transport: LayoutTarget["transport"], repo: LibraryDependencies["repo"], branch: string, at: string) {
  if (!transport.list) return null
  try {
    const listing = await transport.list(repo, branch, BOARD_DIR, at)
    if (listing.commit !== at) return null
    const found = new Set<string>()
    for (const entry of listing.entries) {
      if (entry.path === ARCHIVE_DIR) {
        const archive = await transport.list(repo, branch, ARCHIVE_DIR, at)
        if (archive.commit !== at) return null
        for (const copy of archive.entries) if (copy.type === "file" && copy.path.endsWith(".json")) found.add(copy.path)
      } else if (entry.type === "file" && entry.path !== INDEX_PATH && entry.path.endsWith(".json")) found.add(entry.path)
    }
    return [...found].sort()
  } catch {
    return null
  }
}
