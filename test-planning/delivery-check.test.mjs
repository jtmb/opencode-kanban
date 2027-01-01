// W2 acceptance: one `node --test` run covering the named cases.
// Non-Git scratch fixtures use artifacts/temp; real-Git repositories use the OS temp directory.
// The tool never executes a command: check statuses are declared by the caller.
// Git fixtures are written byte by byte (objects, refs and index) with `node:zlib`,
// so no git binary and no child process is needed to exercise path discovery.

import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import zlib from "node:zlib"

import * as checks from "../src/planning/check.ts"
import { gitChanges } from "../src/planning/git.ts"

const here = path.dirname(fileURLToPath(import.meta.url))
const repository = path.resolve(here, "..")
const scratchRoot = path.join(repository, "artifacts", "temp")
fs.mkdirSync(scratchRoot, { recursive: true })

const CHECK = "npm test"

function realGit(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()
}

function realGitWithEnv(cwd, env, ...args) {
  return execFileSync("git", args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()
}

function realGitRaw(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).replace(/(?:\r?\n)+$/, "")
}

function realGitFixture(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function stagedDeletionFixture(prefix) {
  const root = realGitFixture(prefix)
  write(path.join(root, ".opencode", "project.json"), `${JSON.stringify({
    version: 1,
    docs: ["README.md", "docs"],
    planning: "docs/planning",
    artifacts: "artifacts",
    memory: ".",
    check: null,
  }, null, 2)}\n`)
  const source = path.join(root, "src", "deleted.js")
  write(source, "export const deleted = true\n")
  realGit(root, "init", "-q")
  realGit(root, "config", "user.name", "Fixture")
  realGit(root, "config", "user.email", "fixture@example.test")
  realGit(root, "config", "core.autocrlf", "false")
  realGit(root, "add", "-A")
  realGit(root, "commit", "-q", "-m", "baseline")
  const logPath = freshLog(root, "artifacts/temp/test-run.log", "ok 1 test\n")

  fs.rmSync(source)
  realGit(root, "add", "-A")
  const stageTimeMs = Math.floor(Date.now() / 1000) * 1000 - 2000 + 400
  fs.utimesSync(path.join(root, ".git", "index"), new Date(stageTimeMs), new Date(stageTimeMs))
  return { root, logPath, stageTimeMs }
}

function write(file, contents = "") {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, contents)
}

/**
 * Write the check's captured output and return its project-relative path.
 * Every successful `checkStatus` needs one: the tool stats and hashes it.
 */
function freshLog(root, name = "check.log", contents = "ok 25 tests\n") {
  write(path.join(root, name), contents)
  return name
}

function fixture(name, { docs = ["docs"], check = null } = {}) {
  const root = fs.mkdtempSync(path.join(scratchRoot, `delivery-check-${name}-`))
  write(
    path.join(root, ".opencode", "project.json"),
    `${JSON.stringify({ version: 1, docs, check, planning: "docs/planning", artifacts: "artifacts", memory: ".", subagents: false }, null, 2)}\n`,
  )
  write(path.join(root, "src", "app.js"), "export const value = 1\n")
  write(path.join(root, "docs", "guide.md"), "# Guide\n")
  return root
}

const DEFAULT_POLICY = {
  roots: ["artifacts/temp"],
  maxBytes: 100 * 1024 * 1024,
  maxFiles: 100000,
  maxAgeDays: 30,
  fileCountCap: 25000,
  pinned: [],
}

/** A fixture that carries the scratch policy `scripts/scratch-gc.mjs` reads. */
function scratchFixture(name, policy = {}) {
  const root = fixture(name)
  write(path.join(root, "artifacts", "temp", "policy.json"), `${JSON.stringify({ ...DEFAULT_POLICY, ...policy }, null, 2)}\n`)
  return root
}

function scratchInput(root, extra = {}) {
  return { behaviour: "changed the app", docsReason: "no interface change; the guide still describes it", check: CHECK, checkStatus: 0, checkLog: freshLog(root, "artifacts/check.log"), ...extra }
}

function memoryFixture(name) {
  const root = fixture(name)
  const note = "# Test note\n\nA reviewed decision.\n"
  write(path.join(root, "docs", "memory", "test-note.md"), note)
  write(path.join(root, "MEMORY.md"), "# Memory\n\n## Notes\n\n- [Test note](docs/memory/test-note.md)\n")
  write(
    path.join(root, "docs", "memory", "provenance.json"),
    `${JSON.stringify({ notes: { "test-note": { note_sha256: createHash("sha256").update(note).digest("hex"), origin: "user-instruction" } } }, null, 2)}\n`,
  )
  return root
}

/** A root fixture plus one component with its own reviewed memory root. */
function componentMemoryFixture(name, options = {}) {
  const root = fixture(name)
  componentMemoryAt(root, options)
  return root
}

/** Write the root index and one component memory root under an existing fixture root. */
function componentMemoryAt(root, { component = "widget", id = "component-note", claimed = true, surface = "plugins" } = {}) {
  write(path.join(root, "MEMORY.md"), "# Root memory\n\n## Notes\n\n- [Root note](docs/memory/root-note.md)\n")
  const directory = path.join(root, surface, component)
  write(path.join(directory, "src", "app.js"), `export const ${component.replace(/[^a-z0-9]/gi, "_")} = 1\n`)
  write(path.join(directory, "MEMORY.md"), `# ${component} memory\n\n## Notes\n\n- [Component note](docs/memory/${id}.md)\n`)
  const note = "# Component decision\n\nA reviewed component decision.\n"
  write(path.join(directory, "docs", "memory", `${id}.md`), note)
  if (claimed) {
    write(
      path.join(directory, "docs", "memory", "provenance.json"),
      `${JSON.stringify({ notes: { [id]: { note_sha256: createHash("sha256").update(note).digest("hex"), origin: "user-instruction" } } }, null, 2)}\n`,
    )
  }
  return root
}

function componentDelivery(root, component = "widget") {
  const relative = `plugins/${component}`
  write(path.join(root, relative, "src", "app.js"), `export const ${component.replace(/[^a-z0-9]/gi, "_")} = 1\n`)
  write(path.join(root, relative, "docs", "guide.md"), `# ${component} guide\n`)
  return {
    changed: [`${relative}/src/app.js`, `${relative}/docs/guide.md`],
    input: {
      behaviour: `changed the ${component}`,
      docs: [`${relative}/docs/guide.md`],
      decisions: ["component-note"],
      check: CHECK,
      checkStatus: 0,
      checkLog: freshLog(root),
    },
  }
}

async function withFixture(name, options, run) {
  const root = fixture(name, options)
  try {
    return await run(root)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// hand-written git fixtures: no git binary, no child process
//
// `src/git.ts` reads `.git/HEAD`, refs, the index and the object database
// itself, so the fixtures below write exactly those bytes with `node:zlib`.
// ---------------------------------------------------------------------------

function gitObject(gitDir, type, body) {
  const header = Buffer.from(`${type} ${body.length}\u0000`, "utf8")
  const oid = createHash("sha1").update(header).update(body).digest("hex")
  const file = path.join(gitDir, "objects", oid.slice(0, 2), oid.slice(2))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, zlib.deflateSync(Buffer.concat([header, body])))
  return oid
}

function gitBlob(gitDir, contents) {
  return gitObject(gitDir, "blob", Buffer.from(contents))
}

/** Write a nested tree from a flat `<path> -> blob id` map and return its id. */
function gitTree(gitDir, blobs) {
  const root = { children: new Map() }
  for (const [file, value] of Object.entries(blobs)) {
    const parts = file.split("/")
    let node = root
    for (const part of parts.slice(0, -1)) {
      if (!node.children.has(part)) node.children.set(part, { children: new Map() })
      node = node.children.get(part)
    }
    node.children.set(parts[parts.length - 1], typeof value === "string" ? { oid: value, mode: "100644" } : value)
  }
  const write = (node) => {
    const entries = []
    for (const [name, child] of node.children) {
      entries.push(child.oid ? { mode: child.mode ?? "100644", name, oid: child.oid } : { mode: "40000", name, oid: write(child) })
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    const body = Buffer.concat(
      entries.flatMap((entry) => [Buffer.from(`${entry.mode} ${entry.name}\u0000`, "utf8"), Buffer.from(entry.oid, "hex")]),
    )
    return gitObject(gitDir, "tree", body)
  }
  return write(root)
}

/** A version 2 index, the shape `src/git.ts` reads. */
function gitIndex(gitDir, entries, extensions = []) {
  const chunks = []
  const header = Buffer.alloc(12)
  header.write("DIRC", 0, "latin1")
  header.writeUInt32BE(2, 4)
  header.writeUInt32BE(entries.length, 8)
  chunks.push(header)
  for (const entry of entries) {
    const name = Buffer.from(entry.path, "utf8")
    const fixed = Buffer.alloc(62)
    fixed.writeUInt32BE(entry.ctimeSec ?? 0, 0)
    fixed.writeUInt32BE(entry.ctimeNsec ?? 0, 4)
    fixed.writeUInt32BE(entry.mtimeSec ?? 0, 8)
    fixed.writeUInt32BE(entry.mtimeNsec ?? 0, 12)
    fixed.writeUInt32BE(entry.dev ?? 0, 16)
    fixed.writeUInt32BE(entry.ino ?? 0, 20)
    fixed.writeUInt32BE(entry.mode ?? 0o100644, 24)
    fixed.writeUInt32BE(entry.uid ?? 0, 28)
    fixed.writeUInt32BE(entry.gid ?? 0, 32)
    fixed.writeUInt32BE(entry.size ?? 0, 36)
    Buffer.from(entry.oid, "hex").copy(fixed, 40)
    fixed.writeUInt16BE(Math.min(name.length, 0x0fff), 60)
    const entryLength = 62 + name.length
    const buffer = Buffer.alloc(entryLength + 8 - (entryLength % 8))
    fixed.copy(buffer, 0)
    name.copy(buffer, 62)
    chunks.push(buffer)
  }
  for (const extension of extensions) {
    const signature = Buffer.from(extension.signature, "latin1")
    const body = Buffer.from(extension.body ?? Buffer.alloc(0))
    const header = Buffer.alloc(8)
    signature.copy(header, 0, 0, 4)
    header.writeUInt32BE(body.length, 4)
    chunks.push(header, body)
  }
  chunks.push(Buffer.alloc(20))
  fs.mkdirSync(gitDir, { recursive: true })
  fs.writeFileSync(path.join(gitDir, "index"), Buffer.concat(chunks))
}

const mtimeSec = (file) => Math.floor(fs.statSync(file).mtimeMs / 1000)

function indexStat(file) {
  const stat = fs.statSync(file, { bigint: true })
  const seconds = (value) => Number(value / 1_000_000_000n)
  const nanoseconds = (value) => Number(value % 1_000_000_000n)
  const unsigned32 = (value) => Number(BigInt.asUintN(32, value))
  return {
    ctimeSec: seconds(stat.ctimeNs),
    ctimeNsec: nanoseconds(stat.ctimeNs),
    mtimeSec: seconds(stat.mtimeNs),
    mtimeNsec: nanoseconds(stat.mtimeNs),
    dev: unsigned32(stat.dev),
    ino: unsigned32(stat.ino),
    uid: unsigned32(stat.uid),
    gid: unsigned32(stat.gid),
    size: Number(stat.size),
  }
}

/** A repository the fixture's own `.git` describes, with one committed tree. */
function gitRepo(root) {
  const gitDir = path.join(root, ".git")
  fs.mkdirSync(path.join(gitDir, "refs", "heads"), { recursive: true })
  fs.mkdirSync(path.join(gitDir, "objects"), { recursive: true })
  write(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n")
  const commit = (treeOid, parent = null, committerTime = 1700000000) => {
    const parents = Array.isArray(parent) ? parent : parent ? [parent] : []
    const body = Buffer.from(
      `tree ${treeOid}\n${parents.map((oid) => `parent ${oid}\n`).join("")}author Fixture <fixture@example.test> ${committerTime} +0000\ncommitter Fixture <fixture@example.test> ${committerTime} +0000\n\nfixture commit\n`,
    )
    const oid = gitObject(gitDir, "commit", body)
    write(path.join(gitDir, "refs", "heads", "main"), `${oid}\n`)
    return oid
  }
  return { gitDir, commit }
}

function leftOnlyDeletionFixture(name, { filePresent = true, endpointTimeSec = Math.floor(Date.now() / 1000) - 30 } = {}) {
  const root = fixture(name)
  const source = path.join(root, "src", "left-only.js")
  write(source, "export const leftOnly = true\n")
  const repo = gitRepo(root)
  const stablePaths = ["docs/guide.md", "src/app.js"]
  const stableBlobs = Object.fromEntries(stablePaths.map((relative) => [
    relative,
    gitBlob(repo.gitDir, fs.readFileSync(path.join(root, relative))),
  ]))
  const base = repo.commit(gitTree(repo.gitDir, stableBlobs), null, endpointTimeSec === null ? 1700000000 : endpointTimeSec - 20)
  const sourceBlob = gitBlob(repo.gitDir, fs.readFileSync(source))
  const left = repo.commit(
    gitTree(repo.gitDir, { ...stableBlobs, "src/left-only.js": sourceBlob }),
    base,
    endpointTimeSec === null ? 1700000010 : endpointTimeSec - 10,
  )
  const right = repo.commit(gitTree(repo.gitDir, stableBlobs), base, endpointTimeSec)
  write(path.join(repo.gitDir, "refs", "heads", "left"), `${left}\n`)
  write(path.join(repo.gitDir, "refs", "heads", "right"), `${right}\n`)
  gitIndex(repo.gitDir, stablePaths.map((relative) => ({
    path: relative,
    oid: stableBlobs[relative],
    size: fs.statSync(path.join(root, relative)).size,
    mtimeSec: mtimeSec(path.join(root, relative)),
  })))
  if (!filePresent) fs.rmSync(source)
  const logPath = freshLog(root, "artifacts/temp/test-run.log", "ok 1 test\n")
  return { root, source, logPath, endpointMtimeMs: endpointTimeSec === null ? null : endpointTimeSec * 1000 }
}

/** A small v2 pack with a blob, its tree, and a commit; no git process is used. */
function packedGitRepo(root, fileContents = "tracked\n") {
  const gitDir = path.join(root, ".git")
  fs.mkdirSync(path.join(gitDir, "refs", "heads"), { recursive: true })
  fs.mkdirSync(path.join(gitDir, "objects", "pack"), { recursive: true })
  write(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n")

  const object = (type, body) => {
    const header = Buffer.from(`${type} ${body.length}\u0000`, "utf8")
    return { type, body, oid: createHash("sha1").update(header).update(body).digest("hex") }
  }
  const blob = object("blob", Buffer.from(fileContents))
  const tree = object("tree", Buffer.concat([
    Buffer.from("100644 tracked.js\u0000", "utf8"),
    Buffer.from(blob.oid, "hex"),
  ]))
  const commit = object("commit", Buffer.from(
    `tree ${tree.oid}\nauthor Fixture <fixture@example.test> 1700000000 +0000\ncommitter Fixture <fixture@example.test> 1700000000 +0000\n\npacked fixture\n`,
  ))
  const objects = [blob, tree, commit]
  const entries = []
  let offset = 12
  for (const entry of objects) {
    let size = entry.body.length
    const packType = { commit: 1, tree: 2, blob: 3, tag: 4 }[entry.type]
    let first = (packType << 4) | (size & 0x0f)
    size = Math.floor(size / 16)
    if (size > 0) first |= 0x80
    const header = [first]
    while (size > 0) {
      let byte = size & 0x7f
      size = Math.floor(size / 128)
      if (size > 0) byte |= 0x80
      header.push(byte)
    }
    const packed = Buffer.concat([Buffer.from(header), zlib.deflateSync(entry.body)])
    entries.push({ ...entry, offset, packed })
    offset += packed.length
  }

  const packHeader = Buffer.alloc(12)
  packHeader.write("PACK", 0, "latin1")
  packHeader.writeUInt32BE(2, 4)
  packHeader.writeUInt32BE(entries.length, 8)
  const packBody = Buffer.concat([packHeader, ...entries.map((entry) => entry.packed)])
  const packChecksum = createHash("sha1").update(packBody).digest()
  const packFile = path.join(gitDir, "objects", "pack", "pack-fixture.pack")
  write(packFile, Buffer.concat([packBody, packChecksum]))

  const sorted = [...entries].sort((left, right) => (left.oid < right.oid ? -1 : left.oid > right.oid ? 1 : 0))
  const indexHeader = Buffer.alloc(8)
  indexHeader.writeUInt32BE(0xff744f63, 0)
  indexHeader.writeUInt32BE(2, 4)
  const fanout = Buffer.alloc(256 * 4)
  let cumulative = 0
  for (let bucket = 0; bucket < 256; bucket += 1) {
    cumulative += sorted.filter((entry) => Number.parseInt(entry.oid.slice(0, 2), 16) === bucket).length
    fanout.writeUInt32BE(cumulative, bucket * 4)
  }
  const ids = Buffer.concat(sorted.map((entry) => Buffer.from(entry.oid, "hex")))
  const crcs = Buffer.alloc(sorted.length * 4)
  const offsets = Buffer.alloc(sorted.length * 4)
  sorted.forEach((entry, index) => offsets.writeUInt32BE(entry.offset, index * 4))
  const indexBody = Buffer.concat([indexHeader, fanout, ids, crcs, offsets, packChecksum])
  const indexChecksum = createHash("sha1").update(indexBody).digest()
  write(path.join(gitDir, "objects", "pack", "pack-fixture.idx"), Buffer.concat([indexBody, indexChecksum]))
  write(path.join(gitDir, "refs", "heads", "main"), `${commit.oid}\n`)

  const tracked = path.join(root, "tracked.js")
  write(tracked, fileContents)
  gitIndex(gitDir, [{
    path: "tracked.js",
    oid: blob.oid,
    size: Buffer.byteLength(fileContents),
    mtimeSec: mtimeSec(tracked),
  }])
  return { gitDir, packFile, tracked }
}

function codes(result) {
  return result.failures.map((failure) => failure.code)
}

test("docs missing fails: code changed with no docs path and no reason", async () => {
  await withFixture("docs-missing", {}, async (root) => {
    const result = await checks.checkDelivery({ root, changed: ["src/app.js"], input: { behaviour: "changed the app", check: CHECK, checkStatus: 0, checkLog: freshLog(root) } })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["docs-missing"])
    assert.match(result.failures[0].message, /no docs path/)
  })
})

test("unrelated docs fails: a declared docs path that did not change", async () => {
  await withFixture("unrelated-docs", {}, async (root) => {
    write(path.join(root, "docs", "other.md"), "# Other\n")
    const result = await checks.checkDelivery({
      root,
      changed: ["src/app.js", "docs/other.md"],
      input: { behaviour: "changed the app", docs: ["docs/guide.md"], check: CHECK, checkStatus: 0, checkLog: freshLog(root) },
    })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["docs-unchanged"])
  })
})

test("reason passes: a specific reason replaces the docs requirement", async () => {
  await withFixture("reason", {}, async (root) => {
    const result = await checks.checkDelivery({
      root,
      changed: ["src/app.js"],
      input: { behaviour: "internal refactor with unchanged behaviour", docsReason: "no behaviour or interface change; existing docs still describe it", check: CHECK, checkStatus: 0, checkLog: freshLog(root) },
    })
    assert.equal(result.ok, true)
    assert.deepEqual(result.failures, [])
  })
})

test("command failure fails: a declared nonzero exit status", async () => {
  await withFixture("command-failure", {}, async (root) => {
    const result = await checks.checkDelivery({
      root,
      changed: ["src/app.js", "docs/guide.md"],
      input: { behaviour: "changed the app", docs: ["docs/guide.md"], check: CHECK, checkStatus: 1 },
    })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["command-failed"])
    assert.equal(result.command.status, 1)
    assert.equal(result.command.observed, "declared")
  })
})

test("command unverified fails: a command with no declared status", async () => {
  await withFixture("command-unverified", {}, async (root) => {
    const result = await checks.checkDelivery({
      root,
      changed: ["src/app.js", "docs/guide.md"],
      input: { behaviour: "changed the app", docs: ["docs/guide.md"], check: CHECK },
    })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["command-unverified"])
    assert.equal(result.command, null)
    assert.match(result.failures[0].message, /does not execute commands/)
  })
})

