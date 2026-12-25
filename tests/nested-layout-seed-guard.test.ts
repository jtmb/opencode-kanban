import { expect, test } from "bun:test"
import { emptyBoard } from "../src/model"
import type { BoundSyncConfig } from "../src/sync/config"
import { encodeRemote, GitHubError, type CommitRequest, type GitHubTransport } from "../src/sync/github"
import { addProject, emptyIndex, encodeIndex, INDEX_PATH, LEGACY_PATH } from "../src/sync/layout"
import { layoutTransport, NestedLayoutError } from "../src/sync/layout-remote"
import { boardLibrary, repoLocalBranchPolicy } from "../src/sync/library"
import { migrateLegacyQueue, type MigrationSnapshot } from "../src/sync/migration"
import { nestedLayoutPaths } from "../src/sync/nested-layout"
import { projectBoard } from "../src/sync/projection"
import {
  KANBAN_DATA_BRANCH, KANBAN_ROOT, movedLayoutTransport, repoLocalTransport,
} from "../src/sync/repo-local-remote"

/**
 * A root Seed beside an existing `.kanban/` layout.
 *
 * The approved-checkout transport publishes under `.kanban/` on `kanban/data`,
 * and a moved registration publishes under `.kanban/` on `main`. An ordinary
 * connection that only looks at the repository root sees no index there and
 * would offer `absent` or Seed a duplicate. The adapter must detect those
 * publication paths at the same head and refuse with a Join instruction, while
 * a transport already mapped into `.kanban/` is classified first and never
 * asked for `.kanban/.kanban/...`.
 *
 * Fixtures are source-only in-memory repositories: one immutable tree per head,
 * compare-and-set commits, and recorded reads, listings, absence proofs and
 * commits. Every refusal asserts no write happened.
 */
const repo = { id: "123", nameWithOwner: "test/nested-layout" }
const boardId = "board-nested-1"
const stamp = "2026-12-14T00:00:00.000Z"
const nestedIndexPath = `${KANBAN_ROOT}/${INDEX_PATH}`
const nestedLegacyPath = `${KANBAN_ROOT}/${LEGACY_PATH}`

function nestedProject(id = boardId, name = "Nested Project") {
  const added = addProject(emptyIndex(stamp), { id, name }, stamp)
  if ("error" in added) throw new Error(added.error)
  return added
}

const boardFile = (id: string, name: string) => JSON.stringify({
  schema: 2, projectId: id, projectName: name, version: 1, updatedAt: stamp,
  boardId: id, board: projectBoard(emptyBoard()).board, accepted: {}, conflicts: [],
})

function rootProject(id = "board-root-1", name = "Root Project") {
  const added = addProject(emptyIndex(stamp), { id, name }, stamp)
  if ("error" in added) throw new Error(added.error)
  return added
}

const wire = () => encodeRemote(boardId, projectBoard(emptyBoard()).board, {}, [])

const migrationConfig: BoundSyncConfig = {
  version: 1, boardId, repo, branch: "main", path: LEGACY_PATH, intervalMs: 60_000,
  paused: true, mode: "join", replica: { id: "fixture-replica", name: "Fixture" },
}

