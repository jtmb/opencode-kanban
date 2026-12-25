import { describe, expect, test } from "bun:test"
import { GitHubError, type CommitRequest, type GitHubTransport } from "./github"
import { addProject, emptyIndex, encodeIndex, INDEX_PATH } from "./layout"
import { epochPath } from "./epochs"
import {
  KANBAN_DATA_BRANCH, KANBAN_ROOT, isKanbanDirectory, kanbanPathKind, repoLocalDirectory, repoLocalPath,
  movedLayoutScope, movedLayoutTransport, repoLocalScope, repoLocalTransport,
} from "./repo-local-remote"

const REPO = { id: "12345", nameWithOwner: "acme/boards" }
const HEAD = "a".repeat(40)
const OTHER_HEAD = "b".repeat(40)

type HarnessOptions = {
  private?: boolean
  defaultBranch?: string
  head?: string
  files?: Record<string, string>
  listEntries?: { path: string; type: "file" | "dir" }[]
  optional?: boolean
  readCommit?: string
}

function harness(options: HarnessOptions = {}) {
  const calls: string[] = []
  const commits: CommitRequest[] = []
  const state = {
    head: options.head ?? HEAD,
    files: new Map(Object.entries(options.files ?? {})),
  }
  const isPrivate = options.private ?? true
  const defaultBranch = options.defaultBranch ?? "main"
  const record = (...parts: (string | undefined)[]) => {
    calls.push(parts.filter((part): part is string => part !== undefined).join(" "))
  }
  const transport: GitHubTransport = {
    async repo(ref) {
      record("repo", ref.id, ref.nameWithOwner)
      return { id: ref.id, private: isPrivate, defaultBranch }
    },
    async head(ref, branch) {
      record("head", ref.id, branch)
      return state.head
    },
    async read(ref, branch, path, atCommit) {
      record("read", ref.id, branch, path, atCommit)
      const text = state.files.get(path)
      if (text === undefined) throw new GitHubError("missing")
      return { text, commit: options.readCommit ?? atCommit ?? state.head, blob: `blob:${path}` }
    },
    async commit(ref, request) {
      record("commit", ref.id, request.branch, request.expectedHead)
      commits.push(request)
      if (request.expectedHead !== state.head) throw new GitHubError("conflict")
      const files = request.files ?? [{ path: request.path, text: request.text }]
      if (new Set(files.map((file) => file.path)).size !== files.length) throw new GitHubError("unsafe")
      for (const file of files) state.files.set(file.path, file.text)
      state.head = (Number.parseInt(state.head, 16) + 1).toString(16).padStart(40, "0")
      return { head: state.head }
    },
    async check(ref) {
      record("check", ref.id)
      return { connected: true, private: isPrivate, account: "acme", writeAccess: "verified" }
    },
    async assertDescendant(ref, previous, current) {
      record("descendant", ref.id, previous, current)
    },
  }
  if (options.optional ?? true) {
    transport.list = async (ref, branch, path, atCommit) => {
      record("list", ref.id, branch, path, atCommit)
      return { entries: options.listEntries ?? [], commit: atCommit ?? state.head }
    }
    transport.proveAbsent = async (ref, path, commit) => {
      record("proveAbsent", ref.id, path, commit)
    }
    transport.probeHead = async (ref, branch, etag) => {
      record("probeHead", ref.id, branch, etag)
      return { notModified: false, value: { head: state.head } }
    }
    transport.probeDocument = async (ref, branch, path, atCommit, etag) => {
      record("probeDocument", ref.id, branch, path, atCommit, etag)
      const text = state.files.get(path)
      if (text === undefined) throw new GitHubError("missing")
      return { notModified: false, value: { text, commit: atCommit, blob: `blob:${path}` } }
    }
  }
  const wrapped = repoLocalTransport({ transport, repo: REPO, branch: KANBAN_DATA_BRANCH })
  return { transport, wrapped, calls, commits, state }
}

