import { describe, expect, test } from "bun:test"
import { createCard, defaultEnv } from "../src/board"
import { emptyBoard } from "../src/model"
import { encodeRemote, GitHubError, type CommitRequest, type GitHubTransport } from "../src/sync/github"
import {
  boardLibrary, BoardLibraryError, encodeBoardFile, validateBoardFile, type LibraryErrorCode,
} from "../src/sync/library"
import {
  INDEX_PATH, addProject, archiveProject, emptyIndex, encodeIndex, entriesByName, fileFor, indexProblems, parseIndex,
  renameProject, slugFor, takenSlugs,
} from "../src/sync/layout"
import { projectBoard, stableStringify } from "../src/sync/projection"

const repo = { id: "1474817066", nameWithOwner: "jtmb/kanban-board-sync" }
const branch = "main"
const now = "2026-11-29T10:00:00.000Z"
const later = "2026-11-29T11:00:00.000Z"

const boardWith = (titles: readonly string[]) => {
  let board = emptyBoard()
  const env = defaultEnv("Tester")
  for (const title of titles) board = createCard(board, { title }, env).board
  return projectBoard(board).board
}

type FileKey = string
const key = (at: string, path: string): FileKey => `${at}\u0000${path}`

/** An in-memory repository with the exact transport contract the library needs. */
function fakeRepository() {
  let generation = 1
  const oid = () => generation.toString(16).padStart(40, "0")
  const files = new Map<FileKey, string>()
  const commits: { branch: string; files: string[]; head: string }[] = []
  let beforeCommit: (() => Promise<void> | void) | undefined
  const transport: Pick<GitHubTransport, "head" | "read" | "commit"> & { list: NonNullable<GitHubTransport["list"]> } = {
    async head() { return oid() },
    async read(_ref, at, path, atCommit) {
      const text = files.get(key(at, path))
      if (text === undefined) throw new GitHubError("missing")
      if (atCommit !== undefined && atCommit !== oid()) throw new GitHubError("unsafe")
      return { text, commit: oid(), blob: "fixture" }
    },
    async list(_ref, at, dir) {
      const prefix = `${dir}/`
      const names = new Set<string>()
      for (const file of files.keys()) {
        const [branchName, path] = file.split("\u0000") as [string, string]
        if (branchName !== at || !path.startsWith(prefix)) continue
        const name = path.slice(prefix.length).split("/")[0]
        if (name) names.add(name)
      }
      return { entries: [...names].map((name) => ({
        path: `${dir}/${name}`,
        type: [...files.keys()].some((file) => file.startsWith(key(at, `${dir}/${name}/`))) ? "dir" as const : "file" as const,
      })), commit: oid() }
    },
    async commit(_ref, request: CommitRequest) {
      if (request.expectedHead !== oid()) throw new GitHubError("conflict")
      if (beforeCommit) { const hook = beforeCommit; beforeCommit = undefined; await hook() }
      if (request.expectedHead !== oid()) throw new GitHubError("conflict")
      const list = request.files ?? [{ path: request.path, text: request.text }]
      for (const file of list) files.set(key(request.branch, file.path), file.text)
      generation++
      commits.push({ branch: request.branch, files: list.map((file) => file.path), head: oid() })
      return { head: oid() }
    },
  }
  return {
    transport,
    commits,
    head: oid,
    read: (at: string, path: string) => files.get(key(at, path)),
    seed(at: string, path: string, text: string) { files.set(key(at, path), text); generation++ },
    remove(at: string, path: string) { files.delete(key(at, path)); generation++ },
    beforeNextCommit(hook: () => Promise<void> | void) { beforeCommit = hook },
    fileCount: () => files.size,
  }
}

const library = (repository: ReturnType<typeof fakeRepository>, options: { now?: () => string } = {}) =>
  boardLibrary({ transport: repository.transport, repo, branch, now: options.now ?? (() => now) })

async function code(action: Promise<unknown>): Promise<LibraryErrorCode> {
  const error = await action.then(() => undefined, (reason: unknown) => reason)
  expect(error).toBeInstanceOf(BoardLibraryError)
  return (error as BoardLibraryError).code
}