/** A branch repository with recorded reads, absence proofs and commits. */
function repository(initial: Record<string, string> = {}, branch = "main") {
  let generation = 0
  const sha = () => (++generation).toString(16).padStart(40, "0")
  const heads = new Map<string, string>()
  const trees = new Map<string, Map<string, string>>()
  const reads: string[] = []
  const lists: string[] = []
  const proofs: string[] = []
  const commits: { branch: string; files: string[] }[] = []
  const headOf = (name: string) => {
    if (!heads.has(name)) { const id = sha(); heads.set(name, id); trees.set(id, new Map()) }
    return heads.get(name)!
  }
  const current = (name: string) => {
    const head = headOf(name)
    let tree = trees.get(head)
    if (!tree) { tree = new Map(); trees.set(head, tree) }
    return tree
  }
  for (const [path, text] of Object.entries(initial)) current(branch).set(path, text)
  const transport: GitHubTransport = {
    async repo() { return { id: repo.id, private: true, defaultBranch: "main" } },
    async locate() { return { repo, defaultBranch: "main" } },
    async check() { return { connected: true, private: true, account: "fixture", writeAccess: "verified" } },
    async head(_ref, name) { return headOf(name) },
    async read(_ref, name, path, at) {
      reads.push(`${name}:${path}`)
      const tree = at === undefined ? trees.get(headOf(name)) : trees.get(at)
      const text = tree?.get(path)
      if (text === undefined) throw new GitHubError("missing")
      return { text, commit: at ?? headOf(name), blob: "fixture" }
    },
    async list(_ref, name, dir, at) {
      lists.push(`${name}:${dir}`)
      const tree = at === undefined ? trees.get(headOf(name)) : trees.get(at)
      if (!tree) return { entries: [], commit: at ?? headOf(name) }
      const names = new Set<string>()
      for (const path of tree.keys()) {
        if (!path.startsWith(`${dir}/`)) continue
        names.add(path.slice(dir.length + 1).split("/")[0]!)
      }
      return { entries: [...names].map((entry) => ({
        path: `${dir}/${entry}`,
        type: [...tree.keys()].some((path) => path.startsWith(`${dir}/${entry}/`)) ? "dir" as const : "file" as const,
      })), commit: at ?? headOf(name) }
    },
    async proveAbsent(_ref, path, at) {
      proofs.push(path)
      const tree = trees.get(at)
      if (!tree) return
      if (tree.has(path) || [...tree.keys()].some((file) => file.startsWith(`${path}/`))) throw new GitHubError("unsafe")
    },
    async commit(_ref, request: CommitRequest) {
      if (request.expectedHead !== headOf(request.branch)) throw new GitHubError("conflict")
      const prior = trees.get(request.expectedHead)
      if (!prior) throw new GitHubError("conflict")
      if (!request.files) throw new Error("the old single-file publish reached the nested fixture")
      const next = new Map(prior)
      for (const file of request.files) next.set(file.path, file.text)
      const head = sha()
      trees.set(head, next)
      heads.set(request.branch, head)
      commits.push({ branch: request.branch, files: request.files.map((file) => file.path) })
      return { head }
    },
    async assertDescendant() {},
  }
  return {
    transport, reads, lists, proofs, commits,
    head: (name = branch) => headOf(name),
    file: (path: string, name = branch) => trees.get(headOf(name))?.get(path),
    /** Publish one new immutable tree from the current head. */
    advance(changes: Record<string, string | undefined>) {
      const next = new Map(current(branch))
      for (const [path, text] of Object.entries(changes)) {
        if (text === undefined) next.delete(path)
        else next.set(path, text)
      }
      const head = sha()
      trees.set(head, next)
      heads.set(branch, head)
      return head
    },
  }
}

const refusal = (run: () => Promise<unknown>) => run().then(() => undefined, (error: unknown) => error as Error)

test("an ordinary connection refuses to Seed beside an index already under .kanban", async () => {
  const { index, entry } = nestedProject()
  const f = repository({
    [nestedIndexPath]: encodeIndex(index),
    [`${KANBAN_ROOT}/${entry.file}`]: boardFile(entry.id, entry.name),
  })
  const layout = layoutTransport({ transport: f.transport, repo, branch: "main", projectId: boardId,
    name: "Nested", defaultBranch: "main" })
  const head = f.head()

  // Offering `absent` is refused, and the message names the path and the way out.
  const listed = await refusal(() => layout.catalog(head))
  expect(listed).toBeInstanceOf(NestedLayoutError)
  expect(listed.message).toContain(nestedIndexPath)
  expect(listed.message).toContain("Join")
  expect((listed as NestedLayoutError).paths).toEqual([nestedIndexPath])
  // Every probe addressed the namespace once; there is no second prefix.
  expect(f.lists.length).toBeGreaterThan(0)
  expect(f.lists.every((entry) => entry === `main:${KANBAN_ROOT}`)).toBe(true)

  // A Join read is refused too, at the same exact head.
  const read = await refusal(() => layout.read(repo, "main", "board.json", head))
  expect(read).toBeInstanceOf(NestedLayoutError)

  // Seed never reaches the transport's commit: no write.
  const seed = await refusal(() => layout.commit(repo, { branch: "main", expectedHead: head, path: "board.json",
    message: "Seed Kanban board", text: wire() }))
  expect(seed).toBeInstanceOf(NestedLayoutError)
  expect(f.commits).toEqual([])
})

