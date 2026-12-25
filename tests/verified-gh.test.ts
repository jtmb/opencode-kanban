import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, posix } from "node:path"
import { createGhCommandRunner, type GhSpawnOptions } from "../src/sync/github"
import { resolveVerifiedGh, sha256File, VERIFIED_GH, verifiedGhPath,
  type VerifiedGhEntry, type VerifiedGhOptions } from "../src/sync/verified-gh"

// Source-only fixtures: the pinned binary is represented by metadata and a
// digest callback, so no 39 MB artifact is stored or executed in the repository.
const HOME = "/home/fixture"
const UID = 1001
const COMPONENTS = [".config", "opencode", "verified-tools",
  `gh-${VERIFIED_GH.version}-linux-arm64`, "bin"] as const
const pinned = verifiedGhPath(HOME)

const entry = (overrides: Partial<VerifiedGhEntry> = {}): VerifiedGhEntry => ({
  dev: 7, ino: 11, mode: 0o755, size: VERIFIED_GH.size, uid: UID, mtimeMs: 1_000, ctimeMs: 1_000,
  isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false,
  ...overrides,
})
const directory = (overrides: Partial<VerifiedGhEntry> = {}) =>
  entry({ mode: 0o700, size: 4096, isFile: () => false, isDirectory: () => true, ...overrides })

function chain(): string[] {
  const paths = [HOME]
  for (const part of COMPONENTS) paths.push(posix.join(paths[paths.length - 1]!, part))
  return paths
}

type Tree = Map<string, VerifiedGhEntry | Error>

function tree(binary: VerifiedGhEntry | Error = entry(),
  directoryAt: (path: string) => VerifiedGhEntry | Error = () => directory()): Tree {
  const entries: Tree = new Map()
  for (const path of chain()) entries.set(path, directoryAt(path))
  entries.set(pinned, binary)
  return entries
}

