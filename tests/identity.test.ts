import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import * as realFs from "node:fs/promises"
import { identityStore, type IdentityFileSystem } from "../src/sync/identity"

function makeFs(overrides: Partial<IdentityFileSystem> = {}): IdentityFileSystem {
  return { ...realFs, ...overrides } as IdentityFileSystem
}

async function withHome(fn: (home: string) => Promise<void>) {
  const dir = fileURLToPath(new URL("../artifacts/temp/", import.meta.url))
  await mkdir(dir, { recursive: true })
  const temp = await mkdtemp(join(dir, "kanban-identity-"))
  try { await fn(temp) } finally { await rm(temp, { recursive: true, force: true }) }
}

test("exactly two simulated replacement locks require exactly three calls", async () => withHome(async (home) => {
  let calls = 0
  let replacement
  const store = identityStore("controlled-lock", home, makeFs({
    rename: async (temp) => {
      if (++calls <= 2) throw Object.assign(new Error("locked"), { code: "EPERM" })
      replacement = JSON.parse(await readFile(temp, "utf8"))
    },
  }))
  const first = await store({ name: "Server A", used: new Set() })
  const rewritten = await store({ name: "Server B", used: new Set([first.replicaId]) })
  expect(calls).toBe(3)
  expect(replacement).toEqual(rewritten)
}))

test("a transient lock on replace is retried and the identity is saved", async () => withHome(async (home) => {
  const key = "project-for-identity-lock"
  const attempts: string[] = []
  const fs = makeFs({
    rename: async (...args) => {
      // Moving the old file aside is not an attempt to save the new one.
      if (!String(args[0]).endsWith(".tmp")) return realFs.rename(...args)
      if (attempts.length < 2) {
        attempts.push("injected EPERM")
        throw Object.assign(new Error("locked"), { code: "EPERM" })
      }
      // The host filesystem can independently lock a real replacement.
      // Account for each such failure, never discount an unobserved retry.
      try {
        await realFs.rename(...args)
        attempts.push("saved")
      } catch (error) {
        attempts.push((error as NodeJS.ErrnoException).code ?? "unknown")
        throw error
      }
    },
  })
  const store = identityStore(key, home, fs)
  const first = await store({ name: "Server A", used: new Set() })
  await store({ legacyId: "legacy", boundId: first.replicaId, name: "Server A", used: new Set() })
  expect(attempts).toEqual([])
  const rewritten = await store({ legacyId: "legacy2", boundId: "different", name: "Server B", used: new Set([first.replicaId]) })
  const locks = attempts.filter(code => ["EPERM", "EBUSY", "EACCES"].includes(code))
  expect(attempts).toEqual(["injected EPERM", "injected EPERM", ...locks, "saved"])
  expect(attempts.length).toBeLessThanOrEqual(10)
  expect(rewritten.replicaId).not.toBe(first.replicaId)
  const file = join(home, `identity-${createHash("sha256").update(key).digest("hex").slice(0, 16)}.json`)
  const saved = JSON.parse(await readFile(file, "utf8"))
  expect(saved).toEqual(rewritten)
  expect(saved.name).toBe("Server B")
}))

// On Windows under Bun, a file created by a hard link whose other name was deleted can refuse every later replacement,
// for every process and for good. It can still be renamed itself.
test("a saved identity that can never be replaced in place is moved aside", async () => withHome(async (home) => {
  const key = "project-for-identity-stuck"
  const file = join(home, `identity-${createHash("sha256").update(key).digest("hex").slice(0, 16)}.json`)
  const store = identityStore(key, home, makeFs({
    rename: async (from, to) => {
      if (to === file && await realFs.stat(file).then(() => true, () => false)) throw Object.assign(new Error("stuck"), { code: "EPERM" })
      return realFs.rename(from, to)
    },
  }))
  const first = await store({ name: "Server A", used: new Set() })
  const rewritten = await store({ name: "Server B", used: new Set([first.replicaId]) })
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual(rewritten)
  expect(await realFs.readdir(home)).toEqual([basename(file)])
}))

test("the old identity is put back when the new one cannot take its place", async () => withHome(async (home) => {
  const key = "project-for-identity-restore"
  const file = join(home, `identity-${createHash("sha256").update(key).digest("hex").slice(0, 16)}.json`)
  const store = identityStore(key, home, makeFs({
    rename: async (from, to) => {
      if (String(from).endsWith(".tmp")) throw Object.assign(new Error("locked"), { code: "EPERM" })
      return realFs.rename(from, to)
    },
  }))
  const first = await store({ name: "Server A", used: new Set() })
  await expect(store({ name: "Server B", used: new Set([first.replicaId]) })).rejects.toThrow("sync identity")
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual(first)
  expect(await realFs.readdir(home)).toEqual([basename(file)])
}))

test("an invalid existing identity fails after a single attempt", async () => withHome(async (home) => {
  const key = "project-for-identity-invalid"
  const file = join(home, `identity-${createHash("sha256").update(key).digest("hex").slice(0, 16)}.json`)
  await mkdir(home, { recursive: true })
  await writeFile(file, "{not json", "utf8")
  let readCalls = 0
  const fs = makeFs({
    readFile: async (...args) => { readCalls++; return realFs.readFile(...args) },
  })
  const store = identityStore(key, home, fs)
  await expect(store({ name: "Server A", used: new Set() })).rejects.toThrow()
  expect(readCalls).toBe(1)
}))

test("a persistent lock stops within the retry budget", async () => withHome(async (home) => {
  const key = "project-for-identity-persistent"
  let renameFailures = 100
  let renameCalls = 0
  const fs = makeFs({
    rename: async (...args) => {
      renameCalls++
      if (renameFailures > 0) { renameFailures--; const error = new Error("locked") as NodeJS.ErrnoException; error.code = "EPERM"; throw error }
      return realFs.rename(...args)
    },
  })
  const store = identityStore(key, home, fs)
  const first = await store({ name: "Server A", used: new Set() })
  const start = Date.now()
  await expect(store({ legacyId: "legacy", boundId: "different", name: "Server B", used: new Set([first.replicaId]) })).rejects.toThrow()
  const elapsed = Date.now() - start
  expect(elapsed).toBeLessThan(3000)
  // Ten attempts; from the third on, each also tries to move the old file aside.
  expect(renameCalls).toBe(18)
}))

test("cleanup failure does not mask a successful save", async () => withHome(async (home) => {
  const key = "project-for-identity-cleanup"
  let cleanupShouldFail = true
  let writeCalls = 0
  let readCalls = 0
  const fs = makeFs({
    readFile: async (...args) => { readCalls++; return realFs.readFile(...args) },
    writeFile: async (...args) => { writeCalls++; return realFs.writeFile(...args) },
    rm: async (...args) => {
      if (cleanupShouldFail) { cleanupShouldFail = false; const error = new Error("cleanup locked") as NodeJS.ErrnoException; error.code = "EPERM"; throw error }
      return realFs.rm(...args)
    },
  })
  const store = identityStore(key, home, fs)
  const first = await store({ name: "Server A", used: new Set() })
  expect(cleanupShouldFail).toBe(false)
  expect(writeCalls).toBe(1)
  expect(readCalls).toBe(0)
  const file = join(home, `identity-${createHash("sha256").update(key).digest("hex").slice(0, 16)}.json`)
  const saved = JSON.parse(await readFile(file, "utf8"))
  expect(saved.replicaId).toBe(first.replicaId)
}))