test("an ordinary connection refuses a legacy board already moved under .kanban", async () => {
  const f = repository({ [nestedLegacyPath]: wire() })
  const layout = layoutTransport({ transport: f.transport, repo, branch: "main", projectId: boardId,
    name: "Nested", defaultBranch: "main" })
  const head = f.head()

  const listed = await refusal(() => layout.catalog(head))
  expect(listed).toBeInstanceOf(NestedLayoutError)
  expect(listed.message).toContain(nestedLegacyPath)
  expect(listed.message).toContain("Join")

  const seed = await refusal(() => layout.commit(repo, { branch: "main", expectedHead: head, path: "board.json",
    message: "Seed Kanban board", text: wire() }))
  expect(seed).toBeInstanceOf(NestedLayoutError)
  expect(f.commits).toEqual([])
})

test("a .kanban layout at another head does not refuse this head", async () => {
  const { index } = nestedProject()
  const f = repository({ [nestedIndexPath]: encodeIndex(index) })
  const nestedHead = f.head()
  f.advance({ [nestedIndexPath]: undefined })
  const head = f.head()
  const layout = layoutTransport({ transport: f.transport, repo, branch: "main", projectId: boardId,
    name: "Nested", defaultBranch: "main" })

  // The current head has no nested layout: genuine absent is preserved.
  expect(await layout.catalog(head)).toEqual({ state: "absent", projects: [] })
  // The same repository at the head that holds it still refuses.
  const refused = await refusal(() => layout.catalog(nestedHead))
  expect(refused).toBeInstanceOf(NestedLayoutError)
})

test("a genuinely empty repository still offers absent and Seeds at the root", async () => {
  const f = repository()
  const layout = layoutTransport({ transport: f.transport, repo, branch: "main", projectId: boardId,
    name: "Nested", defaultBranch: "main" })
  const head = f.head()
  expect(await layout.catalog(head)).toEqual({ state: "absent", projects: [] })
  // Genuine absence keeps the ordinary index/legacy reads and adds only the two
  // exact `.kanban/` marker reads at the same head.
  expect(f.reads).toEqual([`main:${INDEX_PATH}`, "main:board.json", `main:${nestedIndexPath}`, `main:${nestedLegacyPath}`])
  expect(f.lists).toEqual([`main:${KANBAN_ROOT}`])

  const result = await layout.commit(repo, { branch: "main", expectedHead: head, path: "board.json",
    message: "Seed Kanban board", text: wire() })
  expect(result.head).toBe(f.head())
  expect(f.commits).toEqual([{ branch: "main", files: [INDEX_PATH, "boards/nested.json"] }])
  expect(f.file("boards/nested.json")).toBeDefined()
})

test("a root legacy board is still reported, never mistaken for a nested layout", async () => {
  const f = repository({ "board.json": wire() })
  const layout = layoutTransport({ transport: f.transport, repo, branch: "main", projectId: boardId,
    defaultBranch: "main" })
  expect(await layout.catalog(f.head())).toEqual({ state: "legacy", projects: [] })
  const read = await refusal(() => layout.read(repo, "main", "board.json", f.head()))
  expect(read).toBeInstanceOf(GitHubError)
  expect((read as GitHubError).code).toBe("legacy_layout")
  expect(f.commits).toEqual([])
})

test("the approved checkout transport is classified first and never probed at .kanban/.kanban", async () => {
  const f = repository({}, KANBAN_DATA_BRANCH)
  const scoped = repoLocalTransport({ transport: f.transport, repo, branch: KANBAN_DATA_BRANCH, defaultBranch: "main" })
  const policy = await repoLocalBranchPolicy({ transport: scoped, repo, branch: KANBAN_DATA_BRANCH, defaultBranch: "main" })
  const layout = layoutTransport({ transport: scoped, repo, branch: KANBAN_DATA_BRANCH, projectId: boardId,
    defaultBranch: "main", branchPolicy: policy })

  expect(await layout.catalog(f.head(KANBAN_DATA_BRANCH))).toEqual({ state: "absent", projects: [] })
  // Exactly the two ordinary probes inside the approved namespace, no second prefix.
  expect(f.reads).toEqual([
    `${KANBAN_DATA_BRANCH}:${nestedIndexPath}`,
    `${KANBAN_DATA_BRANCH}:${nestedLegacyPath}`,
  ])
  expect(f.reads.some((path) => path.includes(`${KANBAN_ROOT}/${KANBAN_ROOT}/`))).toBe(false)
  expect(f.lists).toEqual([])
  expect(f.commits).toEqual([])
  // A wrapper is never treated as ordinary for another branch.
  const mismatched = await refusal(() => nestedLayoutPaths({ transport: scoped, repo, branch: "main" },
    f.head(KANBAN_DATA_BRANCH)))
  expect(mismatched).toBeInstanceOf(GitHubError)
  expect((mismatched as GitHubError).code).toBe("unsafe")
})