// ---------------------------------------------------------------------------
// declared-status corroboration (card mx0rmljf)
// ---------------------------------------------------------------------------

test("a declared status without a log fails: an integer is not evidence", async () => {
  await withFixture("no-log", {}, async (root) => {
    const result = await checks.checkDelivery({
      root,
      changed: ["src/app.js", "docs/guide.md"],
      input: { behaviour: "changed the app", docs: ["docs/guide.md"], check: CHECK, checkStatus: 0 },
    })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["command-uncorroborated"])
    assert.equal(result.log, null)
    assert.equal(
      result.failures[0].message,
      "checkStatus 0 was declared without corroboration: save the command's output to a file and pass its project-relative path as checkLog — the file must exist, be non-empty, be at least as new as the newest change the command verifies, and be no older than 30 minutes, because a declared exit status alone is not evidence",
    )
  })
})

test("a fresh log passes and its path, size and digest come back", async () => {
  await withFixture("fresh-log", {}, async (root) => {
    const contents = "ok 32 tests\n"
    const logPath = freshLog(root, "check.log", contents)
    const first = await checks.checkDelivery({
      root,
      changed: ["src/app.js", "docs/guide.md"],
      input: { behaviour: "changed the app", docs: ["docs/guide.md"], check: CHECK, checkStatus: 0, checkLog: logPath },
    })
    assert.equal(first.ok, true)
    assert.deepEqual(codes(first), [])
    assert.equal(first.command.source, "argument")
    assert.equal(first.command.expected, null)
    assert.equal(first.log.path, "check.log")
    assert.equal(first.log.bytes, Buffer.byteLength(contents))
    assert.equal(first.log.sha256, createHash("sha256").update(contents).digest("hex"))
    assert.equal(first.log.freshSince.source, "changed")

    // The digest the first call returned is re-read by the next call as a pin.
    const pinned = await checks.checkDelivery({
      root,
      changed: ["src/app.js", "docs/guide.md"],
      input: { behaviour: "changed the app", docs: ["docs/guide.md"], check: CHECK, checkStatus: 0, checkLog: logPath, checkLogSha256: first.log.sha256 },
    })
    assert.equal(pinned.ok, true)
    assert.deepEqual(codes(pinned), [])
    assert.equal(pinned.log.sha256, first.log.sha256)
  })
})

test("a stale log fails: written before the newest change the command verifies", async () => {
  await withFixture("stale-log", {}, async (root) => {
    const logPath = freshLog(root)
    const old = new Date(Date.now() - 3600 * 1000)
    fs.utimesSync(path.join(root, logPath), old, old)
    const result = await checks.checkDelivery({
      root,
      changed: ["src/app.js", "docs/guide.md"],
      input: { behaviour: "changed the app", docs: ["docs/guide.md"], check: CHECK, checkStatus: 0, checkLog: logPath },
    })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["check-log-stale"])
    assert.equal(result.log, null)
    assert.match(result.failures[0].message, /was last written at .*before src\/app\.js was changed/)
  })
})

test("two turns: a log captured in the previous tool call passes", async () => {
  await withFixture("two-turn", {}, async (root) => {
    // Turn N: the command runs, its output is captured, the turn ends.
    const logPath = freshLog(root, "artifacts/temp/check-20261128.log", "ok 36 tests\n")
    // Turn N+1: the next and only call is delivery_check, some milliseconds later.
    await new Promise((resolve) => setTimeout(resolve, 25))
    const result = await checks.checkDelivery({
      root,
      changed: ["src/app.js", "docs/guide.md"],
      input: { behaviour: "changed the app", docs: ["docs/guide.md"], check: CHECK, checkStatus: 0, checkLog: logPath },
    })
    assert.equal(result.ok, true)
    assert.deepEqual(codes(result), [])
    assert.equal(result.log.freshSince.source, "changed")
  })
})

test("a log older than the age bound fails even with no verified change", async () => {
  await withFixture("age-bound", {}, async (root) => {
    const logPath = freshLog(root, "check.log", "ok\n")
    const old = new Date(Date.now() - 45 * 60 * 1000)
    fs.utimesSync(path.join(root, logPath), old, old)
    const result = await checks.checkDelivery({
      root,
      changed: ["docs/guide.md"],
      input: { behaviour: "documented the app", docs: ["docs/guide.md"], check: CHECK, checkStatus: 0, checkLog: logPath },
    })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["check-log-stale"])
    assert.match(result.failures[0].message, /older than the 30 minute bound/)
  })
})

test("docs written after the run do not invalidate the log", async () => {
  await withFixture("docs-after-run", {}, async (root) => {
    const logPath = freshLog(root)
    write(path.join(root, "docs", "guide.md"), "# Guide, updated after the run\n")
    const result = await checks.checkDelivery({
      root,
      changed: ["src/app.js", "docs/guide.md"],
      input: { behaviour: "changed the app", docs: ["docs/guide.md"], check: CHECK, checkStatus: 0, checkLog: logPath },
    })
    assert.equal(result.ok, true)
    assert.deepEqual(codes(result), [])
    assert.equal(result.log.freshSince.source, "changed")
  })
})

test("component-local artifacts written after the run do not invalidate the log", async () => {
  await withFixture("component-artifacts-after-run", {}, async (root) => {
    const logPath = freshLog(root)
    const artifact = path.join(root, "plugins", "widget", "artifacts", "temp", "delivery-check-response.json")
    write(artifact, "{}\n")
    const future = new Date(Date.now() + 1000)
    fs.utimesSync(artifact, future, future)
    const result = await checks.checkDelivery({
      root,
      changed: ["src/app.js", "docs/guide.md", "plugins/widget/artifacts/temp/delivery-check-response.json"],
      input: { behaviour: "changed the app", docs: ["docs/guide.md"], check: CHECK, checkStatus: 0, checkLog: logPath },
    })
    assert.equal(result.ok, true)
    assert.deepEqual(codes(result), [])
    assert.equal(result.log.freshSince.source, "changed")
  })
})

test("source files under a directory named artifacts still make the log stale", async () => {
  await withFixture("source-artifacts-after-run", {}, async (root) => {
    const source = path.join(root, "src", "artifacts", "x.ts")
    write(source, "export const value = 0\n")
    const logPath = freshLog(root)
    write(source, "export const value = 1\n")
    const future = new Date(Date.now() + 1000)
    fs.utimesSync(source, future, future)
    const result = await checks.checkDelivery({
      root,
      changed: ["src/app.js", "docs/guide.md", "src/artifacts/x.ts"],
      input: { behaviour: "changed the app", docs: ["docs/guide.md"], check: CHECK, checkStatus: 0, checkLog: logPath },
    })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["check-log-stale"])
    assert.match(result.failures[0].message, /before src\/artifacts\/x\.ts was changed/)
  })
})

test("component source under src/artifacts is not a configured evidence area", async () => {
  await withFixture("component-source-artifacts-after-run", {}, async (root) => {
    const component = path.join(root, "plugins", "widget")
    const source = path.join(component, "src", "artifacts", "parser.ts")
    write(path.join(component, "src", "app.ts"), "export const app = 0\n")
    write(path.join(component, "docs", "guide.md"), "# Widget\n")
    write(source, "export const parsed = 0\n")
    const logPath = freshLog(root)
    write(source, "export const parsed = 1\n")
    const future = new Date(Date.now() + 1000)
    fs.utimesSync(source, future, future)
    const result = await checks.checkDelivery({
      root,
      changed: [
        "plugins/widget/src/app.ts",
        "plugins/widget/docs/guide.md",
        "plugins/widget/src/artifacts/parser.ts",
      ],
      input: {
        behaviour: "changed the widget parser",
        docs: ["plugins/widget/docs/guide.md"],
        check: CHECK,
        checkStatus: 0,
        checkLog: logPath,
        decisions: [],
      },
    })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["check-log-stale"])
    assert.match(result.failures[0].message, /before plugins\/widget\/src\/artifacts\/parser\.ts was changed/)
  })
})

test("a component artifacts link to src cannot exempt code or its freshness", async () => {
  const root = componentMemoryFixture("component-artifacts-linked-to-src")
  try {
    const widget = path.join(root, "plugins", "widget")
    const source = path.join(widget, "src", "parser.ts")
    const artifacts = path.join(widget, "artifacts")
    const logPath = freshLog(root, "artifacts/check.log")
    write(source, "export const parser = true\n")
    const future = new Date(Date.now() + 1000)
    fs.utimesSync(source, future, future)
    fs.symlinkSync(path.join(widget, "src"), artifacts, process.platform === "win32" ? "junction" : "dir")
    assert.equal(fs.lstatSync(artifacts).isSymbolicLink(), true, "fixture must link the configured evidence directory")

    const changed = ["plugins/widget/artifacts/parser.ts"]
    const unchecked = await checks.checkDelivery({
      root,
      changed: [],
      input: {
        behaviour: "changed a component source file through a linked artifacts path",
        docsReason: "the source-only change does not alter the documented interface",
        changed,
        decisions: [],
      },
    })
    assert.equal(unchecked.ok, false)
    assert.ok(codes(unchecked).includes("command-missing"), JSON.stringify(unchecked.failures))
    assert.equal(checks.isCode(changed[0], checks.loadConventions(root)), true)

    const checked = await checks.checkDelivery({
      root,
      changed: [],
      input: {
        behaviour: "changed a component source file through a linked artifacts path",
        docsReason: "the source-only change does not alter the documented interface",
        changed,
        check: CHECK,
        checkStatus: 0,
        checkLog: logPath,
        decisions: [],
        decisionsReason: "the fixture only proves which paths count as code",
      },
    })
    assert.equal(checked.ok, false)
    assert.deepEqual(codes(checked), ["check-log-stale"])
    assert.match(checked.failures[0].message, /before plugins\/widget\/artifacts\/parser\.ts was changed/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a component session path is resolved from its root before ancestor evidence exclusions", async () => {
  const parent = fixture("component-session-evidence-base")
  const widget = path.join(parent, "plugins", "widget")
  try {
    const source = path.join(widget, "src", "parser.ts")
    const artifacts = path.join(widget, "artifacts")
    write(source, "export const parser = true\n")
    const logPath = freshLog(widget, "check.log")
    const future = new Date(Date.now() + 1000)
    fs.utimesSync(source, future, future)
    fs.symlinkSync(path.join(widget, "src"), artifacts, process.platform === "win32" ? "junction" : "dir")
    assert.equal(fs.lstatSync(artifacts).isSymbolicLink(), true, "fixture must link the component evidence path")

    const unchecked = await checks.checkDelivery({
      root: widget,
      changed: ["artifacts/parser.ts"],
      input: {
        behaviour: "changed a parser through the component artifacts link",
        docsReason: "the source-only change does not alter the documented interface",
        decisions: [],
      },
    })
    assert.ok(codes(unchecked).includes("command-missing"), JSON.stringify(unchecked.failures))

    const checked = await checks.checkDelivery({
      root: widget,
      changed: ["artifacts/parser.ts"],
      input: {
        behaviour: "changed a parser through the component artifacts link",
        docsReason: "the source-only change does not alter the documented interface",
        check: CHECK,
        checkStatus: 0,
        checkLog: logPath,
        decisions: [],
      },
    })
    assert.equal(checked.ok, false)
    assert.deepEqual(codes(checked), ["check-log-stale"])
    assert.match(checked.failures[0].message, /before artifacts\/parser\.ts was changed/)
  } finally {
    fs.rmSync(parent, { recursive: true, force: true })
  }
})

test("returned JSON includes conventions and changeSource", async () => {
  await withFixture("response-json-shape", {}, async (root) => {
    const result = await checks.checkDelivery({
      root,
      changed: ["src/app.js", "docs/guide.md"],
      input: { behaviour: "changed the app", docs: ["docs/guide.md"], check: CHECK, checkStatus: 0, checkLog: freshLog(root) },
    })
    const returnedJson = JSON.parse(JSON.stringify(result))
    assert.ok(Object.hasOwn(returnedJson, "conventions"))
    assert.ok(Object.hasOwn(returnedJson, "changeSource"))
  })
})

test("a log whose digest does not match checkLogSha256 fails", async () => {
  await withFixture("hash-mismatch", {}, async (root) => {
    const logPath = freshLog(root, "check.log", "ok\n")
    const pinned = "0".repeat(64)
    const result = await checks.checkDelivery({
      root,
      changed: ["src/app.js", "docs/guide.md"],
      input: { behaviour: "changed the app", docs: ["docs/guide.md"], check: CHECK, checkStatus: 0, checkLog: logPath, checkLogSha256: pinned },
    })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["check-log-hash-mismatch"])
    assert.match(result.failures[0].message, /does not match checkLogSha256/)
    assert.match(result.failures[0].message, new RegExp(pinned))
    assert.equal(result.log, null)
  })
})

test("a command that differs from the recorded check fails and names the expected command", async () => {
  await withFixture("command-mismatch", { check: "npm test" }, async (root) => {
    const result = await checks.checkDelivery({
      root,
      changed: ["src/app.js", "docs/guide.md"],
      input: { behaviour: "changed the app", docs: ["docs/guide.md"], check: "npm run test:unit", checkStatus: 0, checkLog: freshLog(root) },
    })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["command-mismatch"])
    assert.match(result.failures[0].message, /the project records its check as `npm test`/)
    assert.match(result.failures[0].message, /declared `npm run test:unit`/)
    assert.equal(result.command.expected, "npm test")
  })
})

test("a repository with no manifest never invents a check from its files", async () => {
  const root = fs.mkdtempSync(path.join(scratchRoot, "delivery-check-no-manifest-"))
  try {
    // The exact signals that used to make detectCheck answer `pytest`, plus a
    // package.json script that used to make it answer `npm test`.
    write(path.join(root, "package.json"), `${JSON.stringify({ name: "sample", scripts: { test: "echo sample" } }, null, 2)}\n`)
    write(path.join(root, "tests", "sample.test.js"), "test('sample', () => {})\n")
    write(path.join(root, "pytest.ini"), "[pytest]\n")
    write(path.join(root, "src", "app.js"), "export const value = 1\n")
    write(path.join(root, "docs", "guide.md"), "# Guide\n")

    const conventions = checks.loadConventions(root)
    assert.equal(conventions.source, null)
    assert.equal(conventions.check, null)

    const result = await checks.checkDelivery({
      root,
      changed: ["src/app.js", "docs/guide.md"],
      input: { behaviour: "changed the app", docs: ["docs/guide.md"], check: "node --test tests/sample.test.js", checkStatus: 0, checkLog: freshLog(root) },
    })
    assert.equal(result.ok, true)
    assert.deepEqual(result.failures, [])
    assert.equal(result.command.source, "argument")
    assert.equal(result.command.expected, null)
    assert.ok(!codes(result).includes("command-mismatch"))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a recorded check needs no check argument and still needs a fresh log", async () => {
  await withFixture("recorded-check", { check: "npm test" }, async (root) => {
    const logPath = freshLog(root)
    const result = await checks.checkDelivery({
      root,
      changed: ["src/app.js", "docs/guide.md"],
      input: { behaviour: "changed the app", docs: ["docs/guide.md"], checkStatus: 0, checkLog: logPath },
    })
    assert.equal(result.ok, true)
    assert.equal(result.command.source, "project")
    assert.equal(result.command.text, "npm test")
    assert.equal(result.command.expected, "npm test")

    const bare = await checks.checkDelivery({
      root,
      changed: ["src/app.js", "docs/guide.md"],
      input: { behaviour: "changed the app", docs: ["docs/guide.md"], checkStatus: 0 },
    })
    assert.equal(bare.ok, false)
    assert.deepEqual(codes(bare), ["command-uncorroborated"])
  })
})

test("an empty log fails: it holds no output", async () => {
  await withFixture("empty-log", {}, async (root) => {
    const logPath = freshLog(root, "check.log", "")
    const result = await checks.checkDelivery({
      root,
      changed: ["src/app.js", "docs/guide.md"],
      input: { behaviour: "changed the app", docs: ["docs/guide.md"], check: CHECK, checkStatus: 0, checkLog: logPath },
    })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["check-log-empty"])
    assert.match(result.failures[0].message, /0 bytes/)
  })
})

test("a log outside the project fails: evidence stays auditable", async () => {
  await withFixture("log-outside", {}, async (root) => {
    const result = await checks.checkDelivery({
      root,
      changed: ["src/app.js", "docs/guide.md"],
      input: { behaviour: "changed the app", docs: ["docs/guide.md"], check: CHECK, checkStatus: 0, checkLog: "../outside.log" },
    })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["check-log-outside"])
    assert.match(result.failures[0].message, /outside the project/)
  })
})

test("a check log reached through a project symlink must resolve inside the project", async () => {
  await withFixture("log-linked-outside", {}, async (root) => {
    const outside = fs.mkdtempSync(path.join(scratchRoot, "delivery-check-log-target-"))
    try {
      const targetLog = freshLog(outside, "captured.log", "ok\n")
      const link = path.join(root, "artifacts", "linked")
      fs.mkdirSync(path.dirname(link), { recursive: true })
      fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir")
      const result = await checks.checkDelivery({
        root,
        changed: ["src/app.js", "docs/guide.md"],
        input: { behaviour: "changed the app", docs: ["docs/guide.md"], check: CHECK, checkStatus: 0, checkLog: "artifacts/linked/captured.log" },
      })
      assert.equal(fs.existsSync(path.join(outside, targetLog)), true)
      assert.equal(result.ok, false)
      assert.deepEqual(codes(result), ["check-log-outside"])
      assert.match(result.failures[0].message, /resolves outside the project/)
    } finally {
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })
})

test("absent decision fails: a declared decision with no memory claim", async () => {
  await withFixture("decision-absent", {}, async (root) => {
    write(path.join(root, "MEMORY.md"), "# Memory\n")
    const result = await checks.checkDelivery({
      root,
      changed: ["src/app.js", "docs/guide.md"],
      input: { behaviour: "changed the app", docs: ["docs/guide.md"], decisions: ["absent-note"], check: CHECK, checkStatus: 0, checkLog: freshLog(root) },
    })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["decision-missing"])
    assert.deepEqual(result.decisions, [{ id: "absent-note", state: "missing" }])
  })
})