test("moved main proves the registered tree at the expected descendant and confines ordinary writes", async () => {
  const stamp = new Date(0).toISOString()
  const approval = { repo: REPO, branch: "main" as const, boardId: "board-fixture", migrationCommit: HEAD }
  const added = addProject(emptyIndex(stamp), { id: approval.boardId, name: "Fixture" }, stamp)
  if ("error" in added) throw new Error(added.error)
  const index = encodeIndex(added.index)
  const path = added.entry.file
  const receipt = epochPath(approval.boardId, 1)
  const request = { branch: "main", message: "update", expectedHead: OTHER_HEAD,
    files: [{ path, text: "board" }, { path: INDEX_PATH, text: index }, { path: receipt, text: "receipt" }] }
  const roots = ["boards", "receipts", "board.json"]
  for (const fault of ["private", "default", "ancestor", ...roots, "unregistered", "wrong commit", "stale", "missing proof", "none"]) {
    const f = harness({ private: fault !== "private", defaultBranch: fault === "default" ? "other" : "main",
      head: fault === "stale" ? HEAD : OTHER_HEAD, readCommit: fault === "wrong commit" ? HEAD : OTHER_HEAD,
      optional: fault !== "missing proof",
      files: { ".kanban/boards/index.json": fault === "unregistered" ? encodeIndex(emptyIndex(stamp)) : index } })
    if (fault === "ancestor") f.transport.assertDescendant = async () => { throw new GitHubError("unsafe") }
    if (roots.includes(fault)) f.transport.proveAbsent = async (_repo, path) => {
      if (path === fault) throw new GitHubError("unsafe")
    }
    const moved = movedLayoutTransport(f.transport, approval, async () => {})
    // Ordinary main identity for the worker registry, never a checkout scope.
    expect(repoLocalScope(moved)).toBeUndefined()
    expect(movedLayoutScope(moved)).toEqual({ repo: REPO, branch: "main", boardId: approval.boardId,
      migrationCommit: approval.migrationCommit })
    expect(movedLayoutScope(f.transport)).toBeUndefined()
    expect(moved.createBackupBranch).toBeUndefined()
    if (fault !== "none") {
      await expect(moved.commit(REPO, request)).rejects.toThrow()
      expect(f.commits).toHaveLength(0)
      continue
    }
    await expect(moved.commit(REPO, { ...request, files: [{ path: "board.json", text: "" }] })).rejects.toThrow()
    await moved.commit(REPO, request)
    expect(f.calls).toContain(`descendant ${REPO.id} ${HEAD} ${OTHER_HEAD}`)
    for (const root of roots) expect(f.calls).toContain(`proveAbsent ${REPO.id} ${root} ${OTHER_HEAD}`)
    expect(f.commits).toEqual([{ ...request, files: request.files.map(file => ({ ...file, path: `.kanban/${file.path}` })) }])
  }
  const batched = harness({ head: OTHER_HEAD, readCommit: OTHER_HEAD, files: { ".kanban/boards/index.json": index } })
  const proofs: string[][] = []
  batched.transport.proveRootsAbsent = async (ref, names, at) => {
    proofs.push([ref.id, at, ...names])
  }
  const mapped = movedLayoutTransport(batched.transport, approval, async () => {})
  await mapped.commit(REPO, request)
  expect(proofs).toEqual([[REPO.id, OTHER_HEAD, ...roots]])
  expect(batched.calls.some(call => call.startsWith("proveAbsent "))).toBe(false)
})

async function expectGitHubError(run: () => Promise<unknown>, code: GitHubError["code"]) {
  const caught = await run().then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(caught).toBeInstanceOf(GitHubError)
  expect((caught as GitHubError).code).toBe(code)
}

describe("repo-local path boundary", () => {
  test("maps every board, manifest, archive, receipt and legacy path under .kanban", async () => {
    const paths = [
      "boards/index.json",
      "boards/my-project.json",
      "boards/archive/my-project-2024-01-02T03-04-05.678Z.json",
      "receipts/abc123/epoch-1.json",
      "board.json",
    ]
    const files = Object.fromEntries(paths.map((path) => [`${KANBAN_ROOT}/${path}`, `text:${path}`]))
    const { wrapped, calls } = harness({ files })
    for (const path of paths) {
      expect((await wrapped.read(REPO, KANBAN_DATA_BRANCH, path)).text).toBe(`text:${path}`)
    }
    expect(calls).toEqual(paths.map((path) => `read ${REPO.id} ${KANBAN_DATA_BRANCH} ${KANBAN_ROOT}/${path}`))
    expect(paths.map(kanbanPathKind)).toEqual(["manifest", "board", "archive", "receipt", "legacy"])
    expect(repoLocalPath("boards/index.json")).toBe(".kanban/boards/index.json")
    expect(repoLocalDirectory("boards/archive")).toBe(".kanban/boards/archive")
    expect(isKanbanDirectory("receipts/abc123")).toBe(true)
    expect(isKanbanDirectory("src")).toBe(false)
  })

  test("rejects traversal and unrelated logical paths before any access", async () => {
    const unsafe = [
      "", ".", "..", "../boards/index.json", "boards/../index.json", "boards/./index.json",
      "/boards/index.json", "boards//index.json", "boards\\index.json", "boards/index.json/",
      ".kanban/boards/index.json", "src/index.ts", "boards/index.txt", "boards/archive.json",
      "boards/archive/index.json", "boards/Index.json", "boards/my_project.json",
      "receipts/abc/epoch-0.json", "receipts/abc/epoch-1.txt", "receipts/abc/def/epoch-1.json",
      "board.json.bak",
    ]
    for (const path of unsafe) {
      const { wrapped, calls } = harness()
      await expectGitHubError(() => wrapped.read(REPO, KANBAN_DATA_BRANCH, path), "unsafe")
      expect(calls).toEqual([])
    }
  })
})