test("a moved registration keeps its root-absence snapshot and is never probed at .kanban/.kanban", async () => {
  const { index, entry } = nestedProject()
  const f = repository({
    [nestedIndexPath]: encodeIndex(index),
    [`${KANBAN_ROOT}/${entry.file}`]: boardFile(entry.id, entry.name),
  })
  const head = f.head()
  const moved = movedLayoutTransport(f.transport, { repo, branch: "main", boardId, migrationCommit: head },
    async () => {})
  const layout = layoutTransport({ transport: moved, repo, branch: "main", projectId: boardId, defaultBranch: "main" })

  expect(await layout.catalog(head)).toMatchObject({ state: "listed", projects: [{ id: boardId, present: true }] })
  expect(f.reads.some((path) => path.includes(`${KANBAN_ROOT}/${KANBAN_ROOT}/`))).toBe(false)
  expect(f.lists).toEqual([])
  // The moved guard is not weakened: every root namespace was proved absent.
  expect(f.proofs).toEqual(["boards", "receipts", "board.json"])
  expect(f.commits).toEqual([])
})

test("a truncated empty listing cannot hide a nested layout from the exact reads", async () => {
  const { index } = nestedProject()
  const f = repository({ [nestedIndexPath]: encodeIndex(index) })
  const head = f.head()
  // A transport that claims the namespace is empty at the exact head.
  f.transport.list = async (_ref, _branch, _dir, at) => ({ entries: [], commit: at ?? head })
  const layout = layoutTransport({ transport: f.transport, repo, branch: "main", projectId: boardId,
    name: "Nested", defaultBranch: "main" })

  const refused = await refusal(() => layout.catalog(head))
  expect(refused).toBeInstanceOf(NestedLayoutError)
  expect(refused.message).toContain(nestedIndexPath)
  expect(f.commits).toEqual([])
})

test("a listing that names a marker is never turned into absent by a missing read", async () => {
  // `.kanban/boards` exists (a stray file) but the index does not: the listing
  // has marker evidence, the exact read cannot confirm it. Refuse, never seed.
  const f = repository({ [`${KANBAN_ROOT}/boards/stray.json`]: "{}" })
  const layout = layoutTransport({ transport: f.transport, repo, branch: "main", projectId: boardId,
    name: "Nested", defaultBranch: "main" })

  const refused = await refusal(() => layout.catalog(f.head()))
  expect(refused).toBeInstanceOf(GitHubError)
  expect((refused as GitHubError).code).toBe("unsafe")
  expect(f.commits).toEqual([])
})

test("a malformed listing fails closed instead of seeding", async () => {
  const f = repository()
  const head = f.head()
  f.transport.list = async () => ({ entries: [{ path: "not-under-the-namespace.json", type: "file" }], commit: head })
  const layout = layoutTransport({ transport: f.transport, repo, branch: "main", projectId: boardId,
    name: "Nested", defaultBranch: "main" })

  const refused = await refusal(() => layout.catalog(head))
  expect(refused).toBeInstanceOf(GitHubError)
  expect((refused as GitHubError).code).toBe("unsafe")
  expect(f.commits).toEqual([])
})

test("explicit Register refuses a nested .kanban layout and writes nothing", async () => {
  const { index, entry } = nestedProject()
  const f = repository({
    [nestedIndexPath]: encodeIndex(index),
    [`${KANBAN_ROOT}/${entry.file}`]: boardFile(entry.id, entry.name),
  })
  const library = boardLibrary({ transport: f.transport, repo, branch: "main", defaultBranch: "main" })

  const refused = await refusal(() => library.create({ project: { id: boardId, name: "Nested" } }))
  expect(refused).toBeInstanceOf(NestedLayoutError)
  expect(refused.message).toContain(nestedIndexPath)
  expect(refused.message).toContain("Join")
  expect(f.commits).toEqual([])
})