// Owner, 2026-12-31 (card myb5wtm4-a-yp357v): declaring nothing used to pass, so a forgotten decision went unseen.
test("a code change with no declared decision needs a specific reason where memory notes are kept", async () => {
  const root = memoryFixture("decision-omitted")
  const plain = fixture("decision-no-memory")
  const component = componentMemoryFixture("decision-component")
  try {
    const check = (at, extra, changed = ["src/app.js", "docs/guide.md"]) => checks.checkDelivery({ root: at, changed,
      input: { behaviour: "changed the app", docs: ["docs/guide.md"], check: CHECK, checkStatus: 0, checkLog: freshLog(at), ...extra } })
    for (const extra of [{}, { decisions: [] }, { decisionsReason: "" }, { decisionsReason: "none" }, { decisionsReason: "Not needed here" }]) {
      const result = await check(root, extra)
      assert.deepEqual(codes(result), ["decision-undeclared"], JSON.stringify(extra))
      assert.match(result.failures[0].message, /src\/app\.js/)
      assert.match(result.failures[0].message, /decisionsReason/)
    }
    const reason = { decisionsReason: "Renames one local variable; nothing was decided or learned" }
    assert.equal((await check(root, reason)).ok, true)
    assert.equal((await check(root, { decisions: ["test-note"] })).ok, true)
    // A reason does not excuse a note that is not there.
    assert.deepEqual(codes(await check(root, { ...reason, decisions: ["absent-note"] })), ["decision-missing"])
    // Docs only, or a project without memory notes: nothing to ask.
    assert.equal((await check(root, {}, ["docs/guide.md"])).ok, true)
    assert.equal((await check(plain, {})).ok, true)
    // The component's own notes count as well.
    fs.rmSync(path.join(component, "MEMORY.md"))
    assert.deepEqual(codes(await check(component, { docsReason: "the guide still describes it" }, ["plugins/widget/src/app.js"])), ["decision-undeclared"])
  } finally {
    for (const at of [root, plain, component]) fs.rmSync(at, { recursive: true, force: true })
  }
})

// Owner, 2026-12-31 (card mycawaxj-k-2fkx2i): HANDOFF.md named a finished epic as the next action for four days.
test("a delivery for a card needs a main handoff that is updated, or a reason, and never points at finished work", async () => {
  const root = fixture("handoff")
  const plain = fixture("handoff-absent")
  const handoff = (text) => write(path.join(root, "HANDOFF.md"), text)
  const check = (extra, { at = root, changed = ["docs/guide.md"], doneCards = ["old-epic-1"] } = {}) => checks.checkDelivery({ root: at, changed, doneCards,
    input: { behaviour: "changed the guide", docs: ["docs/guide.md"], cards: ["new-card-1"], ...extra } })
  const reason = { handoffReason: "A wording fix in the guide; nothing to continue from" }
  const edited = { changed: ["docs/guide.md", "HANDOFF.md"] }
  try {
    handoff("# Handoff\n\n## Next action\n\nAsk the owner.\n\n## History\n\nold-epic-1 and new-card-1 are finished.\n")
    for (const extra of [{}, { handoffReason: "" }, { handoffReason: "not needed" }]) {
      const result = await check(extra)
      assert.deepEqual(codes(result), ["handoff-undeclared"], JSON.stringify(extra))
      assert.match(result.failures[0].message, /handoffReason/)
    }
    assert.equal((await check(reason)).ok, true)
    assert.equal((await check({}, edited)).ok, true)
    // Finished work as the next action fails, updated or not: a card that is Done, and the one being delivered.
    for (const id of ["old-epic-1", "new-card-1"]) {
      for (const heading of ["## Next action", "### Open items / next steps", "## NEXT", "## What's next?", "## What next"]) {
        handoff(`# Handoff\r\n\r\n${heading}\r\n\r\nContinue \`${id}\`.\r\n\r\n#### Detail\r\n\r\nMore.\r\n\r\n## History\r\n`)
        const result = await check(reason, edited)
        assert.deepEqual(codes(result), ["handoff-stale"], `${heading} ${id}`)
        assert.ok(result.failures[0].message.includes(id))
      }
    }
    // An open card, and an ID that only starts with a finished one, are fine.
    handoff("# Handoff\n\n## Next action\n\nContinue open-card-1 and old-epic-12.\n")
    assert.equal((await check(reason)).ok, true)
    // No card named, or no handoff in the project: nothing to ask.
    assert.equal((await check({ cards: [] })).ok, true)
    assert.equal((await check({}, { at: plain })).ok, true)
    // An unreadable handoff is a failure of its own.
    handoff("# Handoff\n\n## Next action\n\nAsk the owner.\n")
    const { checkHandoff } = await import("../src/planning/handoff.ts")
    assert.deepEqual(checkHandoff(root, { cards: ["c"], done: [], changed: ["HANDOFF.md"], reasonGiven: false, read: () => null }).map((f) => f.code), ["handoff-unreadable"])
    // A lower-case spelling in changed still counts.
    assert.equal((await check({ handoffReason: "A wording fix in the guide; nothing to continue from" }, { changed: ["docs/guide.md", "handoff.md"], cards: ["new-card-1"] })).ok, true)
  } finally {
    for (const at of [root, plain]) fs.rmSync(at, { recursive: true, force: true })
  }
})