describe("multi-project layout", () => {
  test("three projects round trip, including a rename and a slug collision", async () => {
    const repository = fakeRepository()
    const lib = library(repository)
    const first = await lib.create({ project: { id: "project-veyra", name: "Veyra Core" }, board: boardWith(["One"]) })
    const second = await lib.create({ project: { id: "project-agent", name: "Sample Office" }, board: boardWith(["Two", "Three"]) })
    const third = await lib.create({ project: { id: "project-collision", name: "Veyra-Core" }, board: boardWith([]) })
    expect([first.entry.file, second.entry.file, third.entry.file])
      .toEqual(["boards/veyra-core.json", "boards/sample-office.json", "boards/veyra-core-2.json"])
    expect(repository.commits.map((commit) => commit.files))
      .toEqual([["boards/index.json", "boards/veyra-core.json"],
        ["boards/index.json", "boards/sample-office.json"],
        ["boards/index.json", "boards/veyra-core-2.json"]])

    const renamed = await lib.rename("project-agent", "Sample Office Renamed")
    expect(renamed.entry).toEqual({ id: "project-agent", name: "Sample Office Renamed", file: "boards/sample-office.json" })
    expect((await lib.index()).index?.projects.map((entry) => entry.file))
      .toEqual(["boards/veyra-core.json", "boards/sample-office.json", "boards/veyra-core-2.json"])

    const published = await lib.publish("project-veyra", { board: boardWith(["One", "Four"]) }, first.file.version)
    expect(published.file.version).toBe(2)
    expect(published.entry.file).toBe("boards/veyra-core.json")

    const read = await lib.read("project-veyra")
    expect(read.file.board.cards.map((card) => card.title)).toEqual(["One", "Four"])
    expect(read.file).toMatchObject({ projectId: "project-veyra", projectName: "Veyra Core", version: 2 })
    expect(read.entry.file).toBe("boards/veyra-core.json")
    expect((await lib.read("project-agent")).file.projectName).toBe("Sample Office Renamed")
    expect((await lib.read("project-collision")).file.board.cards).toEqual([])
    expect((await lib.verify()).problems).toEqual([])
    expect(repository.read("main", "boards/veyra-core-2.json")).toBeDefined()
  })

  test("a slug collision never overwrites the first project", async () => {
    const repository = fakeRepository()
    const lib = library(repository)
    const first = await lib.create({ project: { id: "project-a", name: "Veyra Core" } })
    const second = await lib.create({ project: { id: "project-b", name: "VEYRA  Core!" } })
    const third = await lib.create({ project: { id: "project-c", name: "Veyra-Core" } })
    expect([first, second, third].map((created) => created.entry.file))
      .toEqual(["boards/veyra-core.json", "boards/veyra-core-2.json", "boards/veyra-core-3.json"])
    const index = (await lib.index()).index!
    expect(entriesByName(index, "Veyra Core").map((entry) => entry.file)).toEqual(["boards/veyra-core.json"])
    expect(indexProblems(index)).toEqual([])
    expect(await lib.read("project-a")).toMatchObject({ entry: { name: "Veyra Core" } })
    expect(await lib.read("project-b")).toMatchObject({ entry: { name: "VEYRA  Core!" } })
  })

  test("reserved names and empty slugs are allocated safely", () => {
    const index = emptyIndex(now)
    const reserved = addProject(index, { id: "project-index", name: "Index" }, now)
    expect("entry" in reserved && reserved.entry.file).toBe("boards/index-2.json")
    const blank = addProject(emptyIndex(now), { id: "project-blank", name: "***" }, now)
    expect("entry" in blank && blank.entry.file).toBe("boards/project.json")
    expect(slugFor("  Veyra / Core  ")).toBe("veyra-core")
    expect(takenSlugs(emptyIndex(now)).has("index")).toBe(true)
    expect(takenSlugs(emptyIndex(now)).has("archive")).toBe(true)
  })

  test("the index is a strict id-and-name map and inconsistent indexes are refused", async () => {
    const index = await library(fakeRepository()).index()
    expect(index.index).toBeNull()
    const built = addProject(emptyIndex(now), { id: "project-a", name: "Alpha" }, now)
    if ("error" in built) throw new Error(built.error)
    const duplicateName = addProject(built.index, { id: "project-b", name: "alpha" }, now)
    expect(duplicateName).toEqual({ error: "duplicate_name" })
    const duplicateId = addProject(built.index, { id: "project-a", name: "Beta" }, now)
    expect(duplicateId).toEqual({ error: "duplicate_id" })
    const shared = { ...built.index, projects: [built.entry, { ...built.entry, id: "project-b", name: "Beta" }] }
    expect(indexProblems(shared)).toContain("duplicate_file")
    expect(() => encodeIndex({ ...shared, updatedAt: "yesterday" })).toThrow()
    expect(parseIndex(JSON.stringify(shared))).toEqual({ error: "duplicate_file" })
    expect(parseIndex(JSON.stringify({ ...built.index, projects: [{ ...built.entry, file: "README.md" }] })))
      .toEqual({ error: "unsafe_file" })
    expect(indexProblems({ ...built.index, updatedAt: "yesterday" })).toEqual(["updated_at"])
  })

  test("a rename cannot take another project's name and a slug migration is explicit", async () => {
    const repository = fakeRepository()
    const lib = library(repository)
    const a = await lib.create({ project: { id: "project-a", name: "Alpha" } })
    await lib.create({ project: { id: "project-b", name: "Beta" } })
    expect(await code(lib.rename("project-b", "Alpha"))).toBe("duplicate_name")
    expect(await code(lib.rename("project-missing", "Gamma"))).toBe("unknown_project")
    // Rename first: the slug stays `alpha`, so an explicit migration is what moves the file.
    await lib.rename("project-a", "Alpha Renamed")
    expect((await lib.read("project-a")).entry.file).toBe(a.entry.file)
    const moved = await lib.migrateSlug("project-a")
    expect(moved.previous).toBe("boards/alpha.json")
    expect(moved.entry.file).toBe(fileFor(slugFor("Alpha Renamed")))
    expect((await lib.read("project-a")).entry.file).toBe("boards/alpha-renamed.json")
    expect(repository.read(branch, "boards/alpha.json")).toBeDefined()
    expect(await code(lib.create({ project: { id: "project-c", name: "Alpha Renamed" } }))).toBe("duplicate_name")
    const fresh = await lib.create({ project: { id: "project-d", name: "Alpha" } })
    expect(fresh.entry.file).toBe("boards/alpha-2.json")
    expect((await lib.verify()).problems).toEqual([])
  })

  test("a stale writer is refused and the newer board is never overwritten", async () => {
    const repository = fakeRepository()
    const first = library(repository)
    const peer = library(repository)
    const created = await first.create({ project: { id: "project-a", name: "Alpha" }, board: boardWith([]) })

    // Version check: both read version 1; the peer writes first, then this writer is stale.
    await peer.publish("project-a", { board: boardWith(["Peer"]) }, created.file.version)
    expect(await code(first.publish("project-a", { board: boardWith(["Mine"]) }, created.file.version)))
      .toBe("version_conflict")
    expect((await peer.read("project-a")).file.board.cards.map((card) => card.title)).toEqual(["Peer"])

    // Head check: a peer commit touches another project, so only the branch compare-and-set
    // can notice that this writer read an older head.
    const peerVersion = (await first.read("project-a")).file.version
    repository.beforeNextCommit(async () => {
      await peer.create({ project: { id: "project-b", name: "Beta" }, board: boardWith(["Beta"]) })
    })
    expect(await code(first.publish("project-a", { board: boardWith(["Mine"]) }, peerVersion))).toBe("version_conflict")
    expect((await peer.read("project-a")).file).toMatchObject({ version: peerVersion })
    expect((await peer.read("project-a")).file.board.cards.map((card) => card.title)).toEqual(["Peer"])
    expect((await first.verify()).problems).toEqual([])
  })

  test("a caller cannot point the layout at a feature branch", () => {
    expect(() => boardLibrary({ transport: fakeRepository().transport, repo, branch: "feature/alpha", defaultBranch: "main" }))
      .toThrow(BoardLibraryError)
    expect(() => boardLibrary({ transport: fakeRepository().transport, repo, branch: "main", defaultBranch: "main" }))
      .not.toThrow()
  })

  test("reading an old per-branch repository is inert, and migration is explicit", async () => {
    // Same branch as the configured one: the old one-file-per-branch repository.
    const repository = fakeRepository()
    const lib = library(repository)
    const legacyBoard = boardWith(["Legacy"])
    const legacyText = encodeRemote("legacy-board-id1", legacyBoard, {}, [], now)
    repository.seed(branch, "board.json", legacyText)
    expect(repository.commits).toHaveLength(0)

    expect(await code(lib.read("project-a"))).toBe("legacy_layout")
    expect(await code(lib.create({ project: { id: "project-a", name: "Alpha" } }))).toBe("legacy_layout")
    expect(repository.commits).toHaveLength(0)

    const migrated = await lib.migrateLegacy({ project: { id: "project-a", name: "Alpha" }, branch })
    expect(migrated.migrated).toBe(true)
    expect(migrated.entry.file).toBe("boards/alpha.json")
    const file = (await lib.read("project-a")).file
    expect(file).toMatchObject({ projectId: "project-a", projectName: "Alpha", version: 1, boardId: "legacy-board-id1" })
    expect(file.board.cards.map((card) => card.title)).toEqual(["Legacy"])
    expect(repository.read(branch, "board.json")).toBe(legacyText)

    const again = await lib.migrateLegacy({ project: { id: "project-a", name: "Alpha" }, branch })
    expect(again.migrated).toBe(false)
    expect((await lib.verify()).problems).toEqual([])
  })

  test("a board on an old feature branch migrates to the default branch, leaving the old branch alone", async () => {
    const repository = fakeRepository()
    const lib = library(repository)
    const legacyText = encodeRemote("legacy-board-id2", boardWith(["Old branch"]), {}, [], now)
    repository.seed("feature/beta", "board.json", legacyText)
    // A different branch's old board is not mistaken for this branch's layout.
    expect(await code(lib.read("project-b"))).toBe("index_missing")

    const migrated = await lib.migrateLegacy({ project: { id: "project-b", name: "Beta" }, branch: "feature/beta" })
    expect(migrated.migrated).toBe(true)
    expect(repository.commits.at(-1)?.branch).toBe(branch)
    expect(repository.read("feature/beta", "board.json")).toBe(legacyText)
    expect((await lib.read("project-b")).file.board.cards.map((card) => card.title)).toEqual(["Old branch"])
    expect(await code(lib.migrateLegacy({ project: { id: "project-c", name: "Gamma" }, branch: "feature/empty" })))
      .toBe("legacy_invalid")
    expect((await lib.verify()).problems).toEqual([])
  })

  test("deletion archives the board and keeps its slug spoken for", async () => {
    const repository = fakeRepository()
    const lib = library(repository)
    const created = await lib.create({ project: { id: "project-a", name: "Alpha" }, board: boardWith(["Kept"]) })
    const archived = await lib.archive("project-a")
    expect(archived.entry.archive).toBe(`boards/archive/alpha-${now.replace(/:/g, "-")}.json`)
    expect(repository.read(branch, archived.entry.archive)).toBeDefined()
    expect(repository.read(branch, created.entry.file)).toBeDefined()
    expect(repository.commits.at(-1)?.files).toEqual([INDEX_PATH, archived.entry.archive])
    expect(await code(lib.read("project-a"))).toBe("archived")
    expect(await code(lib.create({ project: { id: "project-a", name: "Alpha" } }))).toBe("already_archived")
    expect(await code(lib.archive("project-a"))).toBe("already_archived")
    const replacement = await lib.create({ project: { id: "project-b", name: "Alpha" } })
    expect(replacement.entry.file).toBe("boards/alpha-2.json")
    const index = (await lib.index()).index!
    expect(index.projects.map((entry) => entry.id)).toEqual(["project-b"])
    expect(index.archived.map((entry) => entry.id)).toEqual(["project-a"])
    expect((await lib.verify()).problems).toEqual([])
  })

  test("verify reports present files, a missing file and unregistered board files", async () => {
    const repository = fakeRepository()
    const lib = library(repository)
    await lib.create({ project: { id: "project-a", name: "Alpha" }, board: boardWith(["Kept"]) })
    await lib.create({ project: { id: "project-b", name: "Beta" } })
    repository.seed(branch, "boards/stray.json", "{}")
    repository.seed(branch, `boards/archive/stray-${now.replace(/:/g, "-")}.json`, "{}")
    const first = await lib.verify()
    expect(first.projects).toEqual([
      { id: "project-a", name: "Alpha", file: "boards/alpha.json", present: true, updatedAt: now },
      { id: "project-b", name: "Beta", file: "boards/beta.json", present: true, updatedAt: now },
    ])
    expect(first.archived).toEqual([])
    expect(first.unregistered).toEqual(["boards/archive/stray-2026-11-29T10-00-00.000Z.json", "boards/stray.json"])

    // The index still lists Beta but its file is gone: verify reports it, never repairs it.
    repository.remove(branch, "boards/beta.json")
    const second = await lib.verify()
    expect(second.projects.map((entry) => [entry.id, entry.present])).toEqual([["project-a", true], ["project-b", false]])
    expect(second.problems).toEqual(["project-b: board_missing"])
    expect(repository.commits.at(-1)?.files).toEqual(["boards/index.json", "boards/beta.json"])
  })

  test("a board file carries its project, revision and timestamp, and a tampered file is refused", async () => {
    const lib = library(fakeRepository())
    const created = await lib.create({ project: { id: "project-a", name: "Alpha" }, board: boardWith(["One"]) })
    expect(created.file).toMatchObject({ schema: 2, projectId: "project-a", projectName: "Alpha", version: 1, updatedAt: now })
    const parsed = JSON.parse(encodeBoardFile(created.file)) as Record<string, unknown>
    expect(Object.keys(parsed).sort()).toEqual(["accepted", "board", "boardId", "conflicts", "projectId", "projectName",
      "schema", "updatedAt", "version"])
    expect(validateBoardFile(stableStringify({ ...created.file, version: 0 }), { projectId: "project-a" }))
      .toEqual({ error: "version" })
    expect(validateBoardFile(stableStringify({ ...created.file, projectId: "project-b" }), { projectId: "project-a" }))
      .toEqual({ error: "project" })
    expect(validateBoardFile(stableStringify({ ...created.file, projectName: "Renamed" }), { projectId: "project-a" }))
      .toMatchObject({ value: { projectName: "Renamed" } })
    for (const patch of [
      { projectName: "/home/alex/private" },
      { board: { ...created.file.board, notifications: [] } },
      { board: { ...created.file.board, cards: created.file.board.cards.map(card =>
        ({ ...card, "session-id": "private" })) } },
    ]) {
      expect(validateBoardFile(stableStringify({ ...created.file, ...patch }), { projectId: "project-a" }))
        .toEqual({ error: "unsafe" })
    }
  })

  test("library read strips move-name snapshots before screening but still rejects unrelated unsafe data", async () => {
    const repository = fakeRepository()
    const lib = library(repository)
    const created = await lib.create({ project: { id: "project-a", name: "Alpha" }, board: boardWith(["One"]) })
    const card = created.file.board.cards[0]!
    const oldFormat = JSON.parse(repository.read(branch, created.entry.file)!)
    oldFormat.board.activity.push({
      id: "legacy-move", cardId: card.id, actor: "Tester", type: "moved",
      payload: {
        from: card.columnId, to: card.columnId, fromName: `ghp_${"z".repeat(36)}`,
        toName: "/home/fixture/private.txt",
      },
      at: now,
    })
    repository.seed(branch, created.entry.file, JSON.stringify(oldFormat))

    const read = await lib.read("project-a")
    expect(read.file.board.activity.find((entry) => entry.id === "legacy-move")?.payload)
      .toEqual({ from: card.columnId, to: card.columnId })
    expect(read.text).not.toContain("fromName")
    expect(read.text).not.toContain("toName")

    oldFormat.board.activity.at(-1)!.payload.extra = `ghp_${"z".repeat(36)}`
    repository.seed(branch, created.entry.file, JSON.stringify(oldFormat))
    expect(await code(lib.read("project-a"))).toBe("board_invalid")
  })
})

describe("pure layout rules", () => {
  test("rename keeps the file and archive moves it without reusing the slug", () => {
    const start = addProject(emptyIndex(now), { id: "project-a", name: "Alpha" }, now)
    if ("error" in start) throw new Error(start.error)
    const renamed = renameProject(start.index, "project-a", "Alpha Two", later)
    expect("entry" in renamed && renamed.entry.file).toBe("boards/alpha.json")
    const archived = archiveProject((renamed as { index: ReturnType<typeof emptyIndex> }).index, "project-a", later)
    expect("entry" in archived && archived.entry.archive).toContain("boards/archive/alpha-")
    const next = addProject((archived as { index: ReturnType<typeof emptyIndex> }).index,
      { id: "project-b", name: "Alpha Two" }, later)
    expect("entry" in next && next.entry.file).toBe("boards/alpha-two.json")
    expect((next as { index: ReturnType<typeof emptyIndex> }).index.projects).toHaveLength(1)
  })
})