test("explicit legacy migration refuses a nested .kanban layout and writes nothing", async () => {
  const { index, entry } = nestedProject()
  const f = repository({
    "board.json": wire(),
    [nestedIndexPath]: encodeIndex(index),
    [`${KANBAN_ROOT}/${entry.file}`]: boardFile(entry.id, entry.name),
  })
  const library = boardLibrary({ transport: f.transport, repo, branch: "main", defaultBranch: "main" })

  const refused = await refusal(() => library.migrateLegacy({ project: { id: boardId, name: "Nested" }, branch: "main" }))
  expect(refused).toBeInstanceOf(NestedLayoutError)
  expect(refused.message).toContain(nestedIndexPath)
  expect(refused.message).toContain("Join")
  expect(f.commits).toEqual([])
})

test("Register and migration refuse an existing root index beside a nested layout", async () => {
  const root = rootProject()
  const nested = nestedProject()
  const f = repository({
    [INDEX_PATH]: encodeIndex(root.index),
    [nestedIndexPath]: encodeIndex(nested.index),
    [`${KANBAN_ROOT}/${nested.entry.file}`]: boardFile(nested.entry.id, nested.entry.name),
  })
  const library = boardLibrary({ transport: f.transport, repo, branch: "main", defaultBranch: "main" })

  const registered = await refusal(() => library.create({ project: { id: "board-new-1", name: "New Project" } }))
  expect(registered).toBeInstanceOf(NestedLayoutError)
  expect(registered.message).toContain(nestedIndexPath)
  expect(registered.message).toContain("Join")

  const migrated = await refusal(() =>
    library.migrateLegacy({ project: { id: "board-new-2", name: "New Project" }, branch: "main" }))
  expect(migrated).toBeInstanceOf(NestedLayoutError)
  expect(migrated.message).toContain(nestedIndexPath)
  expect(f.commits).toEqual([])
})

test("positive control: legacy migration still imports a genuine root legacy board", async () => {
  const f = repository({ "board.json": wire() })
  const library = boardLibrary({ transport: f.transport, repo, branch: "main", defaultBranch: "main" })

  const migrated = await library.migrateLegacy({ project: { id: boardId, name: "Nested" }, branch: "main" })
  expect(migrated.migrated).toBe(true)
  expect(migrated.entry.file).toBe("boards/nested.json")
  expect(f.commits).toEqual([{ branch: "main", files: [INDEX_PATH, "boards/nested.json"] }])
})

test("Register and migration refuse a lone .kanban/board.json marker", async () => {
  const f = repository({ [nestedLegacyPath]: wire() })
  const library = boardLibrary({ transport: f.transport, repo, branch: "main", defaultBranch: "main" })

  const registered = await refusal(() => library.create({ project: { id: "board-new-3", name: "New Project" } }))
  expect(registered).toBeInstanceOf(NestedLayoutError)
  expect(registered.message).toContain(nestedLegacyPath)
  expect(registered.message).toContain("Join")

  const migrated = await refusal(() =>
    library.migrateLegacy({ project: { id: "board-new-4", name: "New Project" }, branch: "main" }))
  expect(migrated).toBeInstanceOf(NestedLayoutError)
  expect(migrated.message).toContain(nestedLegacyPath)
  expect(f.commits).toEqual([])
})

test("legacy queue migration refuses a nested .kanban layout before any plan, backup or commit", async () => {
  const { index } = nestedProject()
  const f = repository({ [nestedIndexPath]: encodeIndex(index) })
  const backups: string[] = []
  const transport: Parameters<typeof migrateLegacyQueue>[0] = {
    ...f.transport,
    proveAbsent: f.transport.proveAbsent!,
    async createBackupBranch(_ref, name, at) { backups.push(`${name}:${at}`) },
  }
  const load = async (): Promise<MigrationSnapshot> => ({
    config: migrationConfig, receiptHead: null, pending: [], revision: "nested-layout-revision",
  })

  const refused = await refusal(() => migrateLegacyQueue(transport, load, "Nested Project"))
  expect(refused).toBeInstanceOf(NestedLayoutError)
  expect(refused.message).toContain(nestedIndexPath)
  expect(refused.message).toContain("Join")
  // Refused before a dry-run plan existed: no backup branch and no commit.
  expect(backups).toEqual([])
  expect(f.commits).toEqual([])
  expect(f.proofs).toEqual([])
})
