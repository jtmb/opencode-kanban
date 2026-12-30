import { afterEach, describe, expect, test } from "bun:test"
import { execFileSync, spawnSync } from "node:child_process"
import * as fs from "node:fs/promises"
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { emptyBoard, encodeBoard } from "../model"
import {
  boardFileName, gitFailure, inspectCheckout, isInside, openRepoLocal, parseGitTopLevel, prepareExclude, RepoLocalError,
  type GitRunner, type RepoLocalFileSystem,
} from "./repo-local"

const created: string[] = []
afterEach(async () => {
  await Promise.all(created.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function temp(prefix = "kanban-repo-local-") {
  const root = await mkdtemp(path.join(tmpdir(), prefix))
  created.push(root)
  return root
}

async function repo({ ignore = ".kanban/\n" }: { ignore?: string | null } = {}) {
  const root = await temp()
  execFileSync("git", ["init", "-q"], { cwd: root, stdio: "ignore", windowsHide: true, timeout: 15_000 })
  if (ignore !== null) await writeFile(path.join(root, ".gitignore"), ignore)
  return root
}

/** A Windows junction is an unprivileged directory link; other systems use a symlink. */
const directoryLink = (target: string, at: string) =>
  symlink(target, at, process.platform === "win32" ? "junction" : "dir")
const fileLink = (target: string, at: string) => symlink(target, at, "file")

/** File symlinks on Windows need Developer Mode or elevation; skip only those fixtures. */
async function canCreateFileLink() {
  if (process.platform !== "win32") return true
  const root = await mkdtemp(path.join(tmpdir(), "kanban-file-link-"))
  try {
    await writeFile(path.join(root, "target"), "")
    await fileLink(path.join(root, "target"), path.join(root, "link"))
    return true
  } catch {
    return false
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
const fileLinks = await canCreateFileLink()

async function errorCode(run: () => Promise<unknown>) {
  try {
    await run()
  } catch (error) {
    if (error instanceof RepoLocalError) return error.code
    throw error
  }
  return undefined
}

const withExtraColumn = () => {
  const board = emptyBoard()
  board.columns.push({ id: "blocked", name: "Blocked", wipLimit: 2, done: false })
  return board
}

describe("repository board file names", () => {
  test("are stable per key and distinct even when slugs collide", () => {
    const first = boardFileName("project-a")
    expect(boardFileName("project-a")).toBe(first)
    expect(first).toMatch(/^[a-z0-9-]+-[0-9a-f]{64}\.json$/)
    expect(boardFileName("project-b")).not.toBe(first)
    // Same readable slug, different key: the hash keeps them apart.
    expect(boardFileName("Project A").replace(/^project-a-/, "")).not.toBe(first.replace(/^project-a-/, ""))
  })

  test("never carry a path out of the key", () => {
    for (const key of ["../../etc/passwd", "C:\\Users\\me", "..", "/", "a/b\\c", "\u{1F600}"]) {
      const name = boardFileName(key)
      expect(name).not.toContain("/")
      expect(name).not.toContain("\\")
      expect(name.startsWith(".")).toBe(false)
      expect(name.endsWith(".json")).toBe(true)
    }
  })

  test("do not become a Windows device name", () => {
    for (const key of ["con", "PRN", "aux", "nul", "com1", "lpt9"]) {
      expect(boardFileName(key)).not.toMatch(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])\./i)
    }
  })

  test("reject an unusable key", () => {
    for (const key of ["", "   ", "a\u0000b", "a\nb", "x".repeat(4097), "\uD800"]) {
      expect(() => boardFileName(key)).toThrow(RepoLocalError)
    }
  })
})

describe("path containment", () => {
  test("uses POSIX rules on Linux", () => {
    expect(isInside("/repo", "/repo", "linux")).toBe(true)
    expect(isInside("/repo", "/repo/sub", "linux")).toBe(true)
    expect(isInside("/repo", "/repo2", "linux")).toBe(false)
    expect(isInside("/repo", "/repo/../other", "linux")).toBe(false)
    expect(isInside("/repo", "/", "linux")).toBe(false)
  })

  test("uses case-insensitive Windows rules", () => {
    expect(isInside("C:\\Repo", "c:\\repo\\sub", "win32")).toBe(true)
    expect(isInside("C:\\Repo", "C:\\Repo2", "win32")).toBe(false)
    expect(isInside("C:\\Repo", "D:\\Repo", "win32")).toBe(false)
    expect(isInside("\\\\server\\share\\repo", "\\\\server\\share\\repo\\sub", "win32")).toBe(true)
    expect(isInside("\\\\server\\share\\repo", "\\\\server\\share\\other", "win32")).toBe(false)
  })
})

describe("git top level output", () => {
  test("accepts LF and CRLF and normalizes Windows separators", () => {
    expect(parseGitTopLevel("/tmp/repo\n", "linux")).toBe("/tmp/repo")
    expect(parseGitTopLevel("/tmp/repo\r\n", "linux")).toBe("/tmp/repo")
    expect(parseGitTopLevel("C:/Users/me/repo\r\n", "win32")).toBe("C:\\Users\\me\\repo")
  })

  test("refuses an empty or ambiguous answer", () => {
    expect(() => parseGitTopLevel("\n", "linux")).toThrow(RepoLocalError)
    expect(() => parseGitTopLevel("/one\n/two\n", "linux")).toThrow(RepoLocalError)
    expect(() => parseGitTopLevel("/one\n\n", "linux")).toThrow(RepoLocalError)
    expect(() => parseGitTopLevel(".git\n", "linux")).toThrow(RepoLocalError)
  })

  test("classifies a timeout as an I/O failure and a missing Git as unavailable", () => {
    expect(gitFailure({ code: "ENOENT" }).code).toBe("git_unavailable")
    expect(gitFailure({ code: "EACCES" }).code).toBe("git_unavailable")
    expect(gitFailure(Object.assign(new Error("timed out"), { code: null, killed: true, signal: "SIGTERM" })).code).toBe("io")
    expect(gitFailure({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }).code).toBe("io")
  })
})

// Real Git can take longer than Bun's default across several sequential calls.
// Keep the default on the pure tests above, and bound each fixture Git process.
const repositoryTest = Object.assign(
  (name: string, run: () => Promise<void>) => test(name, run, 30_000),
  { skipIf: (skip: boolean) => (name: string, run: () => Promise<void>) => test.skipIf(skip)(name, run, 30_000) },
)

describe("opening a repository board", () => {
  const test = repositoryTest
  test("resolves the real top level from a nested directory with spaces and a semicolon", async () => {
    const root = await repo()
    const nested = path.join(root, "nested dir; one", "deep")
    await mkdir(nested, { recursive: true })
    const real = await realpath(root)
    const snapshot = await openRepoLocal({ cwd: nested, boardKey: "project-a" })
    expect(snapshot.root).toBe(real)
    expect(snapshot.directory).toBe(path.join(real, ".kanban"))
    expect(snapshot.file).toBe(path.join(real, ".kanban", boardFileName("project-a")))
    await expect(inspectCheckout(nested, "project-a")).rejects.toBeInstanceOf(RepoLocalError)
  })

  test("keeps two projects in two files and one project in one file", async () => {
    const root = await repo()
    const a = await openRepoLocal({ cwd: root, boardKey: "project-a" })
    const b = await openRepoLocal({ cwd: root, boardKey: "project-b" })
    const again = await openRepoLocal({ cwd: root, boardKey: "project-a" })
    expect(a.file).not.toBe(b.file)
    expect(again.file).toBe(a.file)
  })

  test("does not create or adopt anything on open", async () => {
    const root = await repo()
    const snapshot = await openRepoLocal({ cwd: root, boardKey: "project-a" })
    expect(await snapshot.read()).toEqual({ state: "absent" })
    expect(await readdir(root)).not.toContain(".kanban")
    expect(await inspectCheckout(root, "project-a")).toEqual({ root: snapshot.root, needsExclude: false })
  })

  test("only explicit preparation appends one local rule, preserving non-UTF8 bytes and missing final newline", async () => {
    const root = await repo({ ignore: "other/\n" })
    const exclude = path.join(root, ".git", "info", "exclude")
    const before = Buffer.from([35, 255, 13, 10, 35, 120])
    await writeFile(exclude, before)
    expect(await inspectCheckout(root, "x")).toEqual({ root: await realpath(root), needsExclude: true })
    expect(await errorCode(() => openRepoLocal({ cwd: root, boardKey: "x" }))).toBe("not_ignored")
    await expect(prepareExclude(root, "x", AbortSignal.abort())).rejects.toThrow()
    expect(await readFile(exclude)).toEqual(before)
    const signal = new AbortController().signal
    await prepareExclude(root, "x", signal)
    await prepareExclude(root, "x", signal)
    expect(await readFile(exclude)).toEqual(Buffer.concat([before, Buffer.from("\n/.kanban/\n")]))
    expect(await readFile(path.join(root, ".gitignore"), "utf8")).toBe("other/\n")
    expect(await readdir(path.dirname(exclude))).not.toContain("exclude.lock")
    expect(await readdir(root)).not.toContain(".kanban")
    expect(await (await openRepoLocal({ cwd: root, boardKey: "x" })).read()).toEqual({ state: "absent" })
  })

  test("primary checkouts with shared worktree metadata can use existing rules but cannot prepare one", async () => {
    const root = await repo({ ignore: null })
    const exclude = path.join(root, ".git", "info", "exclude")
    const before = Buffer.from("# original\r\nother/")
    await writeFile(exclude, before)
    await mkdir(path.join(root, ".git", "worktrees", "second"), { recursive: true })
    const prepare = () => prepareExclude(root, "x", new AbortController().signal)
    expect(await errorCode(() => inspectCheckout(root, "x"))).toBe("unsafe_path")
    for (let i = 0; i < 2; i++) {
      expect(await errorCode(prepare)).toBe("unsafe_path")
      expect(await readFile(exclude)).toEqual(before)
    }
    await writeFile(path.join(root, ".gitignore"), "/.kanban/\n")
    expect((await inspectCheckout(root, "x")).needsExclude).toBe(false)
    await prepare()
    expect(await readFile(exclude)).toEqual(before)
  })

  test("repeated attempts never append behind a higher-priority wildcard or duplicate an ineffective rule", async () => {
    const root = await repo({ ignore: null })
    const exclude = path.join(root, ".git", "info", "exclude")
    const prepare = () => prepareExclude(root, "x", new AbortController().signal)
    for (const [pattern, text] of [
      ["!/.kan*/", "# original\r\nother/"],
      ["!/.kan?an", "# keep"],
      ["!/[.]kanban/", "# preserve"],
      ["!.kanban/**", "# exact board match"],
      ["", "/.kanban/\n!/.kanban/\n"],
    ] as const) {
      await writeFile(path.join(root, ".gitignore"), `${pattern}\n`)
      const before = Buffer.from(text)
      await writeFile(exclude, before)
      expect(await errorCode(() => inspectCheckout(root, "x"))).toBe("not_ignored")
      for (let i = 0; i < 2; i++) {
        expect(await errorCode(prepare)).toBe("not_ignored")
        expect(await readFile(exclude)).toEqual(before)
      }
      expect(await readdir(path.dirname(exclude))).not.toContain("exclude.lock")
    }
    // Five patterns x three checkout checks run real git sequentially (~80 ms per call on
    // Windows); 6-7 s idle, so bun's default 5 s limit failed with every assertion passing.
  })

  test("creates missing Git-local exclude only after approval and refuses existing board directories", async () => {
    const root = await repo({ ignore: null })
    const info = path.join(root, ".git", "info")
    await rm(info, { recursive: true, force: true })
    expect((await inspectCheckout(root, "x")).needsExclude).toBe(true)
    expect(await readdir(path.dirname(info))).not.toContain("info")
    const directory = path.join(root, ".kanban")
    await mkdir(directory)
    const prepare = () => prepareExclude(root, "x", new AbortController().signal)
    expect(await errorCode(prepare)).toBe("unsafe_path")
    await fs.rmdir(directory)
    await prepare()
    expect(await readFile(path.join(info, "exclude"), "utf8")).toBe("/.kanban/\n")
    expect(await readdir(root)).toEqual([".git"])
  })

  test("refuses Git redirection, links and other writers without altering their files", async () => {
    const root = await repo({ ignore: null })
    const git = path.join(root, ".git")
    const info = path.join(git, "info")
    const exclude = path.join(info, "exclude")
    const other = await temp()
    const target = path.join(other, "exclude")
    await writeFile(target, "keep")
    const refuse = async () => {
      await expect(inspectCheckout(root, "x")).rejects.toBeInstanceOf(RepoLocalError)
      await expect(prepareExclude(root, "x", new AbortController().signal)).rejects.toBeInstanceOf(RepoLocalError)
      expect(await readFile(target, "utf8")).toBe("keep")
    }
    await writeFile(`${exclude}.lock`, "busy")
    await refuse()
    expect(await readFile(`${exclude}.lock`, "utf8")).toBe("busy")
    await rm(`${exclude}.lock`)
    await rm(exclude, { force: true })
    await link(target, exclude)
    await refuse()
    await rm(exclude)
    if (fileLinks) {
      await fileLink(target, exclude)
      await refuse()
      await rm(exclude)
    }
    await rm(info, { recursive: true })
    await directoryLink(other, info)
    await refuse()
    await fs.unlink(info)
    await fs.rename(git, path.join(other, "metadata"))
    await directoryLink(path.join(other, "metadata"), git)
    await refuse()
    await fs.unlink(git)
    await writeFile(git, `gitdir: ${path.join(other, "metadata")}\n`)
    await refuse()
  })

  test("refuses a Git answer that does not contain the caller", async () => {
    const root = await repo()
    const other = await repo()
    const elsewhere: GitRunner = async (args) => args[0] === "rev-parse"
      ? { code: 0, stdout: `${await realpath(other)}\n`, stderr: "" }
      : { code: 0, stdout: "", stderr: "" }
    expect(await errorCode(() => openRepoLocal({ cwd: root, boardKey: "x", git: elsewhere }))).toBe("outside_repository")
    // A sibling whose name only starts with the root is outside too.
    const sibling = `${root}-sibling`
    await mkdir(sibling)
    created.push(sibling)
    expect(isInside(root, sibling, process.platform)).toBe(false)
  })

  test("refuses a directory that is not a Git working tree", async () => {
    const plain = await temp()
    // Scratch can live inside the checkout. Fence only this Git child so
    // the deliberately plain fixture cannot discover the enclosing project.
    const git: GitRunner = async (args, cwd) => {
      const result = spawnSync("git", [...args], {
        cwd, encoding: "utf8", windowsHide: true, timeout: 15_000,
        env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(cwd) },
      })
      if (result.error) throw result.error
      if (result.status === null) throw new Error("Git did not return an exit status")
      return { code: result.status, stdout: result.stdout, stderr: result.stderr }
    }
    expect(await errorCode(() => openRepoLocal({ cwd: plain, boardKey: "x", git }))).toBe("not_a_repository")
  })

  test("refuses a missing or unrelated ignore rule", async () => {
    const unignored = await repo({ ignore: null })
    expect(await errorCode(() => openRepoLocal({ cwd: unignored, boardKey: "x" }))).toBe("not_ignored")
    const unrelated = await repo({ ignore: "other/\n" })
    expect(await errorCode(() => openRepoLocal({ cwd: unrelated, boardKey: "x" }))).toBe("not_ignored")
    await writeFile(path.join(unrelated, ".gitignore"), "!/.kanban/\n")
    expect(await errorCode(() => inspectCheckout(unrelated, "x"))).toBe("not_ignored")
    const root = await repo()
    const snapshot = await openRepoLocal({ cwd: root, boardKey: "x" })
    await snapshot.write(emptyBoard())
    const before = await readFile(snapshot.file, "utf8")
    await writeFile(path.join(root, ".gitignore"), "")
    expect(await errorCode(() => snapshot.write(withExtraColumn()))).toBe("not_ignored")
    expect(await readFile(snapshot.file, "utf8")).toBe(before)
    await writeFile(path.join(root, ".gitignore"), ".kanban/\n")
    execFileSync("git", ["add", "-f", "--", snapshot.file], { cwd: root, windowsHide: true, timeout: 15_000 })
    expect(await errorCode(() => snapshot.write(withExtraColumn()))).toBe("not_ignored")
    expect(await readFile(snapshot.file, "utf8")).toBe(before)
    await rm(snapshot.directory, { recursive: true })
    await writeFile(path.join(root, ".gitignore"), "")
    expect(await errorCode(() => inspectCheckout(root, "different-key"))).toBe("unsafe_path")
    expect(await errorCode(() => prepareExclude(root, "different-key", new AbortController().signal))).toBe("unsafe_path")
  })

  test("refuses a linked .kanban directory that escapes the repository", async () => {
    const root = await repo()
    const outside = await temp()
    await directoryLink(outside, path.join(root, ".kanban"))
    expect(await errorCode(() => inspectCheckout(root, "x"))).toBe("unsafe_path")
    expect(await errorCode(() => openRepoLocal({ cwd: root, boardKey: "x" }))).toBe("unsafe_path")
  })

  test("refuses a .kanban path that is not a directory", async () => {
    const root = await repo()
    await writeFile(path.join(root, ".kanban"), "not a directory")
    expect(await errorCode(() => openRepoLocal({ cwd: root, boardKey: "x" }))).toBe("unsafe_path")
  })

  test.skipIf(!fileLinks)("refuses a linked board file even when it stays inside the repository", async () => {
    const root = await repo()
    const target = path.join(root, "real-board.json")
    await writeFile(target, encodeBoard(emptyBoard()))
    await mkdir(path.join(root, ".kanban"))
    await fileLink(target, path.join(root, ".kanban", boardFileName("x")))
    expect(await errorCode(() => openRepoLocal({ cwd: root, boardKey: "x" }))).toBe("unsafe_path")
  })

  test("passes arguments as an array and accepts CRLF from the Git call", async () => {
    const root = await repo()
    const real = await realpath(root)
    const calls: Array<{ args: readonly string[]; cwd: string }> = []
    const git: GitRunner = async (args, cwd) => {
      calls.push({ args: [...args], cwd })
      if (args[0] === "rev-parse") return { code: 0, stdout: `${real}\r\n`, stderr: "" }
      return { code: 0, stdout: "", stderr: "" }
    }
    const snapshot = await openRepoLocal({ cwd: root, boardKey: "project-a", git })
    expect(snapshot.root).toBe(real)
    expect(calls[0]).toEqual({ args: ["rev-parse", "--show-toplevel"], cwd: real })
    expect(calls[1]).toEqual({ args: ["check-ignore", "-q", "--", ".kanban/"], cwd: real })
    expect(calls[2]).toEqual({ args: ["check-ignore", "-q", "--", `.kanban/${boardFileName("project-a")}`], cwd: real })
    // Every argument stays one array element: no shell metacharacter is interpreted.
    expect(calls.every((call) => call.args.every((arg) => typeof arg === "string"))).toBe(true)
  })

  test("reports a Git failure as not a repository", async () => {
    const root = await repo()
    const git: GitRunner = async () => ({ code: 128, stdout: "", stderr: "fatal: not a git repository" })
    expect(await errorCode(() => openRepoLocal({ cwd: root, boardKey: "x", git }))).toBe("not_a_repository")
  })
})

describe("reading and writing a repository board", () => {
  const test = repositoryTest
  test("round-trips a board and leaves no temporary file", async () => {
    const root = await repo()
    const snapshot = await openRepoLocal({ cwd: root, boardKey: "project-a" })
    expect(await snapshot.read()).toEqual({ state: "absent" })
    const board = emptyBoard()
    const result = await snapshot.write(board)
    expect(result.bytes).toBe(Buffer.byteLength(encodeBoard(board)))
    expect(await snapshot.read()).toEqual({ state: "board", board, bytes: result.bytes })
    expect(await readdir(snapshot.directory)).toEqual([path.basename(snapshot.file)])
    expect(await readFile(snapshot.file, "utf8")).toBe(encodeBoard(board))
  })

  test("keeps two projects separate on disk", async () => {
    const root = await repo()
    const a = await openRepoLocal({ cwd: root, boardKey: "project-a" })
    const b = await openRepoLocal({ cwd: root, boardKey: "project-b" })
    const first = emptyBoard(), second = withExtraColumn()
    await a.write(first)
    await b.write(second)
    expect(await a.read()).toMatchObject({ state: "board", board: first })
    expect(await b.read()).toMatchObject({ state: "board", board: second })
  })

  test("replaces the previous board atomically and keeps it on a failed write", async () => {
    const root = await repo()
    const snapshot = await openRepoLocal({ cwd: root, boardKey: "project-a" })
    await snapshot.write(emptyBoard())
    const before = await readFile(snapshot.file, "utf8")

    const failing: RepoLocalFileSystem = {
      ...fs,
      rename: async () => { throw Object.assign(new Error("denied"), { code: "EIO" }) },
    }
    const broken = await openRepoLocal({ cwd: root, boardKey: "project-a", fs: failing })
    expect(await errorCode(() => broken.write(withExtraColumn()))).toBe("io")
    expect(await readFile(snapshot.file, "utf8")).toBe(before)
    expect((await readdir(snapshot.directory)).filter((name) => name.endsWith(".tmp"))).toEqual([])

    await snapshot.write(withExtraColumn())
    expect(await snapshot.read()).toMatchObject({ state: "board", board: withExtraColumn() })
  })

  test("reports corrupt and foreign documents instead of adopting them", async () => {
    const root = await repo()
    const snapshot = await openRepoLocal({ cwd: root, boardKey: "project-a" })
    await snapshot.write(emptyBoard())
    for (const text of ["{not json", "[]", JSON.stringify({ version: 1 }), JSON.stringify({ ...emptyBoard(), version: 999 })]) {
      await writeFile(snapshot.file, text)
      expect(await snapshot.read()).toMatchObject({ state: "invalid", code: "corrupt" })
    }
  })

  test("refuses invalid UTF-8 instead of repairing it into a board", async () => {
    const root = await repo()
    const snapshot = await openRepoLocal({ cwd: root, boardKey: "project-a" })
    await snapshot.write(emptyBoard())
    const bytes = Buffer.from(encodeBoard(emptyBoard()))
    const at = bytes.indexOf(Buffer.from("Todo"))
    expect(at).toBeGreaterThan(-1)
    bytes[at] = 0xff
    await writeFile(snapshot.file, bytes)
    expect(await snapshot.read()).toMatchObject({ state: "invalid", code: "corrupt" })
  })

  test("refuses a hardlinked board on read and replaces only its own name on write", async () => {
    const root = await repo()
    const snapshot = await openRepoLocal({ cwd: root, boardKey: "project-a" })
    const first = emptyBoard()
    await snapshot.write(first)
    const other = path.join(root, "board-hardlink.json")
    await link(snapshot.file, other)
    expect(await errorCode(() => snapshot.read())).toBe("unsafe_path")
    // A rename replaces this directory entry; it never truncates the shared inode.
    await snapshot.write(withExtraColumn())
    expect(JSON.parse(await readFile(other, "utf8"))).toEqual(first)
    expect(await snapshot.read()).toMatchObject({ state: "board", board: withExtraColumn() })
  })

  test("retries a transient Windows lock and still replaces atomically", async () => {
    const root = await repo()
    const snapshot = await openRepoLocal({ cwd: root, boardKey: "project-a" })
    await snapshot.write(emptyBoard())
    let attempts = 0
    const flaky: RepoLocalFileSystem = {
      ...fs,
      rename: async (from, to) => {
        if (++attempts <= 2) throw Object.assign(new Error("locked"), { code: "EPERM" })
        return fs.rename(from, to)
      },
    }
    const locked = await openRepoLocal({ cwd: root, boardKey: "project-a", fs: flaky })
    await locked.write(withExtraColumn())
    expect(attempts).toBe(3)
    expect(await locked.read()).toMatchObject({ state: "board", board: withExtraColumn() })
    expect((await readdir(snapshot.directory)).filter((name) => name.endsWith(".tmp"))).toEqual([])
  })

  test("serializes concurrent writes in one snapshot, last call wins", async () => {
    const root = await repo()
    const snapshot = await openRepoLocal({ cwd: root, boardKey: "project-a" })
    const boards = Array.from({ length: 8 }, (_, i) => {
      const board = emptyBoard()
      board.columns[0] = { ...board.columns[0]!, name: `Round ${i}` }
      return board
    })
    await Promise.all(boards.map((board) => snapshot.write(board)))
    expect(await snapshot.read()).toMatchObject({ state: "board", board: boards.at(-1) })
    expect((await readdir(snapshot.directory)).filter((name) => name.endsWith(".tmp"))).toEqual([])
  })

  test("two snapshots replace whole boards, never a partial one", async () => {
    const root = await repo()
    const a = await openRepoLocal({ cwd: root, boardKey: "project-a" })
    const b = await openRepoLocal({ cwd: root, boardKey: "project-a" })
    const first = emptyBoard(), second = withExtraColumn()
    await Promise.all([a.write(first), b.write(second)])
    const result = await a.read()
    expect(result.state).toBe("board")
    if (result.state === "board") expect([first, second]).toContainEqual(result.board)
    expect((await readdir(a.directory)).filter((name) => name.endsWith(".tmp"))).toEqual([])
  })

  test("cap reads and writes at the board size limit", async () => {
    const root = await repo()
    const snapshot = await openRepoLocal({ cwd: root, boardKey: "project-a" })
    const board = emptyBoard()
    await snapshot.write(board)
    const small = await openRepoLocal({ cwd: root, boardKey: "project-a", maxBytes: 32 })
    expect(await small.read()).toMatchObject({ state: "invalid", code: "oversize" })
    const clean = await repo()
    const fresh = await openRepoLocal({ cwd: clean, boardKey: "project-b", maxBytes: 32 })
    expect(await errorCode(() => fresh.write(board))).toBe("oversize")
    expect(await readdir(clean)).not.toContain(".kanban")
  })

  test("refuses an invalid size limit", async () => {
    const root = await repo()
    await expect(openRepoLocal({ cwd: root, boardKey: "x", maxBytes: 0 })).rejects.toBeInstanceOf(RangeError)
  })

  test.skipIf(!fileLinks)("refuses a linked board file on read and write", async () => {
    const root = await repo()
    const outside = await temp()
    const outsideFile = path.join(outside, "board.json")
    await writeFile(outsideFile, encodeBoard(emptyBoard()))
    const snapshot = await openRepoLocal({ cwd: root, boardKey: "project-a" })
    await mkdir(snapshot.directory)
    await fileLink(outsideFile, snapshot.file)
    expect(await errorCode(() => snapshot.read())).toBe("unsafe_path")
    expect(await errorCode(() => snapshot.write(emptyBoard()))).toBe("unsafe_path")
  })
})