test("a superseded, archived or merged note fails by its lifecycle state even though its file, index row and hash are intact", async () => {
  const root = memoryFixture("decision-superseded")
  try {
    for (const state of ["superseded", "archived", "merged"]) {
      write(path.join(root, "docs", "memory", "lifecycle.json"), `${JSON.stringify({ notes: { "test-note": { state } } })}\n`)
      const result = await checks.checkDelivery({
        root,
        changed: ["src/app.js", "docs/guide.md"],
        input: { behaviour: "changed the app", docs: ["docs/guide.md"], decisions: ["test-note"], check: CHECK, checkStatus: 0, checkLog: freshLog(root) },
      })
      assert.equal(result.ok, false)
      assert.deepEqual(codes(result), [`decision-${state}`])
      assert.deepEqual(result.decisions, [{ id: "test-note", state }])
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("present decision passes: note, index and provenance agree", async () => {
  const root = memoryFixture("decision-present")
  try {
    const result = await checks.checkDelivery({
      root,
      changed: ["src/app.js", "docs/guide.md"],
      input: { behaviour: "changed the app", docs: ["docs/guide.md"], decisions: ["test-note"], check: CHECK, checkStatus: 0, checkLog: freshLog(root) },
    })
    assert.equal(result.ok, true)
    assert.deepEqual(codes(result), [])
    assert.deepEqual(result.decisions, [{ id: "test-note", state: "active" }])
    assert.deepEqual(result.decisionResolution, [{ id: "test-note", state: "active", root: ".", searched: ["."] }])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

// A root-level delivery keeps its single-root behaviour: the note is read from
// the session directory's memory root and no component root is consulted.
test("a component delivery finds a reviewed note in its own memory root and names that root", async () => {
  const root = componentMemoryFixture("decision-component")
  try {
    const delivery = componentDelivery(root)
    const result = await checks.checkDelivery({ root, changed: delivery.changed, input: delivery.input })
    assert.equal(result.ok, true)
    assert.deepEqual(codes(result), [])
    assert.deepEqual(result.decisions, [{ id: "component-note", state: "active" }])
    assert.deepEqual(result.decisionResolution, [{ id: "component-note", state: "active", root: "plugins/widget", searched: [".", "plugins/widget"] }])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("negative control: a note in a different component never satisfies this delivery", async () => {
  const root = componentMemoryFixture("decision-other-component", { component: "other" })
  try {
    const note = path.join(root, "plugins", "other", "docs", "memory", "component-note.md")
    assert.equal(fs.existsSync(note), true, "the control note must really exist in the other component")
    // The changed component has a real memory root of its own; the note is not there.
    write(path.join(root, "plugins", "widget", "MEMORY.md"), "# Widget memory\n\n## Notes\n\nNo notes.\n")
    const delivery = componentDelivery(root)
    const result = await checks.checkDelivery({ root, changed: delivery.changed, input: delivery.input })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["decision-missing"])
    assert.deepEqual(result.decisions, [{ id: "component-note", state: "missing" }])
    assert.deepEqual(result.decisionResolution, [{ id: "component-note", state: "missing", root: null, searched: [".", "plugins/widget"] }])
    const failure = result.failures[0]
    assert.match(failure.message, /no note in any memory root searched/)
    assert.match(failure.message, /docs\/memory\/component-note\.md/)
    assert.match(failure.message, /plugins\/widget\/docs\/memory\/component-note\.md/)
    assert.equal(failure.message.includes("plugins/other"), false, "the other component must not be named as a searched root")
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("docs and memory candidates cannot follow a sibling-component junction", async () => {
  const root = componentMemoryFixture("decision-sibling-junction")
  try {
    const widget = path.join(root, "plugins", "widget")
    const other = path.join(root, "plugins", "other")
    const siblingDocs = path.join(other, "docs")
    const siblingMemory = path.join(siblingDocs, "memory")
    const note = "# Component decision\n\nA reviewed component decision.\n"
    write(path.join(siblingDocs, "guide.md"), "# Other component guide\n")
    write(path.join(siblingMemory, "component-note.md"), note)
    write(
      path.join(siblingMemory, "provenance.json"),
      `${JSON.stringify({ notes: { "component-note": { note_sha256: createHash("sha256").update(note).digest("hex"), origin: "user-instruction" } } }, null, 2)}\n`,
    )

    const linkType = process.platform === "win32" ? "junction" : "dir"
    fs.symlinkSync(siblingDocs, path.join(widget, "docs", "sibling"), linkType)
    fs.rmSync(path.join(widget, "docs", "memory"), { recursive: true, force: true })
    fs.symlinkSync(siblingMemory, path.join(widget, "docs", "memory"), linkType)

    const delivery = componentDelivery(root)
    const linkedGuide = "plugins/widget/docs/sibling/guide.md"
    delivery.changed[1] = linkedGuide
    delivery.input.docs = [linkedGuide]
    const result = await checks.checkDelivery({ root, changed: delivery.changed, input: delivery.input })

    assert.equal(result.ok, false)
    assert.ok(codes(result).includes("docs-outside"), JSON.stringify(result.failures))
    assert.deepEqual(result.decisions, [{ id: "component-note", state: "missing" }])
    assert.deepEqual(result.decisionResolution, [
      { id: "component-note", state: "missing", root: null, searched: [".", "plugins/widget"] },
    ])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("changed child through a sibling docs junction does not cover the declared docs directory", async () => {
  const root = componentMemoryFixture("docs-child-sibling-junction")
  try {
    const widget = path.join(root, "plugins", "widget")
    const otherDocs = path.join(root, "plugins", "other", "docs")
    write(path.join(otherDocs, "guide.md"), "# Other component guide\n")
    fs.symlinkSync(otherDocs, path.join(widget, "docs", "sibling"), process.platform === "win32" ? "junction" : "dir")

    const delivery = componentDelivery(root)
    const linkedGuide = "plugins/widget/docs/sibling/guide.md"
    delivery.changed[1] = linkedGuide
    delivery.input.docs = ["plugins/widget/docs"]
    const result = await checks.checkDelivery({ root, changed: delivery.changed, input: delivery.input })

    assert.ok(codes(result).includes("docs-unchanged"), JSON.stringify(result.failures))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a linked changed path selects memory by its resolved component, not its spelling", async () => {
  const root = fixture("memory-linked-changed-path")
  try {
    componentMemoryAt(root, { component: "widget", id: "widget-note" })
    componentMemoryAt(root, { component: "other", id: "other-note" })
    const widget = path.join(root, "plugins", "widget")
    const otherDocs = path.join(root, "plugins", "other", "docs")
    write(path.join(otherDocs, "guide.md"), "# Other component guide\n")
    fs.symlinkSync(otherDocs, path.join(widget, "docs", "sibling"), process.platform === "win32" ? "junction" : "dir")

    const result = await checks.checkDelivery({
      root,
      changed: ["plugins/widget/docs/sibling/guide.md"],
      input: { behaviour: "verified the linked guide", decisions: ["other-note"] },
    })

    assert.deepEqual(result.decisionResolution, [
      { id: "other-note", state: "active", root: "plugins/other", searched: [".", "plugins/other"] },
    ])
    assert.equal(result.decisionResolution.some((entry) => entry.root === "plugins/widget"), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a deleted child under a real docs directory still covers the declared directory", async () => {
  const root = componentMemoryFixture("docs-deleted-child-in-directory")
  try {
    const delivery = componentDelivery(root)
    const deleted = "plugins/widget/docs/deleted-guide.md"
    write(path.join(root, deleted), "# Deleted guide\n")
    fs.rmSync(path.join(root, deleted))
    delivery.changed[1] = deleted
    delivery.input.docs = ["plugins/widget/docs"]
    const result = await checks.checkDelivery({ root, changed: delivery.changed, input: delivery.input })

    assert.equal(result.ok, true, JSON.stringify(result.failures))
    assert.ok(!codes(result).includes("docs-unchanged"))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a missing docs leaf is checked through its existing parents", async () => {
  const root = componentMemoryFixture("docs-deleted-leaf")
  try {
    const delivery = componentDelivery(root)
    const missing = "plugins/widget/docs/deleted-guide.md"
    delivery.changed[1] = missing
    delivery.input.docs = [missing]
    const result = await checks.checkDelivery({ root, changed: delivery.changed, input: delivery.input })
    assert.equal(result.ok, false)
    assert.ok(codes(result).includes("docs-path-missing"), JSON.stringify(result.failures))
    assert.ok(!codes(result).includes("docs-outside"), "a deleted leaf under an owned parent is not an escape")
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a deleted docs leaf under an external linked parent is still outside its owner", async () => {
  const root = componentMemoryFixture("docs-deleted-linked-leaf")
  try {
    const widget = path.join(root, "plugins", "widget")
    const otherDocs = path.join(root, "plugins", "other", "docs")
    fs.mkdirSync(otherDocs, { recursive: true })
    fs.symlinkSync(otherDocs, path.join(widget, "docs", "linked"), process.platform === "win32" ? "junction" : "dir")
    const delivery = componentDelivery(root)
    const linkedMissing = "plugins/widget/docs/linked/deleted-guide.md"
    delivery.changed[1] = linkedMissing
    delivery.input.docs = [linkedMissing]
    const result = await checks.checkDelivery({ root, changed: delivery.changed, input: delivery.input })
    assert.equal(result.ok, false)
    assert.ok(codes(result).includes("docs-outside"), JSON.stringify(result.failures))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a note found in the component but lacking provenance still fails", async () => {
  const root = componentMemoryFixture("decision-unclaimed-component", { claimed: false })
  try {
    const delivery = componentDelivery(root)
    const result = await checks.checkDelivery({ root, changed: delivery.changed, input: delivery.input })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["decision-unclaimed"])
    assert.deepEqual(result.decisionResolution, [{ id: "component-note", state: "unclaimed", root: "plugins/widget", searched: [".", "plugins/widget"] }])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a found but unclaimed root note is not replaced by an active component note", async () => {
  const root = componentMemoryFixture("decision-unclaimed-root")
  try {
    const note = "# Root note\n\nNo provenance claim.\n"
    write(path.join(root, "docs", "memory", "component-note.md"), note)
    write(path.join(root, "MEMORY.md"), "# Root memory\n\n## Notes\n\n- [Component note](docs/memory/component-note.md)\n")
    const delivery = componentDelivery(root)
    const result = await checks.checkDelivery({ root, changed: delivery.changed, input: delivery.input })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["decision-unclaimed"])
    assert.deepEqual(result.decisionResolution, [{ id: "component-note", state: "unclaimed", root: ".", searched: ["."] }])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("hand-edited note fails: the note no longer matches its provenance hash", async () => {
  const root = memoryFixture("decision-edited")
  try {
    fs.appendFileSync(path.join(root, "docs", "memory", "test-note.md"), "\nA hand edit outside the writer.\n")
    const result = await checks.checkDelivery({
      root,
      changed: ["src/app.js", "docs/guide.md"],
      input: { behaviour: "changed the app", docs: ["docs/guide.md"], decisions: ["test-note"], check: CHECK, checkStatus: 0, checkLog: freshLog(root) },
    })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["decision-edited"])
    assert.deepEqual(result.decisions, [{ id: "test-note", state: "edited" }])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// changed paths from git and from an explicit input (card mx2na0d0)
//
// The integrator that commits another session's work has none of that work in
// its own session list, so the changed paths have to come from somewhere else:
// an explicit `changed` input, or git's own staged and unstaged paths read
// in-process. The session's own paths are always kept.
// ---------------------------------------------------------------------------

/**
 * A component fixture with a hand-written repository:
 * - `plugins/widget/src/app.js` staged: the index holds new bytes, HEAD old bytes;
 * - `plugins/widget/src/dirty.js` unstaged: the index holds old bytes, disk new;
 * - `plugins/widget/docs/guide.md` clean: HEAD, index and disk agree.
 */
function gitComponentFixture(name) {
  const root = componentMemoryFixture(name)
  const widget = path.join(root, "plugins", "widget")
  const app = path.join(widget, "src", "app.js")
  const dirty = path.join(widget, "src", "dirty.js")
  const guide = path.join(widget, "docs", "guide.md")
  write(guide, "# widget guide\n")
  const repo = gitRepo(root)
  const headBlobs = {
    "plugins/widget/src/app.js": gitBlob(repo.gitDir, "export const widget = 0\n"),
    "plugins/widget/src/dirty.js": gitBlob(repo.gitDir, "export const dirty = 0\n"),
    "plugins/widget/docs/guide.md": gitBlob(repo.gitDir, fs.readFileSync(guide)),
  }
  repo.commit(gitTree(repo.gitDir, headBlobs))
  write(app, "export const widget = 1\n")
  write(dirty, "export const dirty = 1 // changed on disk after staging\n")
  gitIndex(repo.gitDir, [
    { path: "plugins/widget/src/app.js", oid: gitBlob(repo.gitDir, fs.readFileSync(app)), size: fs.statSync(app).size, mtimeSec: mtimeSec(app) },
    { path: "plugins/widget/src/dirty.js", oid: headBlobs["plugins/widget/src/dirty.js"], size: "export const dirty = 0\n".length, mtimeSec: 1700000000 },
    { path: "plugins/widget/docs/guide.md", oid: headBlobs["plugins/widget/docs/guide.md"], size: fs.statSync(guide).size, mtimeSec: mtimeSec(guide) },
  ])
  return { root, widget, app, dirty, guide }
}

function committerInput(root, extra = {}) {
  return {
    behaviour: "delivered another session's widget work",
    docsReason: "the guide is unchanged; the other session owns the docs update",
    decisions: ["component-note"],
    check: CHECK,
    checkStatus: 0,
    checkLog: freshLog(root, "artifacts/check.log"),
    ...extra,
  }
}

test("git paths are reported but checkout-wide staged and dirty work does not prove delivery ownership", async () => {
  const fixtureInfo = gitComponentFixture("changed-git-paths")
  try {
    const { root, dirty } = fixtureInfo
    const input = committerInput(root)
    const future = new Date(Date.now() + 60_000)
    fs.utimesSync(dirty, future, future)
    const result = await checks.checkDelivery({ root, changed: [], input })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["decision-missing"])
    assert.deepEqual(result.changeSource.session, [], "this session recorded no edits of its own")
    assert.equal(result.changeSource.git.available, true)
    assert.deepEqual(result.changeSource.git.staged, ["plugins/widget/src/app.js"])
    assert.deepEqual(result.changeSource.git.dirty, ["plugins/widget/src/dirty.js"])
    assert.deepEqual(result.changed, ["plugins/widget/src/app.js", "plugins/widget/src/dirty.js"])
    assert.deepEqual(result.changeSource.eligible, [])
    assert.deepEqual(result.decisionResolution, [{ id: "component-note", state: "missing", root: null, searched: ["."] }])
    assert.equal(codes(result).includes("docs-missing"), false)
    assert.ok(result.log, "checkout-wide git changes must not make the caller's fresh log stale")
    assert.match(result.notes[0], /^git paths from /)

    // A path explicitly attributed to this delivery can resolve the component
    // root, even while unrelated git-derived paths remain reportable.
    const owned = await checks.checkDelivery({
      root,
      changed: [],
      input: committerInput(root, { changed: ["plugins/widget/src/app.js"] }),
    })
    assert.equal(owned.ok, true, JSON.stringify(owned.failures))
    assert.deepEqual(owned.changeSource.eligible, ["plugins/widget/src/app.js"])
    assert.deepEqual(owned.decisionResolution, [
      { id: "component-note", state: "active", root: "plugins/widget", searched: [".", "plugins/widget"] },
    ])
  } finally {
    fs.rmSync(fixtureInfo.root, { recursive: true, force: true })
  }
})

test("a dirty git document cannot cover an explicitly owned code change", async () => {
  const fixtureInfo = gitComponentFixture("changed-git-doc-not-owned")
  try {
    const { root, guide } = fixtureInfo
    write(guide, "# A different session's guide edit\n")
    const result = await checks.checkDelivery({
      root,
      changed: [],
      input: {
        behaviour: "delivered the app change",
        changed: ["plugins/widget/src/app.js"],
        docs: ["plugins/widget/docs/guide.md"],
        check: CHECK,
        checkStatus: 0,
        checkLog: freshLog(root, "artifacts/check.log"),
      },
    })
    assert.equal(result.ok, false)
    assert.ok(result.changeSource.git.dirty.includes("plugins/widget/docs/guide.md"))
    assert.deepEqual(result.changeSource.eligible, ["plugins/widget/src/app.js"])
    assert.ok(codes(result).includes("docs-unchanged"))
  } finally {
    fs.rmSync(fixtureInfo.root, { recursive: true, force: true })
  }
})

test("an explicit changed input resolves the component root without any git repository", async () => {
  const root = componentMemoryFixture("changed-explicit")
  try {
    write(path.join(root, "plugins", "widget", "docs", "guide.md"), "# widget guide\n")
    const result = await checks.checkDelivery({ root, changed: [], input: committerInput(root, { changed: ["plugins/widget/src/app.js"] }) })
    assert.equal(result.ok, true, JSON.stringify(result.failures))
    assert.deepEqual(result.changeSource.explicit, ["plugins/widget/src/app.js"])
    assert.deepEqual(result.changeSource.session, [])
    assert.deepEqual(result.changed, ["plugins/widget/src/app.js"])
    assert.deepEqual(result.decisionResolution, [
      { id: "component-note", state: "active", root: "plugins/widget", searched: [".", "plugins/widget"] },
    ])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("relative traversal is resolved before component ownership is assigned", async () => {
  const root = componentMemoryFixture("changed-normalized-component")
  componentMemoryAt(root, { component: "real", id: "real-note", surface: "components" })
  try {
    const raw = "plugins/widget/../../components/real/src/app.js"
    const result = await checks.checkDelivery({
      root,
      changed: [],
      input: committerInput(root, { changed: [raw], decisions: ["real-note"] }),
    })
    assert.equal(result.ok, true, JSON.stringify(result.failures))
    assert.deepEqual(result.changeSource.explicit, ["components/real/src/app.js"])
    assert.deepEqual(result.changeSource.eligible, ["components/real/src/app.js"])
    assert.deepEqual(result.decisionResolution, [
      { id: "real-note", state: "active", root: "components/real", searched: [".", "components/real"] },
    ])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a path escaping the project is reported but cannot qualify docs or component memory", async () => {
  const root = componentMemoryFixture("changed-outside-project")
  try {
    const result = await checks.checkDelivery({
      root,
      changed: [],
      input: committerInput(root, { changed: ["../plugins/widget/src/app.js"] }),
    })
    assert.equal(result.ok, false)
    assert.deepEqual(result.changeSource.eligible, [])
    assert.deepEqual(result.decisionResolution, [
      { id: "component-note", state: "missing", root: null, searched: ["."] },
    ])
    assert.equal(codes(result).includes("docs-missing"), false)
    assert.ok(path.isAbsolute(result.changed[0]))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("the union keeps the session's own paths beside the explicit and git paths", async () => {
  const fixtureInfo = gitComponentFixture("changed-union")
  try {
    const { root } = fixtureInfo
    const explicit = ["plugins/widget/docs/extra.md"]
    const result = await checks.checkDelivery({
      root,
      changed: ["src/app.js"],
      input: committerInput(root, { changed: explicit }),
    })
    assert.equal(result.ok, true, JSON.stringify(result.failures))
    assert.deepEqual(result.changeSource.session, ["src/app.js"], "the session's own path is never dropped")
    assert.deepEqual(result.changeSource.explicit, explicit)
    assert.deepEqual(result.changeSource.git.staged, ["plugins/widget/src/app.js"])
    assert.deepEqual(result.changed, [
      "src/app.js",
      "plugins/widget/docs/extra.md",
      "plugins/widget/src/app.js",
      "plugins/widget/src/dirty.js",
    ])
    assert.deepEqual(result.decisionResolution, [
      { id: "component-note", state: "active", root: "plugins/widget", searched: [".", "plugins/widget"] },
    ])
  } finally {
    fs.rmSync(fixtureInfo.root, { recursive: true, force: true })
  }
})

test("no git repository degrades cleanly and the explicit paths still resolve", async () => {
  // A broken .git pointer hides the enclosing repository while keeping scratch
  // inside this checkout's approved artifacts/temp root.
  const root = fs.mkdtempSync(path.join(scratchRoot, "delivery-check-no-git-"))
  try {
    write(path.join(root, ".git"), "not a gitdir pointer\n")
    write(
      path.join(root, ".opencode", "project.json"),
      `${JSON.stringify({ version: 1, docs: ["docs"], check: null, planning: "docs/planning", artifacts: "artifacts", memory: ".", subagents: false }, null, 2)}\n`,
    )
    componentMemoryAt(root)
    write(path.join(root, "artifacts", "check.log"), "ok 1 test\n")
    const direct = gitChanges(root)
    assert.equal(direct.available, false)
    assert.equal(direct.worktree, null)
    assert.match(direct.note, /no git repository above/)
    assert.deepEqual([direct.staged, direct.dirty, direct.range], [[], [], null])

    const result = await checks.checkDelivery({ root, changed: [], input: committerInput(root, { changed: ["plugins/widget/src/app.js"] }) })
    assert.equal(result.ok, true, JSON.stringify(result.failures))
    assert.equal(result.changeSource.git.available, false)
    assert.deepEqual(result.changed, ["plugins/widget/src/app.js"])
    assert.deepEqual(result.decisionResolution, [
      { id: "component-note", state: "active", root: "plugins/widget", searched: [".", "plugins/widget"] },
    ])
    assert.match(result.notes[0], /no git repository above/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a committed range names the paths that commit changed", async () => {
  const root = componentMemoryFixture("changed-range")
  try {
    const widget = path.join(root, "plugins", "widget")
    const app = path.join(widget, "src", "app.js")
    const guide = path.join(widget, "docs", "guide.md")
    write(guide, "# widget guide\n")
    write(app, "export const widget = 0\n")
    const repo = gitRepo(root)
    const oldBlob = gitBlob(repo.gitDir, fs.readFileSync(app))
    const guideBlob = gitBlob(repo.gitDir, fs.readFileSync(guide))
    repo.commit(gitTree(repo.gitDir, { "plugins/widget/src/app.js": oldBlob, "plugins/widget/docs/guide.md": guideBlob }))
    write(app, "export const widget = 1\n")
    const newBlob = gitBlob(repo.gitDir, fs.readFileSync(app))
    const baseline = fs.readFileSync(path.join(repo.gitDir, "refs", "heads", "main"), "utf8").trim()
    repo.commit(gitTree(repo.gitDir, { "plugins/widget/src/app.js": newBlob, "plugins/widget/docs/guide.md": guideBlob }), baseline)
    // Nothing staged and nothing dirty: the work is already committed.
    gitIndex(repo.gitDir, [
      { path: "plugins/widget/src/app.js", oid: newBlob, size: fs.statSync(app).size, mtimeSec: mtimeSec(app) },
      { path: "plugins/widget/docs/guide.md", oid: guideBlob, size: fs.statSync(guide).size, mtimeSec: mtimeSec(guide) },
    ])
    const head = fs.readFileSync(path.join(repo.gitDir, "refs", "heads", "main"), "utf8").trim()
    assert.notEqual(head, baseline, "the fixture must really have two commits")

    const result = await checks.checkDelivery({ root, changed: [], input: committerInput(root, { changedSince: "HEAD^..HEAD" }) })
    assert.equal(result.ok, true, JSON.stringify(result.failures))
    assert.deepEqual(result.changeSource.git.staged, [], "a committed change is neither staged nor dirty")
    assert.deepEqual(result.changeSource.git.dirty, [])
    assert.deepEqual(result.changeSource.git.range, ["plugins/widget/src/app.js"])
    assert.equal(result.changeSource.git.rangeArgument, "HEAD^..HEAD")
    assert.deepEqual(result.changed, ["plugins/widget/src/app.js"])
    assert.deepEqual(result.decisionResolution, [
      { id: "component-note", state: "active", root: "plugins/widget", searched: [".", "plugins/widget"] },
    ])

    const invalid = gitChanges(root, { range: "HEAD..missing-revision" })
    assert.equal(invalid.rangeArgument, "HEAD..missing-revision")
    assert.deepEqual(invalid.range, [])
    assert.match(invalid.rangeError, /endpoint could not be resolved/)
    assert.equal(invalid.partial, true)

    const rejected = await checks.checkDelivery({
      root,
      changed: [],
      input: committerInput(root, {
        changedSince: "HEAD..missing-revision",
        decisions: [],
      }),
    })
    assert.ok(codes(rejected).includes("git-range-unresolved"))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a committed deletion after the test log fails range freshness", async () => {
  const root = realGitFixture("delivery-check-deleted-source-range-")
  try {
    write(path.join(root, ".opencode", "project.json"), `${JSON.stringify({
      version: 1,
      docs: ["README.md", "docs"],
      planning: "docs/planning",
      artifacts: "artifacts",
      memory: ".",
      check: null,
    }, null, 2)}\n`)
    const source = path.join(root, "src", "deleted.js")
    write(source, "export const deleted = true\n")
    realGit(root, "init", "-q")
    realGit(root, "config", "user.name", "Fixture")
    realGit(root, "config", "user.email", "fixture@example.test")
    realGit(root, "config", "core.autocrlf", "false")
    realGit(root, "add", "-A")
    realGit(root, "commit", "-q", "-m", "baseline")
    const logPath = freshLog(root, "artifacts/temp/test-run.log", "ok 1 test\n")
    const older = new Date(Date.now() - 60_000)
    fs.utimesSync(path.join(root, logPath), older, older)

    fs.rmSync(source)
    realGit(root, "add", "-A")
    realGit(root, "commit", "-q", "-m", "delete source")
    const result = await checks.checkDelivery({
      root,
      changed: [],
      input: {
        behaviour: "deleted an internal source file",
        docsReason: "the deletion does not change the published interface",
        check: CHECK,
        checkStatus: 0,
        checkLog: logPath,
        changedSince: "HEAD^..HEAD",
        decisions: [],
      },
    })
    assert.ok(result.changeSource.git.range.includes("src/deleted.js"))
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["check-log-stale"])
    assert.match(result.failures[0].message, /src\/deleted\.js.*(?:deleted|removed).*(?:timestamp|commit|parent directory)/i)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a same-second committed deletion keeps the log stale when event order is ambiguous", async () => {
  const root = fixture("same-second-deletion-range")
  try {
    const source = path.join(root, "src", "deleted.js")
    write(source, "export const deleted = true\n")
    const repo = gitRepo(root)
    const second = Math.floor(Date.now() / 1000) - 5
    const oldBlob = gitBlob(repo.gitDir, fs.readFileSync(source))
    const baseline = repo.commit(gitTree(repo.gitDir, { "src/deleted.js": oldBlob }), null, second)

    const logPath = freshLog(root, "artifacts/temp/test-run.log", "ok 1 test in the same second\n")
    const logTimeMs = second * 1000 + 100
    fs.utimesSync(path.join(root, logPath), new Date(logTimeMs), new Date(logTimeMs))
    fs.rmSync(source)
    gitIndex(repo.gitDir, [])
    const deletionStageTimeMs = second * 1000 + 400
    fs.utimesSync(path.join(repo.gitDir, "index"), new Date(deletionStageTimeMs), new Date(deletionStageTimeMs))
    // A commit made at .700 is stored by Git as the whole second `second`.
    repo.commit(gitTree(repo.gitDir, {}), baseline, second)

    const result = await checks.checkDelivery({
      root,
      changed: [],
      input: {
        behaviour: "deleted an internal source file",
        docsReason: "the deletion does not change the published interface",
        check: CHECK,
        checkStatus: 0,
        checkLog: logPath,
        changedSince: "HEAD^..HEAD",
        decisions: [],
      },
    })
    assert.equal(result.changeSource.git.rangeDeletions[0]?.mtimeMs, second * 1000)
    // The filesystem can round the requested mtime; only its ordering within the commit second matters.
    const observedLogMtimeMs = fs.statSync(path.join(root, logPath)).mtimeMs
    assert.ok(observedLogMtimeMs > second * 1000 && observedLogMtimeMs < (second + 1) * 1000,
      "the log must be later than Git's timestamp but still within the same second")
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["check-log-stale"])
    assert.match(result.failures[0].message, /same second.*ambiguous/i)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a committed deletion passes range freshness when the log follows the deleting commit", async () => {
  const root = realGitFixture("delivery-check-deleted-source-fresh-range-")
  try {
    write(path.join(root, ".opencode", "project.json"), `${JSON.stringify({
      version: 1,
      docs: ["README.md", "docs"],
      planning: "docs/planning",
      artifacts: "artifacts",
      memory: ".",
      check: null,
    }, null, 2)}\n`)
    const source = path.join(root, "src", "deleted.js")
    write(source, "export const deleted = true\n")
    realGit(root, "init", "-q")
    realGit(root, "config", "user.name", "Fixture")
    realGit(root, "config", "user.email", "fixture@example.test")
    realGit(root, "config", "core.autocrlf", "false")
    realGit(root, "add", "-A")
    realGit(root, "commit", "-q", "-m", "baseline")

    fs.rmSync(source)
    realGit(root, "add", "-A")
    realGit(root, "commit", "-q", "-m", "delete source")
    const logPath = freshLog(root, "artifacts/temp/test-run.log", "ok 1 test after deletion\n")
    const deletion = gitChanges(root, { range: "HEAD^..HEAD" }).rangeDeletions?.[0]
    assert.equal(deletion?.path, "src/deleted.js")
    const logTimeMs = Math.max(Date.now(), (deletion?.mtimeMs ?? 0) + 1000)
    fs.utimesSync(path.join(root, logPath), new Date(logTimeMs), new Date(logTimeMs))
    const result = await checks.checkDelivery({
      root,
      changed: [],
      input: {
        behaviour: "deleted an internal source file",
        docsReason: "the deletion does not change the published interface",
        check: CHECK,
        checkStatus: 0,
        checkLog: logPath,
        changedSince: "HEAD^..HEAD",
        decisions: [],
      },
    })
    assert.deepEqual(result.changeSource.git.range, ["src/deleted.js"])
    assert.equal(result.changeSource.git.rangeDeletions[0]?.path, "src/deleted.js")
    assert.equal(Number.isFinite(result.changeSource.git.rangeDeletions[0]?.mtimeMs), true)
    assert.equal(result.ok, true, JSON.stringify(result.failures))
    assert.equal(result.log.freshSince.source, "range")
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a readable deleting commit does not make a pre-removal log fresh", async () => {
  const root = realGitFixture("delivery-check-cached-deletion-removed-after-log-")
  try {
    write(path.join(root, ".opencode", "project.json"), `${JSON.stringify({
      version: 1,
      docs: ["README.md", "docs"],
      planning: "docs/planning",
      artifacts: "artifacts",
      memory: ".",
      check: null,
    }, null, 2)}\n`)
    const source = path.join(root, "src", "deleted.js")
    write(source, "export const deleted = true\n")
    realGit(root, "init", "-q")
    realGit(root, "config", "user.name", "Fixture")
    realGit(root, "config", "user.email", "fixture@example.test")
    realGit(root, "config", "core.autocrlf", "false")
    realGit(root, "add", "-A")
    realGit(root, "commit", "-q", "-m", "baseline")

    realGit(root, "rm", "--cached", "src/deleted.js")
    const commitDate = new Date(Date.now() - 60_000).toISOString()
    realGitWithEnv(root, {
      GIT_AUTHOR_DATE: commitDate,
      GIT_COMMITTER_DATE: commitDate,
    }, "commit", "-q", "-m", "delete source from index")
    assert.equal(fs.statSync(source).isFile(), true, "git rm --cached must leave the worktree file")

    const deletion = gitChanges(root, { range: "HEAD^..HEAD" }).rangeDeletions?.[0]
    assert.equal(deletion?.path, "src/deleted.js")
    const logPath = freshLog(root, "artifacts/temp/test-run.log", "tests ran before leftover removal\n")
    const logTimeMs = Math.max(Date.now() - 5_000, (deletion?.mtimeMs ?? 0) + 1_000)
    fs.utimesSync(path.join(root, logPath), new Date(logTimeMs), new Date(logTimeMs))
    fs.rmSync(source)
    const parentMtimeMs = fs.statSync(path.dirname(source)).mtimeMs
    assert.ok(logTimeMs > (deletion?.mtimeMs ?? 0) + 1_000, "the log must follow the deleting commit boundary")
    assert.ok(parentMtimeMs > logTimeMs, "removing the leftover must update its parent after the log")

    const result = await checks.checkDelivery({
      root,
      changed: [],
      input: {
        behaviour: "deleted an internal source file",
        docsReason: "the deletion does not change the published interface",
        check: CHECK,
        checkStatus: 0,
        checkLog: logPath,
        changedSince: "HEAD^..HEAD",
        decisions: [],
      },
    })
    assert.ok(result.changeSource.git.range.includes("src/deleted.js"))
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["check-log-stale"])
    assert.match(result.failures[0].message, /parent directory.*(?:mtime|modified)|directory timestamp/i)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a committed deletion passes when the log follows both commit and parent-directory changes", async () => {
  const root = realGitFixture("delivery-check-deletion-log-after-parent-")
  try {
    write(path.join(root, ".opencode", "project.json"), `${JSON.stringify({
      version: 1,
      docs: ["README.md", "docs"],
      planning: "docs/planning",
      artifacts: "artifacts",
      memory: ".",
      check: null,
    }, null, 2)}\n`)
    const source = path.join(root, "src", "deleted.js")
    write(source, "export const deleted = true\n")
    realGit(root, "init", "-q")
    realGit(root, "config", "user.name", "Fixture")
    realGit(root, "config", "user.email", "fixture@example.test")
    realGit(root, "config", "core.autocrlf", "false")
    realGit(root, "add", "-A")
    realGit(root, "commit", "-q", "-m", "baseline")

    fs.rmSync(source)
    realGit(root, "add", "-A")
    const commitDate = new Date(Date.now() - 60_000).toISOString()
    realGitWithEnv(root, {
      GIT_AUTHOR_DATE: commitDate,
      GIT_COMMITTER_DATE: commitDate,
    }, "commit", "-q", "-m", "delete source")
    const deletion = gitChanges(root, { range: "HEAD^..HEAD" }).rangeDeletions?.[0]
    assert.equal(deletion?.path, "src/deleted.js")
    const parentMtimeMs = fs.statSync(path.dirname(source)).mtimeMs
    const logPath = freshLog(root, "artifacts/temp/test-run.log", "tests ran after deletion\n")
    const logTimeMs = Math.max(Date.now(), parentMtimeMs + 2_000, (deletion?.mtimeMs ?? 0) + 2_000)
    fs.utimesSync(path.join(root, logPath), new Date(logTimeMs), new Date(logTimeMs))
    assert.ok(logTimeMs > parentMtimeMs)
    assert.ok(logTimeMs > (deletion?.mtimeMs ?? 0) + 1_000)

    const result = await checks.checkDelivery({
      root,
      changed: [],
      input: {
        behaviour: "deleted an internal source file",
        docsReason: "the deletion does not change the published interface",
        check: CHECK,
        checkStatus: 0,
        checkLog: logPath,
        changedSince: "HEAD^..HEAD",
        decisions: [],
      },
    })
    assert.equal(result.ok, true, JSON.stringify(result.failures))
    assert.equal(result.log.freshSince.source, "range")
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("an unstatable parent directory fails deletion freshness with a clear reason", async () => {
  const root = realGitFixture("delivery-check-deletion-parent-unstatable-")
  try {
    write(path.join(root, ".opencode", "project.json"), `${JSON.stringify({
      version: 1,
      docs: ["README.md", "docs"],
      planning: "docs/planning",
      artifacts: "artifacts",
      memory: ".",
      check: null,
    }, null, 2)}\n`)
    const source = path.join(root, "src", "deleted.js")
    const parent = path.dirname(source)
    write(source, "export const deleted = true\n")
    realGit(root, "init", "-q")
    realGit(root, "config", "user.name", "Fixture")
    realGit(root, "config", "user.email", "fixture@example.test")
    realGit(root, "config", "core.autocrlf", "false")
    realGit(root, "add", "-A")
    realGit(root, "commit", "-q", "-m", "baseline")

    fs.rmSync(source)
    realGit(root, "add", "-A")
    const commitDate = new Date(Date.now() - 60_000).toISOString()
    realGitWithEnv(root, {
      GIT_AUTHOR_DATE: commitDate,
      GIT_COMMITTER_DATE: commitDate,
    }, "commit", "-q", "-m", "delete source")
    const logPath = freshLog(root, "artifacts/temp/test-run.log", "tests ran after deletion\n")
    const originalLstatSync = fs.lstatSync
    fs.lstatSync = function (file, ...args) {
      if (path.resolve(String(file)) === parent) {
        const error = new Error("fixture denied parent stat")
        error.code = "EACCES"
        throw error
      }
      return originalLstatSync.call(this, file, ...args)
    }
    let result
    try {
      result = await checks.checkDelivery({
        root,
        changed: [],
        input: {
          behaviour: "deleted an internal source file",
          docsReason: "the deletion does not change the published interface",
          check: CHECK,
          checkStatus: 0,
          checkLog: logPath,
          changedSince: "HEAD^..HEAD",
          decisions: [],
        },
      })
    } finally {
      fs.lstatSync = originalLstatSync
    }
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["check-log-stale"])
    assert.match(result.failures[0].message, /could not stat nearest existing parent src \(EACCES\)/i)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a committed deletion still present in the worktree fails range freshness and keeps the reminder", async () => {
  const root = realGitFixture("delivery-check-committed-deletion-present-")
  try {
    write(path.join(root, ".opencode", "project.json"), `${JSON.stringify({
      version: 1,
      docs: ["README.md", "docs"],
      planning: "docs/planning",
      artifacts: "artifacts",
      memory: ".",
      check: null,
    }, null, 2)}\n`)
    const source = path.join(root, "src", "deleted.js")
    write(source, "export const deleted = true\n")
    realGit(root, "init", "-q")
    realGit(root, "config", "user.name", "Fixture")
    realGit(root, "config", "user.email", "fixture@example.test")
    realGit(root, "config", "core.autocrlf", "false")
    realGit(root, "add", "-A")
    realGit(root, "commit", "-q", "-m", "baseline")
    const logPath = freshLog(root, "artifacts/temp/test-run.log", "ok 1 test before cached deletion\n")

    const fileTimeMs = Date.now() - 10_000
    fs.utimesSync(source, new Date(fileTimeMs), new Date(fileTimeMs))
    const logTimeMs = Date.now() - 5_000
    fs.utimesSync(path.join(root, logPath), new Date(logTimeMs), new Date(logTimeMs))
    realGit(root, "rm", "--cached", "src/deleted.js")
    realGit(root, "commit", "-q", "-m", "delete source from index")
    assert.equal(fs.statSync(source).isFile(), true)

    const result = await checks.checkDelivery({
      root,
      changed: [],
      input: {
        behaviour: "deleted an internal source file",
        docsReason: "the deletion does not change the published interface",
        check: CHECK,
        checkStatus: 0,
        checkLog: logPath,
        changedSince: "HEAD^..HEAD",
        decisions: [],
      },
    })
    assert.ok(result.changeSource.git.range.includes("src/deleted.js"))
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["check-log-stale"])
    assert.match(result.failures[0].message, /src\/deleted\.js.*deleted.*still present.*delete the leftover file.*(?:unstage|restore|revert)/i)
    const pending = checks.reminderPathsAfterCheck(["src/deleted.js"], result.ok)
    assert.deepEqual(pending, ["src/deleted.js"])
    assert.equal(checks.shouldBlockCommit(true, ["git commit -m delete"], pending), true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a deletion whose history search hits the read budget still fails freshness", async () => {
  const root = fixture("history-limited-range-deletion")
  try {
    const source = path.join(root, "src", "deleted.js")
    write(source, "export const deleted = true\n")
    const repo = gitRepo(root)
    const stablePaths = ["docs/guide.md", "src/app.js"]
    const stableBlobs = Object.fromEntries(stablePaths.map((relative) => [
      relative,
      gitBlob(repo.gitDir, fs.readFileSync(path.join(root, relative))),
    ]))
    const sourceBlob = gitBlob(repo.gitDir, fs.readFileSync(source))
    const nowSec = Math.floor(Date.now() / 1000) - 120
    const baseline = repo.commit(gitTree(repo.gitDir, { ...stableBlobs, "src/deleted.js": sourceBlob }), null, nowSec - 60)
    let endpoint = repo.commit(gitTree(repo.gitDir, stableBlobs), baseline, nowSec - 50)
    for (let index = 0; index < 48; index += 1) {
      endpoint = repo.commit(gitTree(repo.gitDir, stableBlobs), endpoint, nowSec - 49 + index)
    }
    write(path.join(repo.gitDir, "refs", "heads", "left"), `${baseline}\n`)
    write(path.join(repo.gitDir, "refs", "heads", "right"), `${endpoint}\n`)
    gitIndex(repo.gitDir, [])
    const fileTimeMs = Date.now() - 60_000
    fs.utimesSync(source, new Date(fileTimeMs), new Date(fileTimeMs))
    const logPath = freshLog(root, "artifacts/temp/test-run.log", "ok 1 test before bounded history search\n")
    const logTimeMs = Date.now() - 30_000
    fs.utimesSync(path.join(root, logPath), new Date(logTimeMs), new Date(logTimeMs))

    const result = await checks.checkDelivery({
      root,
      changed: [],
      git: { maxReadBytes: 2048 },
      input: {
        behaviour: "deleted an internal source file",
        docsReason: "the deletion does not change the published interface",
        check: CHECK,
        checkStatus: 0,
        checkLog: logPath,
        changedSince: "left..right",
        decisions: [],
      },
    })
    assert.ok(result.changeSource.git.range?.includes("src/deleted.js"), JSON.stringify({
      range: result.changeSource.git.range,
      partial: result.changeSource.git.partial,
      note: result.changeSource.git.note,
    }))
    assert.equal(result.changeSource.git.rangeError, null)
    assert.equal(result.changeSource.git.partial, true)
    assert.equal(result.ok, false)
    assert.ok(codes(result).includes("check-log-stale"), JSON.stringify(result.failures))
    assert.match(result.changeSource.git.note, /deletion commit ancestry|git read bytes exceed the 2048-byte total limit|loose git object is over its \d+-byte read limit/i)
    assert.match(result.failures.find((failure) => failure.code === "check-log-stale").message, /deletion time is unknown/i)
    assert.deepEqual(result.changeSource.git.rangeDeletions[0], { path: "src/deleted.js", mtimeMs: null })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a two-dot left-branch-only deletion with a leftover file fails freshness", async () => {
  const { root, source, logPath, endpointMtimeMs } = leftOnlyDeletionFixture("two-dot-left-only-deletion")
  try {
    const fileTimeMs = Date.now() - 60_000
    fs.utimesSync(source, new Date(fileTimeMs), new Date(fileTimeMs))
    const logTimeMs = Date.now() - 10_000
    fs.utimesSync(path.join(root, logPath), new Date(logTimeMs), new Date(logTimeMs))
    assert.ok(logTimeMs > endpointMtimeMs)

    const result = await checks.checkDelivery({
      root,
      changed: [],
      input: {
        behaviour: "deleted an internal source file",
        docsReason: "the deletion does not change the published interface",
        check: CHECK,
        checkStatus: 0,
        checkLog: logPath,
        changedSince: "left..right",
        decisions: [],
      },
    })
    assert.ok(result.changeSource.git.range.includes("src/left-only.js"))
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["check-log-stale"])
    assert.match(result.failures[0].message, /deletion time is unknown/i)
    assert.match(result.failures[0].message, /deletion time unknown: commit the deletion and pass a range whose deleting commit is readable, then rerun tests/i)
    assert.equal(result.changeSource.git.rangeDeletions[0]?.mtimeMs, null)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("an unknown deletion time fails freshness even if the file is absent and the log follows the endpoint", async () => {
  const { root, source, logPath, endpointMtimeMs } = leftOnlyDeletionFixture("two-dot-left-only-deletion-absent", {
    filePresent: false,
  })
  try {
    assert.equal(fs.existsSync(source), false)
    const logTimeMs = Math.max(Date.now(), endpointMtimeMs + 1)
    fs.utimesSync(path.join(root, logPath), new Date(logTimeMs), new Date(logTimeMs))

    const result = await checks.checkDelivery({
      root,
      changed: [],
      input: {
        behaviour: "deleted an internal source file",
        docsReason: "the deletion does not change the published interface",
        check: CHECK,
        checkStatus: 0,
        checkLog: logPath,
        changedSince: "left..right",
        decisions: [],
      },
    })
    assert.ok(result.changeSource.git.range.includes("src/left-only.js"))
    assert.equal(result.changeSource.git.rangeDeletions[0]?.mtimeMs, null)
    assert.equal(result.changeSource.git.rangeEndpointMtimeMs, endpointMtimeMs)
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["check-log-stale"])
    assert.match(result.failures[0].message, /deletion time unknown: commit the deletion and pass a range whose deleting commit is readable, then rerun tests/i)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a log written while an unknown-time deletion is present stays stale after the leftover file is removed", async () => {
  const { root, source, logPath, endpointMtimeMs } = leftOnlyDeletionFixture("two-dot-left-only-deletion-remove-after-run")
  try {
    const logTimeMs = Math.max(Date.now(), endpointMtimeMs + 2000)
    fs.utimesSync(path.join(root, logPath), new Date(logTimeMs), new Date(logTimeMs))
    const input = {
      behaviour: "deleted an internal source file",
      docsReason: "the deletion does not change the published interface",
      check: CHECK,
      checkStatus: 0,
      checkLog: logPath,
      changedSince: "left..right",
      decisions: [],
    }
    const whilePresent = await checks.checkDelivery({ root, changed: [], input })
    assert.equal(whilePresent.ok, false)
    assert.match(whilePresent.failures[0].message, /still present in the worktree/i)

    fs.rmSync(source)
    const afterRemoval = await checks.checkDelivery({ root, changed: [], input })
    assert.ok(afterRemoval.changeSource.git.range.includes("src/left-only.js"))
    assert.equal(afterRemoval.changeSource.git.rangeDeletions[0]?.mtimeMs, null)
    assert.equal(afterRemoval.ok, false)
    assert.deepEqual(codes(afterRemoval), ["check-log-stale"])
    assert.match(afterRemoval.failures[0].message, /deletion time unknown: commit the deletion and pass a range whose deleting commit is readable, then rerun tests/i)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("an unknown deletion time fails even within the endpoint commit second", async () => {
  const { root, logPath, endpointMtimeMs } = leftOnlyDeletionFixture("two-dot-left-only-deletion-old-log", {
    filePresent: false,
  })
  try {
    const logTimeMs = endpointMtimeMs + 999
    fs.utimesSync(path.join(root, logPath), new Date(logTimeMs), new Date(logTimeMs))
    const result = await checks.checkDelivery({
      root,
      changed: [],
      input: {
        behaviour: "deleted an internal source file",
        docsReason: "the deletion does not change the published interface",
        check: CHECK,
        checkStatus: 0,
        checkLog: logPath,
        changedSince: "left..right",
        decisions: [],
      },
    })
    assert.ok(result.changeSource.git.range.includes("src/left-only.js"))
    assert.equal(result.changeSource.git.rangeDeletions[0]?.mtimeMs, null)
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["check-log-stale"])
    assert.match(result.failures[0].message, /deletion time unknown: commit the deletion and pass a range whose deleting commit is readable, then rerun tests/i)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("an unknown deletion time fails when the endpoint timestamp is unavailable", async () => {
  const { root, logPath, endpointMtimeMs } = leftOnlyDeletionFixture("two-dot-left-only-deletion-unknown-endpoint", {
    filePresent: false,
    endpointTimeSec: null,
  })
  try {
    assert.equal(endpointMtimeMs, null)
    const logTimeMs = Date.now()
    fs.utimesSync(path.join(root, logPath), new Date(logTimeMs), new Date(logTimeMs))
    const result = await checks.checkDelivery({
      root,
      changed: [],
      input: {
        behaviour: "deleted an internal source file",
        docsReason: "the deletion does not change the published interface",
        check: CHECK,
        checkStatus: 0,
        checkLog: logPath,
        changedSince: "left..right",
        decisions: [],
      },
    })
    assert.ok(result.changeSource.git.range.includes("src/left-only.js"))
    assert.equal(result.changeSource.git.rangeDeletions[0]?.mtimeMs, null)
    assert.equal(result.changeSource.git.rangeEndpointMtimeMs, null)
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["check-log-stale"])
    assert.match(result.failures[0].message, /deletion time unknown: commit the deletion and pass a range whose deleting commit is readable, then rerun tests/i)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a staged source deletion passes freshness after a rerun so commit can proceed", async () => {
  const { root, logPath, stageTimeMs } = stagedDeletionFixture("delivery-check-staged-deletion-fresh-")
  try {
    const parentMtimeMs = fs.statSync(path.join(root, "src")).mtimeMs
    const logTimeMs = Math.max(stageTimeMs + 1, parentMtimeMs + 1)
    fs.utimesSync(path.join(root, logPath), new Date(logTimeMs), new Date(logTimeMs))
    const result = await checks.checkDelivery({
      root,
      changed: ["src/deleted.js"],
      input: {
        behaviour: "deleted an internal source file",
        docsReason: "the deletion does not change the published interface",
        check: CHECK,
        checkStatus: 0,
        checkLog: logPath,
        decisions: [],
      },
    })
    assert.ok(result.changeSource.git.staged.includes("src/deleted.js"))
    assert.equal(result.ok, true, JSON.stringify(result.failures))
    const pending = checks.reminderPathsAfterCheck(["src/deleted.js"], result.ok)
    assert.deepEqual(pending, [])
    assert.equal(checks.shouldBlockCommit(true, ["git commit -m delete"], pending), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a staged source deletion without a rerun remains stale", async () => {
  const { root, logPath, stageTimeMs } = stagedDeletionFixture("delivery-check-staged-deletion-stale-")
  try {
    const logTimeMs = stageTimeMs - 1
    fs.utimesSync(path.join(root, logPath), new Date(logTimeMs), new Date(logTimeMs))
    const result = await checks.checkDelivery({
      root,
      changed: ["src/deleted.js"],
      input: {
        behaviour: "deleted an internal source file",
        docsReason: "the deletion does not change the published interface",
        check: CHECK,
        checkStatus: 0,
        checkLog: logPath,
        decisions: [],
      },
    })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["check-log-stale"])
    assert.match(result.failures[0].message, /staged for deletion|parent directory/i)
    const pending = checks.reminderPathsAfterCheck(["src/deleted.js"], result.ok)
    assert.deepEqual(pending, ["src/deleted.js"])
    assert.equal(checks.shouldBlockCommit(true, ["git commit -m delete"], pending), true)
    assert.equal(checks.shouldBlockCommit(false, ["git commit -m delete"], pending), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a staged deletion still present in the worktree fails freshness and keeps the reminder", async () => {
  const root = realGitFixture("delivery-check-staged-deletion-present-")
  try {
    write(path.join(root, ".opencode", "project.json"), `${JSON.stringify({
      version: 1,
      docs: ["README.md", "docs"],
      planning: "docs/planning",
      artifacts: "artifacts",
      memory: ".",
      check: null,
    }, null, 2)}\n`)
    const source = path.join(root, "src", "deleted.js")
    write(source, "export const deleted = true\n")
    realGit(root, "init", "-q")
    realGit(root, "config", "user.name", "Fixture")
    realGit(root, "config", "user.email", "fixture@example.test")
    realGit(root, "config", "core.autocrlf", "false")
    realGit(root, "add", "-A")
    realGit(root, "commit", "-q", "-m", "baseline")
    const logPath = freshLog(root, "artifacts/temp/test-run.log", "ok 1 test before cached deletion\n")

    const fileTimeMs = Date.now() - 10_000
    fs.utimesSync(source, new Date(fileTimeMs), new Date(fileTimeMs))
    const logTimeMs = Date.now() - 5_000
    fs.utimesSync(path.join(root, logPath), new Date(logTimeMs), new Date(logTimeMs))
    realGit(root, "rm", "--cached", "src/deleted.js")
    const stageTimeMs = Date.now()
    fs.utimesSync(path.join(root, ".git", "index"), new Date(stageTimeMs), new Date(stageTimeMs))
    assert.ok(logTimeMs > fileTimeMs, "the old check would treat the file timestamp as fresh")
    assert.ok(stageTimeMs > logTimeMs, "the check log must predate the staged deletion")

    const result = await checks.checkDelivery({
      root,
      changed: ["src/deleted.js"],
      input: {
        behaviour: "staged a source deletion while leaving the file in the worktree",
        docsReason: "the deletion does not change the published interface",
        check: CHECK,
        checkStatus: 0,
        checkLog: logPath,
        decisions: [],
      },
    })
    assert.equal(fs.existsSync(source), true, "git rm --cached must leave the worktree file present")
    assert.ok(result.changeSource.git.stagedDeletions.includes("src/deleted.js"))
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["check-log-stale"])
    assert.match(result.failures[0].message, /staged for deletion but still present in the worktree; delete the file or unstage/i)
    const pending = checks.reminderPathsAfterCheck(["src/deleted.js"], result.ok)
    assert.deepEqual(pending, ["src/deleted.js"])
    assert.equal(checks.shouldBlockCommit(true, ["git commit -m delete"], pending), true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("an unstaged worktree deletion without a deleting commit time fails freshness clearly", async () => {
  const root = realGitFixture("delivery-check-deleted-source-worktree-")
  try {
    write(path.join(root, ".opencode", "project.json"), `${JSON.stringify({
      version: 1,
      docs: ["README.md", "docs"],
      planning: "docs/planning",
      artifacts: "artifacts",
      memory: ".",
      check: null,
    }, null, 2)}\n`)
    const source = path.join(root, "src", "worktree-deleted.js")
    write(source, "export const deleted = true\n")
    realGit(root, "init", "-q")
    realGit(root, "config", "user.name", "Fixture")
    realGit(root, "config", "user.email", "fixture@example.test")
    realGit(root, "config", "core.autocrlf", "false")
    realGit(root, "add", "-A")
    realGit(root, "commit", "-q", "-m", "baseline")

    fs.rmSync(source)
    const logPath = freshLog(root, "artifacts/temp/test-run.log", "ok 1 test after worktree deletion\n")
    const result = await checks.checkDelivery({
      root,
      changed: [],
      input: {
        behaviour: "deleted an internal source file in the worktree",
        docsReason: "the deletion does not change the published interface",
        changed: ["src/worktree-deleted.js"],
        check: CHECK,
        checkStatus: 0,
        checkLog: logPath,
        decisions: [],
      },
    })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["check-log-stale"])
    assert.match(result.failures[0].message, /src\/worktree-deleted\.js.*deleted.*no filesystem timestamp.*worktree deletions fail closed/i)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

/** A committed project in which this session wrote and removed a script that Git never recorded. */
function removedScratchFixture(prefix) {
  const root = realGitFixture(prefix)
  write(path.join(root, ".opencode", "project.json"), `${JSON.stringify({ version: 1, docs: ["README.md", "docs"], planning: "docs/planning", artifacts: "artifacts", memory: ".", check: null }, null, 2)}\n`)
  write(path.join(root, "src", "kept.js"), "export const kept = true\n")
  realGit(root, "init", "-q")
  realGit(root, "config", "user.name", "Fixture")
  realGit(root, "config", "user.email", "fixture@example.test")
  realGit(root, "config", "core.autocrlf", "false")
  realGit(root, "add", "-A")
  realGit(root, "commit", "-q", "-m", "baseline")
  const script = path.join(root, ".scratch", "deep", "probe.mjs")
  write(script, "console.log(1)\n")
  fs.rmSync(path.dirname(script), { recursive: true })
  const logPath = freshLog(root, "artifacts/temp/test-run.log", "ok 1 test\n")
  const at = (offsetMs) => {
    const time = new Date(fs.statSync(path.join(root, ".scratch")).mtimeMs + offsetMs)
    fs.utimesSync(path.join(root, logPath), time, time)
  }
  const check = (changed, input = {}) => checks.checkDelivery({
    root,
    changed,
    input: { behaviour: "used a helper script", docsReason: "the script was scratch and is gone", check: CHECK, checkStatus: 0, checkLog: logPath, decisions: [], ...input },
  })
  return { root, at, check }
}

test("a removed file Git never recorded passes when the log follows its folder's last change", async () => {
  const { root, at, check } = removedScratchFixture("delivery-check-removed-scratch-")
  try {
    at(1000)
    const passed = await check([".scratch/deep/probe.mjs"])
    assert.equal(passed.ok, true, JSON.stringify(passed.failures))
    // Built from mtimeMs as the check does: Node rounds `mtime`, so it can be 1 ms later.
    assert.deepEqual(passed.log.freshSince, { at: new Date(fs.statSync(path.join(root, ".scratch")).mtimeMs).toISOString(), source: "removed" })
    for (const offsetMs of [0, -1000]) {
      at(offsetMs)
      const stale = await check([".scratch/deep/probe.mjs"])
      assert.deepEqual(codes(stale), ["check-log-stale"], "the log may be older than the removal")
      assert.match(stale.failures[0].message, /probe\.mjs was removed from the worktree after the log was written/)
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a removal and an edit at the same moment both need a later log, in either order", async () => {
  const { root, at, check } = removedScratchFixture("delivery-check-removed-tie-")
  try {
    // Whole seconds, so both files hold exactly the same time.
    const moment = new Date(Math.floor(Date.now() / 1000) * 1000)
    fs.utimesSync(path.join(root, ".scratch"), moment, moment)
    fs.utimesSync(path.join(root, "src", "kept.js"), moment, moment)
    for (const paths of [["src/kept.js", ".scratch/deep/probe.mjs"], [".scratch/deep/probe.mjs", "src/kept.js"]]) {
      at(0)
      assert.deepEqual(codes(await check(paths)), ["check-log-stale"], paths.join(" then "))
      at(1000)
      const passed = await check(paths)
      assert.equal(passed.ok, true, JSON.stringify(passed.failures))
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a removed file is still refused when Git recorded it or Git cannot be read", async () => {
  const { root, at, check } = removedScratchFixture("delivery-check-removed-recorded-")
  try {
    fs.rmSync(path.join(root, "src", "kept.js"))
    at(5000)
    for (const name of ["src/kept.js", "src/KEPT.js"]) {
      const recorded = await check([name])
      assert.deepEqual(codes(recorded), ["check-log-stale"], name)
      assert.match(recorded.failures[0].message, /worktree deletions fail closed/)
    }
    fs.writeFileSync(path.join(root, ".git", "HEAD"), "ref: refs/heads/../broken\n")
    const unreadable = await check([".scratch/deep/probe.mjs"])
    assert.ok(codes(unreadable).includes("check-log-stale"), "without HEAD nothing says that Git never knew the file")
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("changedSince accepts a shortened commit id, loose or packed, and refuses one that fits nothing", async () => {
  const { root, at, check } = removedScratchFixture("delivery-check-short-id-")
  try {
    write(path.join(root, "src", "kept.js"), "export const kept = false\n")
    realGit(root, "commit", "-aqm", "second")
    const short = String(realGit(root, "rev-parse", "HEAD")).trim().slice(0, 8)
    for (const packed of [false, true]) {
      if (packed) realGit(root, "gc", "-q")
      at(5000)
      const result = await check([], { changedSince: short })
      assert.deepEqual(result.changeSource.git.range, ["src/kept.js"], packed ? "packed" : "loose")
      assert.equal(result.ok, true, JSON.stringify(result.failures))
      at(-5000)
      assert.deepEqual(codes(await check([], { changedSince: short })), ["check-log-stale"], "a log from before the change")
    }
    at(5000)
    const unknown = await check([], { changedSince: short.startsWith("0") ? "1234567" : "0123456" })
    assert.ok(codes(unknown).includes("git-range-unresolved"))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a slow disk costs the optional worktree scan, never the requested range or lookup", (t) => {
  const { root } = removedScratchFixture("delivery-check-slow-disk-")
  try {
    write(path.join(root, "src", "kept.js"), "export const kept = false\n")
    realGit(root, "commit", "-aqm", "second")
    write(path.join(root, "src", "kept.js"), "export const kept = 'changed again'\n")
    // Everything after the start seems to happen two seconds later.
    const slow = (options) => {
      const start = Date.now()
      let calls = 0
      const clock = t.mock.method(Date, "now", () => (calls++ === 0 ? start : start + 2000))
      try {
        return gitChanges(root, options)
      } finally {
        clock.mock.restore()
      }
    }
    const found = slow({ range: "HEAD", lookup: ["never.mjs", "src/kept.js"] })
    assert.equal(found.rangeError, null)
    assert.deepEqual(found.range, ["src/kept.js"])
    assert.deepEqual(found.unrecorded, ["never.mjs"])
    assert.deepEqual(found.dirty, [])
    assert.equal(found.partial, true)
    assert.equal(slow({}).available, false, "nothing depends on this answer, so it keeps the short limit")
    assert.notEqual(slow({ range: "HEAD", deadlineMs: 1000 }).rangeError, null, "a limit the caller sets holds")
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("delivery keeps requested range paths when the optional worktree scan is partial", async () => {
  const root = componentMemoryFixture("range-before-worktree-scan")
  try {
    const repo = gitRepo(root)
    const source = "plugins/widget/src/app.js"
    const guide = "plugins/widget/docs/guide.md"
    const extra = Object.create(null)
    const indexEntries = []
    for (let index = 0; index < 12; index += 1) {
      const relative = `plugins/widget/data/file-${String(index).padStart(2, "0")}.bin`
      const body = Buffer.alloc(8192, index + 1)
      write(path.join(root, relative), body)
      extra[relative] = gitBlob(repo.gitDir, body)
      indexEntries.push({ path: relative, oid: extra[relative], size: body.length, mtimeSec: 0 })
    }
    const oldApp = gitBlob(repo.gitDir, "export const value = 0\n")
    const newApp = gitBlob(repo.gitDir, "export const value = 1\n")
    const oldGuide = gitBlob(repo.gitDir, "# Old guide\n")
    const newGuide = gitBlob(repo.gitDir, "# Updated guide\n")
    write(path.join(root, source), "export const value = 0\n")
    write(path.join(root, guide), "# Old guide\n")
    const base = repo.commit(gitTree(repo.gitDir, { ...extra, [source]: oldApp, [guide]: oldGuide }))
    write(path.join(root, source), "export const value = 1\n")
    write(path.join(root, guide), "# Updated guide\n")
    repo.commit(gitTree(repo.gitDir, { ...extra, [source]: newApp, [guide]: newGuide }), base)
    indexEntries.push(
      { path: source, oid: newApp, size: Buffer.byteLength("export const value = 1\n"), mtimeSec: 0 },
      { path: guide, oid: newGuide, size: Buffer.byteLength("# Updated guide\n"), mtimeSec: 0 },
    )
    gitIndex(repo.gitDir, indexEntries)

    const input = committerInput(root, {
      changedSince: "HEAD^..HEAD",
      docs: [guide],
    })
    const result = await checks.checkDelivery({
      root,
      changed: [],
      git: { forceWorktreeCheck: true, maxReadBytes: 20_000 },
      input,
    })
    assert.equal(result.changeSource.git.partial, true, result.changeSource.git.note)
    assert.equal(result.changeSource.git.available, true, result.changeSource.git.note)
    assert.match(result.changeSource.git.note, /worktree path/, "the index and requested range must survive a later worktree read limit")
    assert.equal(result.changeSource.git.rangeError, null)
    assert.deepEqual(result.changeSource.git.range, [guide, source])
    assert.ok(result.changeSource.eligible.includes(source))
    assert.ok(result.changeSource.eligible.includes(guide))
    assert.equal(result.ok, true, JSON.stringify(result.failures))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("three-dot ranges compare the right side with the merge base", () => {
  const root = fs.mkdtempSync(path.join(scratchRoot, "delivery-check-three-dot-"))
  try {
    const file = path.join(root, "src", "branch.js")
    write(file, "base\n")
    const repo = gitRepo(root)
    const baseBlob = gitBlob(repo.gitDir, "base\n")
    const baseCommit = repo.commit(gitTree(repo.gitDir, { "src/branch.js": baseBlob }))

    const leftBlob = gitBlob(repo.gitDir, "left\n")
    const leftCommit = repo.commit(gitTree(repo.gitDir, { "src/branch.js": leftBlob }), baseCommit)
    write(path.join(repo.gitDir, "refs", "heads", "left"), `${leftCommit}\n`)

    const rightBlob = gitBlob(repo.gitDir, "right\n")
    const rightCommit = repo.commit(gitTree(repo.gitDir, { "src/branch.js": rightBlob }), baseCommit)
    write(path.join(repo.gitDir, "refs", "heads", "right"), `${rightCommit}\n`)
    gitIndex(repo.gitDir, [{ path: "src/branch.js", oid: rightBlob, size: 6, mtimeSec: 0 }])

    const result = gitChanges(root, { range: "left...right" })
    assert.equal(result.rangeError, null)
    assert.deepEqual(result.range, ["src/branch.js"])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a missing ancestor commit makes a three-dot range incomplete", () => {
  const root = fs.mkdtempSync(path.join(scratchRoot, "delivery-check-missing-ancestor-"))
  try {
    const repo = gitRepo(root)
    const baseBlob = gitBlob(repo.gitDir, "base\n")
    const rightBlob = gitBlob(repo.gitDir, "right\n")
    const baseTree = gitTree(repo.gitDir, { "src/base.js": baseBlob })
    const rightTree = gitTree(repo.gitDir, { "src/base.js": baseBlob, "src/right.js": rightBlob })
    const ancestor = repo.commit(baseTree)
    const missing = createHash("sha1").update("missing ancestor object").digest("hex")
    const left = repo.commit(baseTree, [ancestor, missing])
    const right = repo.commit(rightTree, ancestor)
    write(path.join(repo.gitDir, "refs", "heads", "left"), `${left}\n`)
    write(path.join(repo.gitDir, "refs", "heads", "right"), `${right}\n`)
    gitIndex(repo.gitDir, [])

    const result = gitChanges(root, { range: "left...right" })
    assert.deepEqual(result.range, [])
    assert.match(result.rangeError, /complete merge base/)
    assert.equal(result.partial, true)
    assert.match(result.note, /commit object .* could not be read/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("three-dot ranges select a maximal common ancestor instead of shortest combined distance", () => {
  const root = fs.mkdtempSync(path.join(scratchRoot, "delivery-check-asymmetric-merge-base-"))
  try {
    const repo = gitRepo(root)
    const aBlob = gitBlob(repo.gitDir, "ancestor\n")
    const bBlob = gitBlob(repo.gitDir, "merge-base\n")
    const rightBlob = gitBlob(repo.gitDir, "right-only\n")
    const treeA = gitTree(repo.gitDir, { "src/base.js": aBlob })
    const treeB = gitTree(repo.gitDir, { "src/base.js": bBlob })
    const treeRight = gitTree(repo.gitDir, { "src/base.js": bBlob, "src/right.js": rightBlob })

    const ancestor = repo.commit(treeA)
    const base = repo.commit(treeB, ancestor)
    const left2 = repo.commit(treeB, base)
    const left1 = repo.commit(treeB, left2)
    const left = repo.commit(treeB, [ancestor, left1])
    const right1 = repo.commit(treeB, base)
    const right = repo.commit(treeRight, [ancestor, right1])
    write(path.join(repo.gitDir, "refs", "heads", "left"), `${left}\n`)
    write(path.join(repo.gitDir, "refs", "heads", "right"), `${right}\n`)
    gitIndex(repo.gitDir, [])

    const result = gitChanges(root, { range: "left...right" })
    assert.equal(result.rangeError, null)
    assert.deepEqual(result.range, ["src/right.js"])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("octopus merge with the true merge base as its 17th parent selects that base", () => {
  const root = fs.mkdtempSync(path.join(scratchRoot, "delivery-check-octopus-17th-parent-"))
  try {
    const repo = gitRepo(root)
    const baseBlob = gitBlob(repo.gitDir, "base\n")
    const otherBlob = gitBlob(repo.gitDir, "other\n")
    const rightBlob = gitBlob(repo.gitDir, "right-only\n")
    const baseTree = gitTree(repo.gitDir, { "src/base.js": baseBlob })
    const rightTree = gitTree(repo.gitDir, { "src/base.js": baseBlob, "src/right.js": rightBlob })
    const unrelatedTree = gitTree(repo.gitDir, { "src/other.js": otherBlob })
    const base = repo.commit(baseTree)
    const firstSixteen = Array.from({ length: 16 }, () => repo.commit(unrelatedTree))
    const octopus = repo.commit(baseTree, [...firstSixteen, base])
    const right = repo.commit(rightTree, base)
    write(path.join(repo.gitDir, "refs", "heads", "left"), `${octopus}\n`)
    write(path.join(repo.gitDir, "refs", "heads", "right"), `${right}\n`)
    gitIndex(repo.gitDir, [])

    const result = gitChanges(root, { range: "left...right" })
    assert.equal(result.rangeError, null, result.note)
    assert.deepEqual(result.range, ["src/right.js"])
    const seventeenthParent = gitChanges(root, { range: "left^17...right" })
    assert.equal(seventeenthParent.rangeError, null, seventeenthParent.note)
    assert.deepEqual(seventeenthParent.range, ["src/right.js"])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("unresolved range endpoints are rejected on either side", () => {
  const root = fs.mkdtempSync(path.join(scratchRoot, "delivery-check-range-endpoints-"))
  try {
    const repo = gitRepo(root)
    const blob = gitBlob(repo.gitDir, "tracked\n")
    repo.commit(gitTree(repo.gitDir, { "tracked.js": blob }))
    gitIndex(repo.gitDir, [{ path: "tracked.js", oid: blob, size: 8, mtimeSec: 0 }])

    for (const range of [
      "missing-revision..HEAD",
      "HEAD..missing-revision",
      "missing-revision...HEAD",
      "HEAD...missing-revision",
    ]) {
      const result = gitChanges(root, { range })
      assert.equal(result.rangeArgument, range)
      assert.deepEqual(result.range, [])
      assert.match(result.rangeError, /endpoint could not be resolved/)
      assert.equal(result.partial, true)
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a genuinely unborn branch is distinct from an invalid symbolic HEAD target", () => {
  const unbornRoot = fs.mkdtempSync(path.join(scratchRoot, "delivery-check-unborn-head-"))
  const brokenRoot = fs.mkdtempSync(path.join(scratchRoot, "delivery-check-broken-head-"))
  try {
    const unbornRepo = gitRepo(unbornRoot)
    const unbornBlob = gitBlob(unbornRepo.gitDir, "new\n")
    write(path.join(unbornRoot, "new.js"), "new\n")
    gitIndex(unbornRepo.gitDir, [{ path: "new.js", oid: unbornBlob, size: 4 }])
    const unborn = gitChanges(unbornRoot)
    assert.equal(unborn.head, null)
    assert.equal(unborn.headError, null)
    assert.deepEqual(unborn.staged, ["new.js"])
    assert.match(unborn.note, /HEAD is unborn/)

    const brokenRepo = gitRepo(brokenRoot)
    const brokenBlob = gitBlob(brokenRepo.gitDir, "tracked\n")
    brokenRepo.commit(gitTree(brokenRepo.gitDir, { "tracked.js": brokenBlob }))
    write(path.join(brokenRepo.gitDir, "refs", "heads", "main"), "ref: refs/heads/missing\n")
    gitIndex(brokenRepo.gitDir, [{ path: "tracked.js", oid: brokenBlob, size: 8 }])
    const broken = gitChanges(brokenRoot)
    assert.equal(broken.head, null)
    assert.match(broken.headError, /points to missing ref/)
    assert.deepEqual(broken.staged, [])
    assert.equal(broken.partial, true)
    assert.match(broken.note, /staged paths not derived: symbolic ref/)

    write(path.join(brokenRepo.gitDir, "HEAD"), "ref: refs/heads/bad name\n")
    const malformed = gitChanges(brokenRoot)
    assert.match(malformed.headError, /invalid ref/)
    assert.equal(malformed.partial, true)
  } finally {
    fs.rmSync(unbornRoot, { recursive: true, force: true })
    fs.rmSync(brokenRoot, { recursive: true, force: true })
  }
})

test("CRLF worktree bytes are clean when git autocrlf or text attributes normalize them", () => {
  const root = fs.mkdtempSync(path.join(scratchRoot, "delivery-check-crlf-"))
  try {
    const auto = Buffer.from("one\r\ntwo\r\n")
    const attribute = Buffer.from("alpha\r\nbeta\r\n")
    const literal = Buffer.from("literal\r\nbytes\r\n")
    write(path.join(root, "auto.txt"), auto)
    write(path.join(root, "attribute.dat"), attribute)
    write(path.join(root, "literal.bin"), literal)
    const repo = gitRepo(root)
    write(path.join(repo.gitDir, "config"), "[core]\n\tautocrlf = true\n\tfilemode = false\n")
    write(path.join(root, ".gitattributes"), "*.dat text\n")
    const blobs = {
      "auto.txt": gitBlob(repo.gitDir, "one\ntwo\n"),
      "attribute.dat": gitBlob(repo.gitDir, "alpha\nbeta\n"),
      "literal.bin": gitBlob(repo.gitDir, literal),
    }
    repo.commit(gitTree(repo.gitDir, blobs))
    gitIndex(repo.gitDir, Object.entries(blobs).map(([file, oid]) => ({
      path: file,
      oid,
      size: fs.statSync(path.join(root, file)).size,
      mtimeSec: 0,
    })))

    const result = gitChanges(root, { forceWorktreeCheck: true })
    assert.deepEqual(result.dirty, [])
    assert.equal(result.partial, false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a repository that does not set autocrlf follows the user's Git config, else Git's own default", () => {
  const root = fs.mkdtempSync(path.join(scratchRoot, "delivery-check-crlf-inherited-"))
  const home = path.join(root, "xdg")
  const before = { xdg: process.env.XDG_CONFIG_HOME, home: process.env.HOME, profile: process.env.USERPROFILE }
  try {
    write(path.join(root, "work", "converted.txt"), Buffer.from("one\r\ntwo\r\n"))
    write(path.join(root, "work", "edited.txt"), Buffer.from("one\r\nthree\r\n"))
    const repo = gitRepo(path.join(root, "work"))
    write(path.join(repo.gitDir, "config"), "[core]\n\tfilemode = false\n")
    const blobs = { "converted.txt": gitBlob(repo.gitDir, "one\ntwo\n"), "edited.txt": gitBlob(repo.gitDir, "one\ntwo\n") }
    repo.commit(gitTree(repo.gitDir, blobs))
    gitIndex(repo.gitDir, Object.entries(blobs).map(([file, oid]) => ({ path: file, oid, size: 10, mtimeSec: 0 })))
    Object.assign(process.env, { XDG_CONFIG_HOME: home, HOME: home, USERPROFILE: home })
    const dirty = () => gitChanges(path.join(root, "work"), { forceWorktreeCheck: true }).dirty
    // Git for Windows ships with autocrlf=true in its install folder: only the edited file changed.
    assert.deepEqual(dirty(), process.platform === "win32" ? ["edited.txt"] : ["converted.txt", "edited.txt"])
    write(path.join(home, "git", "config"), "[core]\n\tautocrlf = true\n")
    assert.deepEqual(dirty(), ["edited.txt"])
    write(path.join(home, "git", "config"), "[core]\n\tautocrlf = false\n")
    assert.deepEqual(dirty(), ["converted.txt", "edited.txt"])
  } finally {
    for (const [key, value] of [["XDG_CONFIG_HOME", before.xdg], ["HOME", before.home], ["USERPROFILE", before.profile]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value
    }
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("autocrlf=input does not normalize a manually changed size; explicit CRLF attributes still apply", () => {
  const root = fs.mkdtempSync(path.join(scratchRoot, "delivery-check-crlf-input-"))
  try {
    const explicit = Buffer.from("explicit\r\n")
    const textOnly = Buffer.from("text-only\r\n")
    const unmarked = Buffer.from("unmarked\r\n")
    write(path.join(root, "explicit.dat"), explicit)
    write(path.join(root, "text.txt"), textOnly)
    write(path.join(root, "plain.txt"), unmarked)
    const repo = gitRepo(root)
    write(path.join(repo.gitDir, "config"), "[core]\n\tautocrlf = input\n\teol = lf\n\tfilemode = false\n")
    write(path.join(root, ".gitattributes"), "explicit.dat eol=crlf text\ntext.txt text\n")
    const blobs = {
      "explicit.dat": gitBlob(repo.gitDir, "explicit\n"),
      "text.txt": gitBlob(repo.gitDir, "text-only\n"),
      "plain.txt": gitBlob(repo.gitDir, "unmarked\n"),
    }
    repo.commit(gitTree(repo.gitDir, blobs))
    gitIndex(repo.gitDir, Object.entries(blobs).map(([file, oid]) => ({
      path: file,
      oid,
      size: Buffer.byteLength(file === "explicit.dat" ? "explicit\n" : file === "text.txt" ? "text-only\n" : "unmarked\n"),
      mtimeSec: 0,
    })))

    const result = gitChanges(root, { forceWorktreeCheck: true })
    assert.deepEqual(result.dirty, ["plain.txt", "text.txt"])
    assert.equal(result.partial, false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("CRLF worktree classification matches real git status", () => {
  const scenarios = [
    { name: "autocrlf-true", autocrlf: "true", eol: null, attributes: null, checkoutCrlf: true },
    { name: "autocrlf-input", autocrlf: "input", eol: null, attributes: null, checkoutCrlf: false },
    { name: "autocrlf-input-text", autocrlf: "input", eol: null, attributes: "tracked.txt text\n", checkoutCrlf: false },
    { name: "autocrlf-false-eol-lf", autocrlf: "false", eol: null, attributes: "tracked.txt text eol=lf\n", checkoutCrlf: false },
    { name: "autocrlf-false-eol-crlf", autocrlf: "false", eol: null, attributes: "tracked.txt text eol=crlf\n", checkoutCrlf: true },
    { name: "autocrlf-false-unmarked", autocrlf: "false", eol: null, attributes: null, checkoutCrlf: false },
    { name: "core-eol-lf-unmarked", autocrlf: "false", eol: "lf", attributes: null, checkoutCrlf: false },
  ]
  for (const scenario of scenarios) {
    const root = realGitFixture(`delivery-check-real-crlf-${scenario.name}-`)
    try {
      realGit(root, "init", "-q")
      realGit(root, "config", "user.name", "Fixture")
      realGit(root, "config", "user.email", "fixture@example.test")
      realGit(root, "config", "core.autocrlf", scenario.autocrlf)
      realGit(root, "config", "core.filemode", "false")
      if (scenario.eol) realGit(root, "config", "core.eol", scenario.eol)
      if (scenario.attributes) write(path.join(root, ".gitattributes"), scenario.attributes)
      write(path.join(root, "tracked.txt"), scenario.checkoutCrlf ? "one\r\ntwo\r\n" : "one\ntwo\n")
      realGit(root, "add", "--", ...(scenario.attributes ? [".gitattributes"] : []), "tracked.txt")
      realGit(root, "commit", "-q", "-m", "fixture")
      write(path.join(root, "tracked.txt"), "one\r\ntwo\r\n")

      const status = realGitRaw(root, "status", "--porcelain", "--untracked-files=no")
      const realGitDirty = status.includes("tracked.txt")
      const lineEndings = realGit(root, "ls-files", "--eol", "--", "tracked.txt")
      const observed = gitChanges(root, { forceWorktreeCheck: true })
      const readerDirty = observed.dirty.includes("tracked.txt")
      console.log(`# ${scenario.name}: git status ${realGitDirty ? "modified" : "clean"} ${JSON.stringify(status)}; ${lineEndings}; reader ${readerDirty ? "modified" : "clean"}`)
      assert.equal(readerDirty, realGitDirty, `${scenario.name}: git status was ${JSON.stringify(status)}; reader note: ${observed.note}`)
      assert.equal(observed.partial, false, `${scenario.name}: ${observed.note}`)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  }
})

test("autocrlf=input staged CRLF stays clean after only its mtime changes", () => {
  const root = realGitFixture("delivery-check-staged-crlf-input-")
  try {
    realGit(root, "init", "-q")
    realGit(root, "config", "user.name", "Fixture")
    realGit(root, "config", "user.email", "fixture@example.test")
    realGit(root, "config", "core.autocrlf", "input")
    realGit(root, "config", "core.filemode", "false")
    write(path.join(root, "tracked.txt"), "one\ntwo\n")
    realGit(root, "add", "--", "tracked.txt")
    realGit(root, "commit", "-q", "-m", "baseline")

    const file = path.join(root, "tracked.txt")
    const crlfBytes = Buffer.from("one\r\ntwo\r\n")
    fs.writeFileSync(file, crlfBytes)
    realGit(root, "add", "--", "tracked.txt")
    assert.equal(realGit(root, "show", ":tracked.txt"), "one\ntwo")
    const before = fs.statSync(file)
    fs.utimesSync(file, new Date(before.atimeMs), new Date(before.mtimeMs + 2000))
    const after = fs.statSync(file)
    assert.equal(after.size, before.size, "the touch must leave the byte count unchanged")
    assert.deepEqual(fs.readFileSync(file), crlfBytes, "the touch must leave the worktree bytes unchanged")
    const status = realGitRaw(root, "status", "--porcelain", "--untracked-files=no")
    const observed = gitChanges(root, { forceWorktreeCheck: true })
    assert.equal(status, "", `Git should report clean after add; got ${JSON.stringify(status)}`)
    assert.equal(observed.dirty.includes("tracked.txt"), status.includes("tracked.txt"), observed.note)
    assert.equal(observed.partial, false, observed.note)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("dir/**/file attributes match both zero and nested directory components", () => {
  const root = realGitFixture("delivery-check-git-globstar-directory-")
  try {
    realGit(root, "init", "-q")
    realGit(root, "config", "user.name", "Fixture")
    realGit(root, "config", "user.email", "fixture@example.test")
    realGit(root, "config", "core.autocrlf", "false")
    realGit(root, "config", "core.filemode", "false")
    write(path.join(root, ".gitattributes"), "dir/**/tracked.txt text eol=crlf\n")
    write(path.join(root, "dir", "tracked.txt"), "direct\r\n")
    write(path.join(root, "dir", "nested", "tracked.txt"), "nested\r\n")
    write(path.join(root, "dir", "nottracked.txt"), "unmatched\n")
    write(path.join(root, "dirx", "tracked.txt"), "prefix-unmatched\n")
    realGit(root, "add", "--", ".gitattributes", "dir", "dirx")
    realGit(root, "commit", "-q", "-m", "fixture")
    write(path.join(root, "dir", "tracked.txt"), "direct\r\n")
    write(path.join(root, "dir", "nested", "tracked.txt"), "nested\r\n")
    write(path.join(root, "dir", "nottracked.txt"), "unmatched\r\n")
    write(path.join(root, "dirx", "tracked.txt"), "prefix-unmatched\r\n")

    const status = realGitRaw(root, "status", "--porcelain", "--untracked-files=no")
    const observed = gitChanges(root, { forceWorktreeCheck: true })
    assert.equal(status, " M dir/nottracked.txt\n M dirx/tracked.txt", `Git should only mark nonmatching files dirty; got ${JSON.stringify(status)}`)
    assert.deepEqual(observed.dirty, ["dir/nottracked.txt", "dirx/tracked.txt"], observed.note)
    assert.equal(observed.partial, false, observed.note)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("mid-component double-star follows real Git's component boundaries", () => {
  const roots = []
  const makeRepo = (name, attributes, files) => {
    const root = realGitFixture(`delivery-check-git-${name}-`)
    roots.push(root)
    realGit(root, "init", "-q")
    realGit(root, "config", "user.name", "Fixture")
    realGit(root, "config", "user.email", "fixture@example.test")
    realGit(root, "config", "core.autocrlf", "false")
    realGit(root, "config", "core.filemode", "false")
    write(path.join(root, ".gitattributes"), attributes)
    for (const file of files) write(path.join(root, file.path), file.indexed)
    realGit(root, "add", "-A")
    realGit(root, "commit", "-q", "-m", "fixture")
    for (const file of files) write(path.join(root, file.path), file.worktree)
    return root
  }

  try {
    const nestedPatternRoot = makeRepo(
      "git-mid-component-globstar",
      "dir/pre**/tracked.txt text eol=crlf\n",
      [
        { path: "dir/pretracked.txt", indexed: "nonmatch\n", worktree: "nonmatch\r\n" },
        { path: "dir/prefix/tracked.txt", indexed: "one component\r\n", worktree: "one component\r\n" },
        { path: "dir/prefix/nested/tracked.txt", indexed: "nested nonmatch\n", worktree: "nested nonmatch\r\n" },
      ],
    )
    assert.equal(realGitRaw(nestedPatternRoot, "check-attr", "text", "--", "dir/pretracked.txt"), "dir/pretracked.txt: text: unspecified")
    assert.equal(realGitRaw(nestedPatternRoot, "check-attr", "text", "--", "dir/prefix/tracked.txt"), "dir/prefix/tracked.txt: text: set")
    assert.equal(realGitRaw(nestedPatternRoot, "check-attr", "text", "--", "dir/prefix/nested/tracked.txt"), "dir/prefix/nested/tracked.txt: text: unspecified")
    const gitStatus = realGitRaw(nestedPatternRoot, "status", "--porcelain", "--untracked-files=no")
    const observed = gitChanges(nestedPatternRoot, { forceWorktreeCheck: true })
    assert.equal(gitStatus, " M dir/prefix/nested/tracked.txt\n M dir/pretracked.txt")
    assert.deepEqual(observed.dirty, ["dir/prefix/nested/tracked.txt", "dir/pretracked.txt"], observed.note)
    assert.equal(observed.partial, false, observed.note)

    const componentPatternRoot = makeRepo(
      "git-component-star-pair",
      "dir/pre** text eol=crlf\n",
      [{ path: "dir/prefix", indexed: "positive match\r\n", worktree: "positive match\r\n" }],
    )
    assert.equal(realGitRaw(componentPatternRoot, "check-attr", "text", "--", "dir/prefix"), "dir/prefix: text: set")
    assert.equal(realGitRaw(componentPatternRoot, "status", "--porcelain", "--untracked-files=no"), "")
    const positive = gitChanges(componentPatternRoot, { forceWorktreeCheck: true })
    assert.deepEqual(positive.dirty, [], positive.note)
    assert.equal(positive.partial, false, positive.note)
  } finally {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true })
  }
})

test("dir/***/tracked.txt matches the same paths as dir/**/tracked.txt", () => {
  const roots = []
  const paths = [
    "dir/tracked.txt",
    "dir/nested/tracked.txt",
    "dir/deep/nested/tracked.txt",
    "dir/unmatched.txt",
    "dirx/tracked.txt",
  ]
  const makeRepo = (name, pattern) => {
    const root = realGitFixture(`delivery-check-git-${name}-`)
    roots.push(root)
    realGit(root, "init", "-q")
    realGit(root, "config", "user.name", "Fixture")
    realGit(root, "config", "user.email", "fixture@example.test")
    realGit(root, "config", "core.autocrlf", "false")
    realGit(root, "config", "core.filemode", "false")
    write(path.join(root, ".gitattributes"), `${pattern} text eol=crlf\n`)
    for (const name of paths) {
      const matched = name.startsWith("dir/") && name.endsWith("/tracked.txt") || name === "dir/tracked.txt"
      write(path.join(root, name), matched ? `${name}\r\n` : `${name}\n`)
    }
    realGit(root, "add", "-A")
    realGit(root, "commit", "-q", "-m", "fixture")
    for (const name of paths) write(path.join(root, name), `${name}\r\n`)
    return root
  }
  const attributesFor = (root) => {
    const output = realGitRaw(root, "check-attr", "text", "--", ...paths)
    return output.split(/\r?\n/).filter((line) => line.endsWith(": text: set")).map((line) => line.split(": text:")[0])
  }
  const changedFromStatus = (status) => status.split(/\r?\n/).map((line) => line.slice(3)).filter((name) => paths.includes(name))

  try {
    const doubleStarRoot = makeRepo("git-double-star-equivalence", "dir/**/tracked.txt")
    const tripleStarRoot = makeRepo("git-triple-star-equivalence", "dir/***/tracked.txt")
    const expectedAttributePaths = ["dir/tracked.txt", "dir/nested/tracked.txt", "dir/deep/nested/tracked.txt"]
    assert.deepEqual(attributesFor(doubleStarRoot), expectedAttributePaths)
    assert.deepEqual(attributesFor(tripleStarRoot), expectedAttributePaths)
    assert.deepEqual(attributesFor(tripleStarRoot), attributesFor(doubleStarRoot), "real Git must match the same path set")

    for (const root of [doubleStarRoot, tripleStarRoot]) {
      const status = realGitRaw(root, "status", "--porcelain")
      const observed = gitChanges(root, { forceWorktreeCheck: true })
      assert.deepEqual(observed.dirty, changedFromStatus(status), `${root}: reader must agree with git status ${JSON.stringify(status)}; ${observed.note}`)
      assert.equal(observed.partial, false, observed.note)
    }
  } finally {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true })
  }
})

test("reader refuses a linked parent and Git reports its platform-specific status", () => {
  const root = realGitFixture("delivery-check-git-parent-junction-")
  let target
  try {
    target = realGitFixture("delivery-check-git-junction-target-")
    realGit(root, "init", "-q")
    realGit(root, "config", "user.name", "Fixture")
    realGit(root, "config", "user.email", "fixture@example.test")
    realGit(root, "config", "core.autocrlf", "false")
    realGit(root, "config", "core.filemode", "false")
    write(path.join(root, "linked", "tracked.txt"), "same tracked bytes\n")
    realGit(root, "add", "-A")
    realGit(root, "commit", "-q", "-m", "fixture")
    write(path.join(target, "tracked.txt"), "same tracked bytes\n")

    const linkedDirectory = path.join(root, "linked")
    fs.rmSync(linkedDirectory, { recursive: true, force: true })
    fs.symlinkSync(target, linkedDirectory, process.platform === "win32" ? "junction" : "dir")
    assert.equal(fs.lstatSync(linkedDirectory).isSymbolicLink(), true, "fixture must be a real junction or directory symlink")

    const status = realGitRaw(root, "status", "--porcelain", "--untracked-files=no")
    const observed = gitChanges(root, { forceWorktreeCheck: true })
    if (process.platform === "win32") {
      assert.equal(status, "", `Windows Git treats identical bytes through a junction as clean; got ${JSON.stringify(status)}`)
    } else {
      assert.equal(status, " D linked/tracked.txt", `non-Windows Git treats a symlinked parent as a removed tracked path; got ${JSON.stringify(status)}`)
    }
    assert.equal(observed.dirty.includes("linked/tracked.txt"), true, `${observed.note}; git status: ${JSON.stringify(status)}`)
    assert.equal(observed.partial, false, observed.note)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    if (target) fs.rmSync(target, { recursive: true, force: true })
  }
})

test("requested-range paths qualify docs, memory and freshness while checkout-wide paths are report-only", () => {
  const readme = fs.readFileSync(path.join(here, "..", "README.md"), "utf8")
  const guide = fs.readFileSync(path.join(here, "..", "docs", "DELIVERY-CHECK.md"), "utf8")
  const references = [["README", readme], ["delivery guide", guide]]
  // The public package intentionally omits internal memory and its evidence.
  if (fs.existsSync(path.join(repository, "..", "..", "docs", "monorepo-surfaces.md"))) {
    references.push(["memory note", fs.readFileSync(path.join(repository, "docs", "memory", "delivery-check-changed-paths.md"), "utf8")])
  }
  for (const [label, text] of references) {
    assert.ok(/checkout-wide (?:staged and unstaged|staged\/dirty) paths? (?:are|remain) report-only/i.test(text), `${label} must keep checkout-wide paths report-only`)
    assert.ok(/requested[- ]range[\s\S]{0,180}(?:docs|coverage)[\s\S]{0,180}memory[\s\S]{0,180}freshness/i.test(text), `${label} must state that requested-range paths qualify docs, memory and freshness`)
  }
})

test("attribute parsing and glob matching budgets make affected paths incomplete", () => {
  for (const [work, expected] of [
    [1, /attribute parsing exceeds/],
    [15, /attribute glob matching exceeds/],
  ]) {
    const root = fs.mkdtempSync(path.join(scratchRoot, `delivery-check-attribute-budget-${work}-`))
    try {
      const contents = Buffer.from("one\r\ntwo\r\n")
      write(path.join(root, "tracked.txt"), contents)
      write(path.join(root, ".gitattributes"), "*.txt text\n")
      const repo = gitRepo(root)
      write(path.join(repo.gitDir, "config"), "[core]\n\tautocrlf = false\n\tfilemode = false\n")
      const oid = gitBlob(repo.gitDir, "one\ntwo\n")
      repo.commit(gitTree(repo.gitDir, { "tracked.txt": oid }))
      gitIndex(repo.gitDir, [{ path: "tracked.txt", oid, size: contents.length }])

      const result = gitChanges(root, { forceWorktreeCheck: true, attributeWork: work })
      assert.deepEqual(result.dirty, [])
      assert.equal(result.partial, true)
      assert.match(result.note, expected)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  }
})

test("staged file-mode-only changes are visible even when blob content is unchanged", () => {
  const root = fs.mkdtempSync(path.join(scratchRoot, "delivery-check-mode-"))
  try {
    write(path.join(root, "script.sh"), "echo ok\n")
    const repo = gitRepo(root)
    const oid = gitBlob(repo.gitDir, "echo ok\n")
    repo.commit(gitTree(repo.gitDir, { "script.sh": { oid, mode: "100644" } }))
    write(path.join(repo.gitDir, "config"), "[core]\n\tfilemode = false\n")
    gitIndex(repo.gitDir, [{ path: "script.sh", oid, mode: 0o100755, size: 8, mtimeSec: 0 }])

    const result = gitChanges(root, { forceWorktreeCheck: true })
    assert.deepEqual(result.staged, ["script.sh"])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("the index-stat shortcut does not hide same-second edits with a changed ctime", () => {
  const root = fs.mkdtempSync(path.join(scratchRoot, "delivery-check-same-second-stat-"))
  try {
    const file = path.join(root, "tracked.js")
    write(file, "before\n")
    const oldTime = new Date(1_700_000_000_000)
    fs.utimesSync(file, oldTime, oldTime)
    const originalStat = indexStat(file)
    const repo = gitRepo(root)
    const oldBlob = gitBlob(repo.gitDir, "before\n")
    repo.commit(gitTree(repo.gitDir, { "tracked.js": oldBlob }))
    gitIndex(repo.gitDir, [{ path: "tracked.js", oid: oldBlob, mode: 0o100644, ...originalStat }])

    write(file, "after!\n")
    fs.utimesSync(file, oldTime, oldTime)
    const result = gitChanges(root)
    assert.deepEqual(result.dirty, ["tracked.js"])
    assert.equal(result.partial, false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("an all-deleted index reports every staged deletion", () => {
  const root = fs.mkdtempSync(path.join(scratchRoot, "delivery-check-all-deleted-"))
  try {
    const repo = gitRepo(root)
    const oid = gitBlob(repo.gitDir, "removed\n")
    repo.commit(gitTree(repo.gitDir, { "removed.js": oid }))
    gitIndex(repo.gitDir, [])

    const result = gitChanges(root)
    assert.equal(result.partial, false)
    assert.deepEqual(result.staged, ["removed.js"])
    assert.deepEqual(result.dirty, [])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("unsupported index extensions and escaping index paths fail closed", () => {
  for (const [name, extension, entryPath, expected] of [
    ["split", { signature: "link" }, "src/app.js", /split index/],
    ["escaping", null, "../outside.js", /not safely worktree-relative/],
  ]) {
    const root = fs.mkdtempSync(path.join(scratchRoot, `delivery-check-index-${name}-`))
    try {
      const repo = gitRepo(root)
      const oid = gitBlob(repo.gitDir, "content\n")
      repo.commit(gitTree(repo.gitDir, {}))
      gitIndex(repo.gitDir, [{ path: entryPath, oid, size: 8, mtimeSec: 0 }], extension ? [extension] : [])
      const result = gitChanges(root)
      assert.equal(result.available, false)
      assert.equal(result.partial, true)
      assert.match(result.note, expected)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  }
})

test("git index reads stop at the byte and time budgets", () => {
  const root = fs.mkdtempSync(path.join(scratchRoot, "delivery-check-index-bound-"))
  try {
    const repo = gitRepo(root)
    repo.commit(gitTree(repo.gitDir, {}))
    const indexFile = path.join(repo.gitDir, "index")
    gitIndex(repo.gitDir, [])
    fs.truncateSync(indexFile, 64 * 1024 * 1024 + 1)

    const oversized = gitChanges(root)
    assert.equal(oversized.available, false)
    assert.equal(oversized.partial, true)
    assert.match(oversized.note, /over its 67108864-byte read limit/)

    const expired = gitChanges(root, { deadlineMs: 0 })
    assert.equal(expired.available, false)
    assert.equal(expired.partial, true)
    assert.match(expired.note, /budget expired during repository discovery/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("oversized and unreadable worktree files are incomplete, never dirty", () => {
  const largeRoot = fs.mkdtempSync(path.join(scratchRoot, "delivery-check-worktree-large-"))
  try {
    const file = path.join(largeRoot, "tracked.js")
    write(file, Buffer.alloc(8 * 1024 * 1024 + 1, 0x61))
    const repo = gitRepo(largeRoot)
    const oid = gitBlob(repo.gitDir, "indexed\n")
    repo.commit(gitTree(repo.gitDir, { "tracked.js": oid }))
    gitIndex(repo.gitDir, [{ path: "tracked.js", oid, size: 8, mtimeSec: 0 }])

    const result = gitChanges(largeRoot, { forceWorktreeCheck: true })
    assert.equal(result.partial, true)
    assert.deepEqual(result.dirty, [])
    assert.match(result.note, /tracked\.js exceeds the 8388608-byte hash limit/)
  } finally {
    fs.rmSync(largeRoot, { recursive: true, force: true })
  }

  const unreadableRoot = fs.mkdtempSync(path.join(scratchRoot, "delivery-check-worktree-unreadable-"))
  const file = path.join(unreadableRoot, "tracked.js")
  const originalOpenSync = fs.openSync
  const originalReadSync = fs.readSync
  const rejectedHandles = new Set()
  try {
    write(file, "worktree bytes differ\n")
    const repo = gitRepo(unreadableRoot)
    const oid = gitBlob(repo.gitDir, "indexed\n")
    repo.commit(gitTree(repo.gitDir, { "tracked.js": oid }))
    gitIndex(repo.gitDir, [{ path: "tracked.js", oid, size: 8, mtimeSec: 0 }])

    fs.openSync = function (target, ...args) {
      const handle = Reflect.apply(originalOpenSync, fs, [target, ...args])
      if (path.resolve(String(target)) === path.resolve(file)) rejectedHandles.add(handle)
      return handle
    }
    fs.readSync = function (handle, ...args) {
      if (rejectedHandles.has(handle)) {
        const error = new Error("simulated worktree read failure")
        error.code = "EIO"
        throw error
      }
      return Reflect.apply(originalReadSync, fs, [handle, ...args])
    }
    const result = gitChanges(unreadableRoot, { forceWorktreeCheck: true })
    assert.equal(result.partial, true)
    assert.deepEqual(result.dirty, [])
    assert.match(result.note, /could not read worktree path tracked\.js|could not hash worktree path tracked\.js/)
  } finally {
    fs.openSync = originalOpenSync
    fs.readSync = originalReadSync
    fs.rmSync(unreadableRoot, { recursive: true, force: true })
  }
})

test("the total read budget includes pack headers and object windows", () => {
  const root = fs.mkdtempSync(path.join(scratchRoot, "delivery-check-pack-read-budget-"))
  const originalOpenSync = fs.openSync
  const originalReadSync = fs.readSync
  let handlePaths = new Map()
  let totalBytes = 0
  let bytesBeforeFirstPackRead = 0
  let packBytes = 0
  let sawPackRead = false
  const trackReads = () => {
    handlePaths = new Map()
    totalBytes = 0
    bytesBeforeFirstPackRead = 0
    packBytes = 0
    sawPackRead = false
    fs.openSync = function (target, ...args) {
      const handle = Reflect.apply(originalOpenSync, fs, [target, ...args])
      handlePaths.set(handle, path.resolve(String(target)))
      return handle
    }
    fs.readSync = function (handle, ...args) {
      const read = Reflect.apply(originalReadSync, fs, [handle, ...args])
      totalBytes += read
      const target = handlePaths.get(handle) ?? ""
      if (target.toLowerCase().endsWith(".pack")) {
        sawPackRead = true
        packBytes += read
      } else if (!sawPackRead) {
        bytesBeforeFirstPackRead += read
      }
      return read
    }
  }
  try {
    packedGitRepo(root)
    trackReads()
    const complete = gitChanges(root, { forceWorktreeCheck: true, maxReadBytes: 1024 * 1024 })
    const prefixBytes = bytesBeforeFirstPackRead
    assert.equal(complete.available, true)
    assert.equal(complete.partial, false, complete.note)
    assert.ok(packBytes > 0, "the fixture must read packed objects")
    assert.ok(totalBytes > prefixBytes, "packed object bytes must be part of the observed read")

    trackReads()
    const limit = prefixBytes + 1
    const bounded = gitChanges(root, { forceWorktreeCheck: true, maxReadBytes: limit })
    assert.equal(bounded.partial, true)
    assert.match(bounded.note, new RegExp(`git read bytes exceed the ${limit}-byte total limit`))
    assert.ok(totalBytes <= limit, `read ${totalBytes} bytes despite the ${limit}-byte total cap`)
    assert.deepEqual(bounded.dirty, [], "a read stopped by the budget is not a changed worktree path")
  } finally {
    fs.openSync = originalOpenSync
    fs.readSync = originalReadSync
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a note is resolved from every component that owns a changed path, and from no other", async () => {
  const root = componentMemoryFixture("changed-two-components")
  try {
    // A second component owns the first changed path but has no memory root of its own;
    // the reviewed note lives in the second component, which owns a later changed path.
    write(path.join(root, "plugins", "first", "src", "app.js"), "export const first = 1\n")
    write(path.join(root, "plugins", "second", "src", "app.js"), "export const second = 1\n")
    const result = await checks.checkDelivery({
      root,
      changed: ["plugins/first/src/app.js", "plugins/second/src/app.js"],
      input: committerInput(root, { changed: ["plugins/second/src/app.js"] }),
    })
    // `second` has no MEMORY.md here, so only the session root is searched and the
    // note is missing; the point of the case is that the search is bounded by the
    // delivery's own components and never widens to `widget`.
    assert.deepEqual(codes(result), ["decision-missing"])
    assert.deepEqual(result.decisionResolution, [{ id: "component-note", state: "missing", root: null, searched: ["."] }])
    assert.equal(result.failures[0].message.includes("plugins/widget"), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
// ---------------------------------------------------------------------------
// scratch gate
// ---------------------------------------------------------------------------

test("no scratch policy passes with an explicit scratch-not-evaluated note", async () => {
  await withFixture("no-scratch", {}, async (root) => {
    const result = await checks.checkDelivery({
      root,
      changed: ["src/app.js"],
      input: { behaviour: "changed the app", docsReason: "no interface change", check: CHECK, checkStatus: 0, checkLog: freshLog(root) },
    })
    assert.equal(result.ok, true)
    assert.deepEqual(result.failures, [])
    assert.equal(result.scratch.evaluated, false)
    assert.match(result.scratch.note, /scratch not evaluated/)
    assert.ok(result.notes.some((note) => /scratch not evaluated/.test(note)))
  })
})

test("a run leaving a 10 MB scratch directory fails with its path and size", async () => {
  const root = scratchFixture("leftover")
  const session = "ses_test_leftover_0001"
  const owned = path.join(root, "artifacts", "temp", `${session}-isolated`)
  write(path.join(owned, "payload.bin"), Buffer.alloc(10 * 1024 * 1024))
  try {
    const result = await checks.checkDelivery({ root, session, agent: "build", changed: ["src/app.js"], input: scratchInput(root) })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["scratch-leftover"])
    const failure = result.failures[0]
    assert.equal(failure.bytes, 10 * 1024 * 1024)
    assert.match(failure.message, /10\.00 MiB \(10485760 bytes\)/)
    assert.match(failure.message, new RegExp(`${session}-isolated`))
    assert.match(failure.clear, /scratch-gc\.mjs apply/)
    assert.deepEqual(result.scratch.owned.map((entry) => entry.bytes), [10 * 1024 * 1024])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a run that removed its scratch directory passes", async () => {
  const root = scratchFixture("cleaned")
  const session = "ses_test_cleaned_0002"
  const owned = path.join(root, "artifacts", "temp", `${session}-isolated`)
  write(path.join(owned, "payload.bin"), Buffer.alloc(1024 * 1024))
  fs.rmSync(owned, { recursive: true, force: true })
  try {
    const result = await checks.checkDelivery({ root, session, agent: "build", changed: ["src/app.js"], input: scratchInput(root) })
    assert.equal(result.ok, true)
    assert.deepEqual(codes(result), [])
    assert.deepEqual(result.scratch.owned, [])
    assert.equal(result.scratch.evaluated, true)
    assert.equal(result.scratch.partial, false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("scratch over the policy budget fails even when this run's directories are gone", async () => {
  const root = scratchFixture("over-budget", { maxBytes: 1024, maxFiles: 100000 })
  write(path.join(root, "artifacts", "temp", "someone-elses-build", "payload.bin"), Buffer.alloc(4096))
  try {
    const result = await checks.checkDelivery({ root, session: "ses_test_budget_0003", agent: "build", changed: ["src/app.js"], input: scratchInput(root) })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["scratch-over-budget"])
    assert.deepEqual(result.scratch.owned, [])
    assert.equal(result.scratch.source, "walk")
    assert.equal(result.scratch.partial, false)
    assert.ok(result.scratch.totals.bytes > 1024)
    assert.match(result.failures[0].message, /over the policy budget/)
    assert.match(result.failures[0].clear, /scratch-gc\.mjs apply/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a cached GC status report is used instead of walking the tree", async () => {
  const root = scratchFixture("cache", { maxBytes: 1024, maxFiles: 100000 })
  write(
    path.join(root, "artifacts", "temp", ".scratch-gc-status.json"),
    `${JSON.stringify({ command: "status", roots: ["artifacts/temp"], totals: { bytes: 4096, files: 2 }, generatedAt: new Date().toISOString() }, null, 2)}\n`,
  )
  try {
    const result = await checks.checkDelivery({ root, session: "ses_test_cache_0005", agent: "build", changed: ["src/app.js"], input: scratchInput(root) })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["scratch-over-budget"])
    assert.equal(result.scratch.source, "cache")
    assert.equal(result.scratch.partial, false)
    assert.equal(result.scratch.totals.bytes, 4096)
    assert.match(result.scratch.note, /status cache/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a private listener and its live lease fail the delivery", async () => {
  const root = scratchFixture("listener")
  const session = "ses_test_listener_0004"
  const server = net.createServer()
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const port = server.address().port
  write(
    path.join(root, "artifacts", "temp", "leases", "run-listener.json"),
    `${JSON.stringify({
      schema: "scratch-lease/1",
      id: "run-listener",
      session,
      agent: "build",
      path: "artifacts/temp/run-listener",
      pid: process.pid,
      port,
      expiresAt: new Date(Date.now() + 3600 * 1000).toISOString(),
    }, null, 2)}\n`,
  )
  try {
    const result = await checks.checkDelivery({ root, session, agent: "build", changed: ["src/app.js"], input: scratchInput(root) })
    assert.equal(result.ok, false)
    assert.ok(codes(result).includes("scratch-port-listening"))
    assert.ok(codes(result).includes("scratch-lease-live"))
    const listening = result.failures.find((failure) => failure.code === "scratch-port-listening")
    assert.match(listening.message, new RegExp(`127\\.0\\.0\\.1:${port}`))
    assert.equal(result.scratch.leases.length, 1)
    assert.equal(result.scratch.leases[0].listening, true)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("another session's lease and directory are reported but do not fail this run", async () => {
  const root = scratchFixture("other-session")
  write(path.join(root, "artifacts", "temp", "ses_other_0006-build", "payload.bin"), Buffer.alloc(2048))
  write(
    path.join(root, "artifacts", "temp", "leases", "other.json"),
    `${JSON.stringify({ schema: "scratch-lease/1", id: "other", session: "ses_other_0006", path: "artifacts/temp/ses_other_0006-build", expiresAt: new Date(Date.now() + 3600 * 1000).toISOString() }, null, 2)}\n`,
  )
  try {
    const result = await checks.checkDelivery({ root, session: "ses_mine_0007", agent: "build", changed: ["src/app.js"], input: scratchInput(root) })
    assert.equal(result.ok, true)
    assert.deepEqual(codes(result), [])
    assert.deepEqual(result.scratch.owned, [])
    assert.equal(result.scratch.leases[0].owner, false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("no execution path: no source module can start a process", async () => {
  const sourceDirectory = path.join(here, "..", "src", "planning")
  const sourceFiles = fs.readdirSync(sourceDirectory)
    .filter((name) => name.endsWith(".ts"))
    .map((name) => [name, fs.readFileSync(path.join(sourceDirectory, name), "utf8")])
  for (const [name, source] of sourceFiles) {
    for (const pattern of [/node:child_process/, /\bchild_process\b/, /\bspawnSync\s*\(/, /\bspawn\s*\(/, /\bexecFileSync\s*\(/, /\bexecSync\s*\(/]) {
      assert.equal(pattern.test(source), false, `${name} must not contain ${pattern}`)
    }
  }
  assert.equal("defaultRunner" in checks, false)
  assert.equal("resolveCheckCommand" in checks, false)
})