function harness(entries: Tree, extra: Partial<VerifiedGhOptions> = {}) {
  const hashes: string[] = []
  const options: VerifiedGhOptions = {
    platform: "linux", arch: "arm64", home: HOME, uid: UID, cache: new Map(),
    lstat: async (path) => {
      const value = entries.get(path)
      if (value === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
      if (value instanceof Error) throw value
      return value
    },
    hash: async (path) => { hashes.push(path); return VERIFIED_GH.sha256 },
    ...extra,
  }
  return { options, hashes }
}

test("pins one helper path under the home directory", () => {
  expect(pinned).toBe("/home/fixture/.config/opencode/verified-tools/gh-2.107.0-linux-arm64/bin/gh")
  expect(VERIFIED_GH.size).toBe(38_731_936)
  expect(VERIFIED_GH.sha256).toBe("5570224fa0dd3c12f2a4cd32118d5321674f4418c618c2438881a1154bf7bcb4")
})

test("leaves other platforms and architectures on PATH gh", async () => {
  let inspected = false
  const inspect = async () => { inspected = true; return directory() }
  for (const [platform, arch] of [["darwin", "arm64"], ["linux", "x64"], ["win32", "arm64"]] as const) {
    const { options } = harness(tree(), { platform, arch, lstat: inspect })
    expect(await resolveVerifiedGh(options)).toBeNull()
  }
  expect(inspected).toBe(false)
})

test("returns the pinned helper when the binary and its chain verify", async () => {
  const { options, hashes } = harness(tree())
  expect(await resolveVerifiedGh(options)).toBe(pinned)
  expect(hashes).toEqual([pinned])
})

test("fails closed when the helper or a chain directory is missing", async () => {
  const noBinary = tree()
  noBinary.delete(pinned)
  expect(await resolveVerifiedGh(harness(noBinary).options)).toBeNull()

  const noParent = tree()
  noParent.delete(chain()[3]!)
  expect(await resolveVerifiedGh(harness(noParent).options)).toBeNull()

  const unreadable = tree(Object.assign(new Error("EACCES"), { code: "EACCES" }))
  expect(await resolveVerifiedGh(harness(unreadable).options)).toBeNull()
})

test("fails closed when the binary bytes do not match the pin", async () => {
  const { options } = harness(tree(), { hash: async () => "0".repeat(64) })
  expect(await resolveVerifiedGh(options)).toBeNull()
})

test("fails closed on a wrong size, mode, owner or type", async () => {
  const tampered = [
    entry({ size: VERIFIED_GH.size - 1 }),
    entry({ mode: 0o775 }), // group-writable
    entry({ mode: 0o644 }), // not executable
    entry({ mode: 0o4755 }), // setuid
    entry({ uid: UID + 1 }),
    entry({ isFile: () => false }),
    entry({ isSymbolicLink: () => true }),
  ]
  for (const binary of tampered) expect(await resolveVerifiedGh(harness(tree(binary)).options)).toBeNull()
})

test("fails closed when a chain directory is a symlink, another owner or writable", async () => {
  for (const target of [chain()[0]!, chain()[3]!, chain()[5]!]) {
    const variants = [
      directory({ isSymbolicLink: () => true }),
      directory({ uid: UID + 1 }),
      directory({ mode: 0o777 }),
    ]
    for (const bad of variants) {
      const entries = tree(entry(), (path) => path === target ? bad : directory())
      expect(await resolveVerifiedGh(harness(entries).options)).toBeNull()
    }
  }
})

test("reuses a verified result only while the inode metadata is unchanged", async () => {
  const entries = tree()
  const { options, hashes } = harness(entries)
  expect(await resolveVerifiedGh(options)).toBe(pinned)
  expect(await resolveVerifiedGh(options)).toBe(pinned)
  expect(hashes).toHaveLength(1)

  for (const changed of [{ mtimeMs: 2_000 }, { ino: 12 }, { ctimeMs: 2_000 }, { mode: 0o700 }]) {
    entries.set(pinned, entry(changed))
    expect(await resolveVerifiedGh(options)).toBe(pinned)
  }
  expect(hashes).toHaveLength(5)
})

test("never caches a failed verification", async () => {
  let calls = 0
  const { options } = harness(tree(), { hash: async () => { calls += 1; return "0".repeat(64) } })
  expect(await resolveVerifiedGh(options)).toBeNull()
  expect(await resolveVerifiedGh(options)).toBeNull()
  expect(calls).toBe(2)
})

test("drops a cached success when the directory chain changes", async () => {
  const entries = tree()
  const { options } = harness(entries)
  expect(await resolveVerifiedGh(options)).toBe(pinned)
  entries.set(chain()[5]!, directory({ mode: 0o777 }))
  expect(await resolveVerifiedGh(options)).toBeNull()
})

test("hashes a small real file with sha256", async () => {
  const folder = await mkdtemp(join(tmpdir(), "verified-gh-"))
  try {
    const file = join(folder, "small.txt")
    const content = "small source-only fixture\n"
    await writeFile(file, content)
    expect(await sha256File(file)).toBe(createHash("sha256").update(content).digest("hex"))
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

// runGh's fallback policy is exercised through the injected launch/verifier
// seam. These children are plain event emitters: no process is started.
function fakeChild() {
  const ended: (string | undefined)[] = []
  return Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: { on: () => undefined, end: (input?: string) => { ended.push(input) } },
    ended,
    killed: false,
    kill() { this.killed = true; return true },
  })
}
type FakeChild = ReturnType<typeof fakeChild>
const errno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(code), { code })
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

function runner(options: { verify?: () => Promise<string | null>; timeoutMs?: number } = {}) {
  const launches: { command: string; argv: string[]; options: GhSpawnOptions }[] = []
  const children: FakeChild[] = []
  const run = createGhCommandRunner({
    launch: (command, argv, spawnOptions) => {
      launches.push({ command, argv, options: spawnOptions })
      const child = fakeChild()
      children.push(child)
      return child
    },
    verifyFallback: options.verify ?? (async () => null),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  })
  return { run, launches, children }
}

test("starts gh from PATH and never falls back when it runs", async () => {
  const { run, launches, children } = runner({ verify: async () => "/verified/gh" })
  const result = run(["api", "user"], "payload")
  children[0]!.emit("spawn")
  children[0]!.emit("close", 0)
  await expect(result).resolves.toEqual({ code: 0, stdout: "", stderr: "" })
  expect(launches.map((launch) => launch.command)).toEqual(["gh"])
  expect(children[0]!.ended).toEqual(["payload"])
})

test("falls back exactly once after a pre-start ENOENT and keeps the spawn options", async () => {
  const controller = new AbortController()
  const { run, launches, children } = runner({ verify: async () => "/verified/gh" })
  const result = run(["api", "user"], "payload", 64, controller.signal)
  children[0]!.emit("error", errno("ENOENT"))
  // A real spawn emits close after a failed spawn too; it must not settle the
  // request while the verifier is still deciding on the fallback.
  children[0]!.emit("close", 1)
  await tick()
  expect(launches.map((launch) => launch.command)).toEqual(["gh", "/verified/gh"])
  for (const launch of launches) {
    expect(launch.argv).toEqual(["api", "user"])
    expect(launch.options).toMatchObject({ shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] })
    expect(launch.options.signal).toBe(controller.signal)
    expect(launch.options.env).toMatchObject({ GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_DEBUG: "api" })
  }
  expect(children.map((child) => child.ended)).toEqual([["payload"], ["payload"]])
  children[1]!.emit("close", 0)
  await expect(result).resolves.toEqual({ code: 0, stdout: "", stderr: "" })
})