describe("repo-local transport boundary", () => {
  test("forwards only the approved repository and dedicated branch", async () => {
    const { wrapped, calls } = harness()
    expect(await wrapped.head(REPO, KANBAN_DATA_BRANCH)).toBe(HEAD)
    expect(calls).toEqual([`head ${REPO.id} ${KANBAN_DATA_BRANCH}`])
  })

  test("construction requires a numeric identity and the dedicated data branch", () => {
    const { transport } = harness()
    const base = { transport, repo: REPO, branch: KANBAN_DATA_BRANCH }
    expect(() => repoLocalTransport({ ...base, repo: { ...REPO, id: "not-numeric" } })).toThrow(GitHubError)
    expect(() => repoLocalTransport({ ...base, repo: { ...REPO, nameWithOwner: "acme" } })).toThrow(GitHubError)
    expect(() => repoLocalTransport({ ...base, repo: { ...REPO, nameWithOwner: "../evil" } })).toThrow(GitHubError)
    for (const branch of ["main", "master", "develop", "kanban/other", "refs/heads/kanban/data"]) {
      expect(() => repoLocalTransport({ ...base, branch })).toThrow(GitHubError)
    }
    expect(() => repoLocalTransport({ ...base, defaultBranch: KANBAN_DATA_BRANCH })).toThrow(GitHubError)
    expect(() => repoLocalTransport(base)).not.toThrow()
  })

  test("rejects wrong repositories and code/default branches before forwarding", async () => {
    const { wrapped, calls } = harness()
    for (const branch of ["main", "master", "develop", "kanban/other", "refs/heads/kanban/data", "kanban/data2"]) {
      await expectGitHubError(() => wrapped.head(REPO, branch), "unsafe")
    }
    for (const ref of [
      { ...REPO, id: "999" },
      { ...REPO, nameWithOwner: "other/repo" },
      { id: REPO.id, nameWithOwner: "acme/other" },
    ]) {
      await expectGitHubError(() => wrapped.head(ref, KANBAN_DATA_BRANCH), "unsafe")
    }
    expect(calls).toEqual([])
  })

  test("no method touches the transport for a cross-project address", async () => {
    const { wrapped, calls } = harness()
    const other = { id: "999", nameWithOwner: "other/project" }
    const runs: (() => Promise<unknown>)[] = [
      () => wrapped.repo(other),
      () => wrapped.head(other, KANBAN_DATA_BRANCH),
      () => wrapped.read(other, KANBAN_DATA_BRANCH, "boards/index.json"),
      () => wrapped.commit(other, { branch: KANBAN_DATA_BRANCH, expectedHead: HEAD, message: "x",
        path: "boards/index.json", text: "x" }),
      () => wrapped.check(other),
      () => wrapped.assertDescendant(other, HEAD, OTHER_HEAD),
      () => wrapped.list!(other, KANBAN_DATA_BRANCH, "boards"),
      () => wrapped.probeHead!(other, KANBAN_DATA_BRANCH),
      () => wrapped.probeDocument!(other, KANBAN_DATA_BRANCH, "boards/index.json", HEAD),
      () => wrapped.proveAbsent!(other, "boards/index.json", HEAD),
    ]
    for (const run of runs) await expectGitHubError(run, "unsafe")
    expect(calls).toEqual([])
  })

  test("one multi-file board/index/receipt commit is a single atomic CAS", async () => {
    const { wrapped, calls, commits, state } = harness()
    const request: CommitRequest = {
      branch: KANBAN_DATA_BRANCH,
      expectedHead: state.head,
      message: "sync board",
      files: [
        { path: "boards/index.json", text: "index" },
        { path: "boards/proj.json", text: "board" },
        { path: "receipts/abc/epoch-1.json", text: "epoch" },
      ],
    }
    const result = await wrapped.commit(REPO, request)
    expect(calls).toEqual([
      `repo ${REPO.id} ${REPO.nameWithOwner}`,
      `commit ${REPO.id} ${KANBAN_DATA_BRANCH} ${request.expectedHead}`,
    ])
    expect(commits).toHaveLength(1)
    expect(commits[0]!.branch).toBe(KANBAN_DATA_BRANCH)
    expect(commits[0]!.expectedHead).toBe(request.expectedHead)
    expect(commits[0]!.files!.map((file) => file.path)).toEqual([
      ".kanban/boards/index.json",
      ".kanban/boards/proj.json",
      ".kanban/receipts/abc/epoch-1.json",
    ])
    expect(commits[0]!.files!.map((file) => file.text)).toEqual(["index", "board", "epoch"])
    expect(Object.fromEntries(state.files)).toEqual({
      ".kanban/boards/index.json": "index",
      ".kanban/boards/proj.json": "board",
      ".kanban/receipts/abc/epoch-1.json": "epoch",
    })
    expect(result.head).toBe(state.head)
  })

  test("the single-document commit shape keeps its path and text", async () => {
    const { wrapped, commits, state } = harness()
    await wrapped.commit(REPO, {
      branch: KANBAN_DATA_BRANCH, expectedHead: state.head, message: "one", path: "board.json", text: "doc",
    })
    expect(commits[0]!.path).toBe(".kanban/board.json")
    expect(commits[0]!.text).toBe("doc")
    expect(commits[0]!.files).toBeUndefined()
  })

  test("rejects leave the head and files unchanged", async () => {
    const initial = { ".kanban/boards/index.json": "old" }
    const { wrapped, commits, state } = harness({ files: initial })
    const before = state.head
    const request = (overrides: Partial<CommitRequest> = {}): CommitRequest => ({
      branch: KANBAN_DATA_BRANCH, expectedHead: before, message: "x", path: "boards/index.json", text: "new",
      ...overrides,
    } as CommitRequest)
    await expectGitHubError(() => wrapped.commit(REPO, request({ branch: "main" })), "unsafe")
    await expectGitHubError(() => wrapped.commit(REPO, request({ path: "../secret" })), "unsafe")
    await expectGitHubError(() => wrapped.commit({ ...REPO, id: "1" }, request()), "unsafe")
    await expectGitHubError(() => wrapped.commit(REPO, request({ expectedHead: "not-an-oid" })), "unsafe")
    expect(commits).toEqual([])
    expect(state.head).toBe(before)
    expect(Object.fromEntries(state.files)).toEqual(initial)
  })

  test("writes re-check privacy and the default branch before commit", async () => {
    const cases: { options: HarnessOptions; code: GitHubError["code"] }[] = [
      { options: { private: false }, code: "private" },
      { options: { defaultBranch: KANBAN_DATA_BRANCH }, code: "unsafe" },
    ]
    for (const { options, code } of cases) {
      const { wrapped, commits, state } = harness(options)
      await expectGitHubError(() => wrapped.commit(REPO, {
        branch: KANBAN_DATA_BRANCH, expectedHead: state.head, message: "x", path: "boards/index.json", text: "x",
      }), code)
      expect(commits).toEqual([])
      expect(state.files.size).toBe(0)
    }
  })

  test("a stale expected head is a conflict and changes nothing", async () => {
    const { wrapped, commits, state } = harness()
    await expectGitHubError(() => wrapped.commit(REPO, {
      branch: KANBAN_DATA_BRANCH, expectedHead: "f".repeat(40), message: "x", path: "boards/index.json", text: "x",
    }), "conflict")
    expect(commits).toHaveLength(1)
    expect(state.head).toBe(HEAD)
    expect(state.files.size).toBe(0)
  })

  test("list strips only the .kanban namespace", async () => {
    const entries = [
      { path: ".kanban/boards/index.json", type: "file" as const },
      { path: ".kanban/boards/archive", type: "dir" as const },
      { path: ".kanban/boards/proj.json", type: "file" as const },
    ]
    const { wrapped, calls } = harness({ listEntries: entries })
    const listing = await wrapped.list!(REPO, KANBAN_DATA_BRANCH, "boards", OTHER_HEAD)
    expect(calls).toEqual([`list ${REPO.id} ${KANBAN_DATA_BRANCH} .kanban/boards ${OTHER_HEAD}`])
    expect(listing.entries).toEqual([
      { path: "boards/index.json", type: "file" },
      { path: "boards/archive", type: "dir" },
      { path: "boards/proj.json", type: "file" },
    ])
    const outside = harness({ listEntries: [{ path: "README.md", type: "file" }] })
    await expectGitHubError(() => outside.wrapped.list!(REPO, KANBAN_DATA_BRANCH, "boards"), "unsafe")
    const unrelated = harness({ listEntries: [{ path: ".kanban/src/index.ts", type: "file" }] })
    await expectGitHubError(() => unrelated.wrapped.list!(REPO, KANBAN_DATA_BRANCH, "boards"), "unsafe")
    for (const path of ["src", "boards/../x", ".kanban/boards", "receipts/abc/def"]) {
      const { wrapped: rejected, calls: rejectedCalls } = harness()
      await expectGitHubError(() => rejected.list!(REPO, KANBAN_DATA_BRANCH, path), "unsafe")
      expect(rejectedCalls).toEqual([])
    }
  })

  test("optional methods follow the wrapped transport and never locate or create branches", () => {
    const full = harness()
    expect(full.wrapped.locate).toBeUndefined()
    expect(full.wrapped.createBackupBranch).toBeUndefined()
    expect(full.wrapped.list).toBeDefined()
    expect(full.wrapped.probeHead).toBeDefined()
    expect(full.wrapped.probeDocument).toBeDefined()
    expect(full.wrapped.proveAbsent).toBeDefined()
    const minimal = harness({ optional: false })
    expect(minimal.wrapped.list).toBeUndefined()
    expect(minimal.wrapped.probeHead).toBeUndefined()
    expect(minimal.wrapped.probeDocument).toBeUndefined()
    expect(minimal.wrapped.proveAbsent).toBeUndefined()
  })

  test("probe, prove and descendant calls keep the exact address and namespace", async () => {
    const { wrapped, calls } = harness({
      head: OTHER_HEAD,
      files: { ".kanban/boards/proj.json": "board" },
    })
    await wrapped.probeHead!(REPO, KANBAN_DATA_BRANCH, "etag-1")
    const probe = await wrapped.probeDocument!(REPO, KANBAN_DATA_BRANCH, "boards/proj.json", OTHER_HEAD, "etag-2")
    expect(probe.notModified).toBe(false)
    await wrapped.proveAbsent!(REPO, "receipts/abc/epoch-1.json", OTHER_HEAD)
    await wrapped.assertDescendant(REPO, OTHER_HEAD, "c".repeat(40))
    expect(calls).toEqual([
      `probeHead ${REPO.id} ${KANBAN_DATA_BRANCH} etag-1`,
      `probeDocument ${REPO.id} ${KANBAN_DATA_BRANCH} .kanban/boards/proj.json ${OTHER_HEAD} etag-2`,
      `proveAbsent ${REPO.id} .kanban/receipts/abc/epoch-1.json ${OTHER_HEAD}`,
      `descendant ${REPO.id} ${OTHER_HEAD} ${"c".repeat(40)}`,
    ])
  })

  test("repo and check stay on the approved identity and fail closed", async () => {
    const { wrapped } = harness()
    expect(await wrapped.repo(REPO)).toEqual({ id: REPO.id, private: true, defaultBranch: "main" })
    expect((await wrapped.check(REPO)).private).toBe(true)
    await expectGitHubError(() => harness({ private: false }).wrapped.repo(REPO), "private")
    await expectGitHubError(() => harness({ defaultBranch: KANBAN_DATA_BRANCH }).wrapped.repo(REPO), "unsafe")
    await expectGitHubError(() => harness({ private: false }).wrapped.check(REPO), "private")
  })

  test("read at an exact commit refuses a disagreeing answer", async () => {
    const { wrapped } = harness({
      files: { ".kanban/boards/index.json": "x" },
      readCommit: "c".repeat(40),
    })
    await expectGitHubError(() => wrapped.read(REPO, KANBAN_DATA_BRANCH, "boards/index.json", OTHER_HEAD), "unsafe")
  })
})