test("does not fall back for EACCES or another spawn error", async () => {
  for (const code of ["EACCES", "EPERM"]) {
    const { run, launches, children } = runner({ verify: async () => "/verified/gh" })
    const result = run(["api", "user"])
    children[0]!.emit("error", errno(code))
    await expect(result).rejects.toMatchObject({ code: "unknown" })
    expect(launches).toHaveLength(1)
  }
})

test("never falls back once the process started", async () => {
  const { run, launches, children } = runner({ verify: async () => "/verified/gh" })
  const result = run(["api", "user"])
  children[0]!.emit("spawn")
  children[0]!.emit("error", errno("ENOENT"))
  await expect(result).rejects.toMatchObject({ code: "auth" })
  expect(launches).toHaveLength(1)
})

test("does not fall back on another platform or architecture", async () => {
  for (const [platform, arch] of [["darwin", "arm64"], ["linux", "x64"]] as const) {
    const { run, launches, children } = runner({
      verify: () => resolveVerifiedGh({ platform, arch, home: HOME, uid: UID }),
    })
    const result = run(["api", "user"])
    children[0]!.emit("error", errno("ENOENT"))
    await expect(result).rejects.toMatchObject({ code: "auth" })
    expect(launches).toHaveLength(1)
  }
})

test("maps a verifier rejection to auth without retrying", async () => {
  const { run, launches, children } = runner({ verify: async () => { throw new Error("unavailable") } })
  const result = run(["api", "user"])
  children[0]!.emit("error", errno("ENOENT"))
  children[0]!.emit("close", 1)
  await expect(result).rejects.toMatchObject({ code: "auth" })
  expect(launches).toHaveLength(1)
})

test("does not retry after the fallback fails or exits nonzero", async () => {
  const failed = runner({ verify: async () => "/verified/gh" })
  const rejected = failed.run(["api", "user"])
  failed.children[0]!.emit("error", errno("ENOENT"))
  failed.children[0]!.emit("close", 1)
  await tick()
  failed.children[1]!.emit("error", errno("EACCES"))
  failed.children[1]!.emit("close", 1)
  await expect(rejected).rejects.toMatchObject({ code: "unknown" })
  expect(failed.launches).toHaveLength(2)

  const exited = runner({ verify: async () => "/verified/gh" })
  const finished = exited.run(["api", "user"])
  exited.children[0]!.emit("error", errno("ENOENT"))
  await tick()
  exited.children[1]!.emit("close", 1)
  await expect(finished).resolves.toMatchObject({ code: 1 })
  expect(exited.launches).toHaveLength(2)

  // A sign-in failure of the PATH helper (a normal nonzero exit) is not a
  // spawn failure and never reaches the fallback.
  const denied = runner({ verify: async () => "/verified/gh" })
  const authFailed = denied.run(["api", "user"])
  denied.children[0]!.emit("spawn")
  denied.children[0]!.emit("close", 1)
  await expect(authFailed).resolves.toMatchObject({ code: 1 })
  expect(denied.launches).toHaveLength(1)
})

test("applies the same output cap to the fallback child", async () => {
  const { run, children } = runner({ verify: async () => "/verified/gh" })
  const result = run(["api", "user"], undefined, 4)
  children[0]!.emit("error", errno("ENOENT"))
  await tick()
  children[1]!.stdout.emit("data", Buffer.from("12345"))
  await expect(result).rejects.toMatchObject({ code: "oversize" })
  expect(children[1]!.killed).toBe(true)
})

test("keeps one timeout across fallback verification and discards a late result", async () => {
  let release!: (value: string | null) => void
  const verify = () => new Promise<string | null>((resolve) => { release = resolve })
  const { run, launches, children } = runner({ verify, timeoutMs: 5 })
  const result = run(["api", "user"])
  children[0]!.emit("error", errno("ENOENT"))
  await expect(result).rejects.toMatchObject({ code: "timeout" })
  release("/verified/gh")
  await tick()
  expect(launches).toHaveLength(1)
})

test("an abort error on the fallback child is not retried", async () => {
  const controller = new AbortController()
  const { run, launches, children } = runner({ verify: async () => "/verified/gh" })
  const result = run(["api", "user"], undefined, undefined, controller.signal)
  children[0]!.emit("error", errno("ENOENT"))
  await tick()
  controller.abort()
  children[1]!.emit("error", errno("ABORT_ERR"))
  await expect(result).rejects.toMatchObject({ code: "unknown" })
  expect(launches).toHaveLength(2)
})
