// Installed CLI, disposable profile, synthetic project. No Desktop window.
import { spawn, execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync, statSync, copyFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import assert from "node:assert/strict"

const root = mkdtempSync(join(tmpdir(), "kanban-hooks-"))
const directory = join(root, "demo")
const plugin = join(fileURLToPath(new URL("../", import.meta.url)), ".")
const cli = process.env.OPENCODE_CLI || "opencode"
const password = randomUUID()
const env = { OPENCODE_SERVER_PASSWORD: password, OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_PROJECT_CONFIG: "1",
  OPENCODE_CONFIG: join(root, "config", "opencode.jsonc"), OPENCODE_DB: join(root, "data", "opencode.db") }
for (const key of ["PATH", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT"]) if (process.env[key]) env[key] = process.env[key]
for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "RUNE_DIRS_ROOT"]) env[key] = root
for (const key of ["CONFIG", "DATA", "CACHE", "STATE"]) {
  const path = join(root, key.toLowerCase())
  mkdirSync(path)
  env[`XDG_${key}_HOME`] = path
}
env.OPENCODE_CONFIG_DIR = join(env.XDG_CONFIG_HOME, "opencode")
mkdirSync(env.OPENCODE_CONFIG_DIR)
env.OPENCODE_CONFIG = join(env.OPENCODE_CONFIG_DIR, "opencode.jsonc")
mkdirSync(directory)
let child, base, sessionID, errors = ""
const host = "127.0.0.1"
let cardID, reviewerCalls = 0, toolCalls = 0
const fixture = createServer(async (req, res) => {
  let raw = ""
  for await (const chunk of req) raw += chunk
  const body = JSON.parse(raw || "{}")
  const tools = (body.tools ?? []).map(t => t.function?.name)
  const review = raw.includes("Independently review this delivery")
  const name = tools.find(t => t?.endsWith("kanban_comment"))
  const call = !review && name && raw.includes("FIXTURE_DELIVERY") && toolCalls === 0
  if (review) reviewerCalls++
  if (call) toolCalls++
  const delta = call ? { tool_calls: [{ index: 0, id: "call_demo", type: "function", function: { name,
    arguments: JSON.stringify({ cardID, body: "Synthetic test evidence src/demo.ts", kind: "delivery" }) } }] }
    : { content: review ? "ACCEPT\nSynthetic transport test for src/demo.ts." : "Fixture response" }
  res.writeHead(200, { "content-type": "text/event-stream" })
  const emit = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id: "chatcmpl-demo", object: "chat.completion.chunk",
    created: 1, model: "chat", choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
  emit({ role: "assistant" })
  emit(delta)
  emit({}, call ? "tool_calls" : "stop")
  res.end("data: [DONE]\n\n")
})
const listen = async server => {
  server.listen(0, host)
  await once(server, "listening")
  return server.address().port
}
async function api(path, body) {
  const r = await fetch(base + path, { method: body ? "POST" : "GET", signal: AbortSignal.timeout(15000),
    headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
      "content-type": "application/json", "x-opencode-directory": encodeURIComponent(directory) },
    body: body && JSON.stringify(body) })
  const text = await r.text()
  if (!r.ok) throw Error(`${path} ${r.status}: ${text.slice(0, 400)}`)
  const value = text && JSON.parse(text)
  return value?.data ?? value
}
async function start() {
  const socket = createServer()
  const port = await listen(socket)
  await new Promise(resolve => socket.close(resolve))
  base = `http://${host}:${port}`
  child = spawn(cli, ["serve", "--hostname", host, "--port", String(port), "--print-logs", "--log-level", "debug"], { cwd: directory, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
  const output = chunk => { errors = (errors + chunk).slice(-60000) }
  child.stderr.on("data", output)
  child.stdout.on("data", output)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("No startup event")), 20000)
    child.once("error", reject)
    child.once("exit", () => { clearTimeout(timer); reject(Error("Server exited")) })
    for (const stream of [child.stderr, child.stdout]) stream.on("data", () => {
      if (errors.includes(`:${port}`)) { clearTimeout(timer); resolve() }
    })
  })
}
async function stop() {
  if (child?.pid && child.exitCode === null && !child.signalCode) {
    const exit = once(child, "exit")
    child.kill()
    await exit
  }
}
async function ready() {
  const until = Date.now() + 25000
  for (;;) {
    try {
      const result = await api("/api/rpc/opencode-kanban.server/ping", { input: {} })
      console.log("Kanban ping", JSON.stringify(result).slice(0,180))
      return
    } catch (error) {
      if (!error.message.includes("rpc.unavailable") || Date.now() >= until) throw error
      await new Promise(resolve => setTimeout(resolve, 400))
    }
  }
}
async function rpc(method, input = {}) {
  const result = await api(`/api/rpc/opencode-kanban.server/${method}`, { input: { sessionID, ...input } })
  return result.output ?? result
}
const rules = async request => JSON.parse((await rpc("hooks", { request: JSON.stringify(request) })).result)
const bytes = folder => readdirSync(folder, { withFileTypes: true }).reduce((sum, f) => {
  const path = join(folder, f.name)
  return sum + (f.isDirectory() ? bytes(path) : f.isFile() ? statSync(path).size : 0)
}, 0)
try {
  execFileSync("git", ["init", "-q"], { cwd: directory, env, windowsHide: true })
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=demo@example.invalid", "commit", "--allow-empty", "-qm", "Test board"], { cwd: directory, env, windowsHide: true })
  const modelPort = await listen(fixture)
  mkdirSync(join(env.OPENCODE_CONFIG_DIR, "agents"))
  copyFileSync(join(plugin, "../../agents/Reviewer.md"), join(env.OPENCODE_CONFIG_DIR, "agents", "Reviewer.md"))
  writeFileSync(env.OPENCODE_CONFIG, JSON.stringify({ plugins: [{ package: plugin.replaceAll("\\", "/") }],
    model: "fixture/chat", small_model: "fixture/chat", enabled_providers: ["fixture"],
    providers: { fixture: { name: "Synthetic", package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: `http://${host}:${modelPort}/v1`, apiKey: "fixture" },
      models: { chat: { modelID: "chat", name: "Synthetic", capabilities: { tools: true, input: ["text"], output: ["text"] },
        limit: { context: 128000, output: 4096 } } } } },
    permissions: ["kanban.hooks_*", "kanban.manage-hook-permissions", "kanban.run-agent", "kanban.comment"].map(action => ({ action, resource: "*", effect: "allow" })) }))
  await start()
  sessionID = (await api("/api/session", { title: "Synthetic workflow", location: { directory } })).id
  assert.ok(sessionID)
  const location = await api("/api/location")
  assert.equal(location.project.directory, directory)
  await ready()
  const { projectID } = await rpc("read")
  assert.ok(projectID)
  const permissions = async change => JSON.parse((await rpc("hookPermissions", { projectID, change: change && JSON.stringify(change) })).result)
  const create = async (title, version) => rpc("mutate", { op: { actor: "Fixture", version, change: { kind: "create", input: { title } } } })
  await create("Seed", 0)
  const first = await rules({ kind: "read" })
  assert.equal(first.hooks.length, 3)
  console.log("first board starters", first.hooks.map(h => h.id))
  const { revision } = await rules({ kind: "save", revision: first.revision, hook: { name: "Welcome", enabled: true,
    trigger: { type: "card.created" }, conditions: [], actions: [{ type: "notify", text: "Hello" }] } })
  await create("Before permission", 1)
  assert.equal((await rules({ kind: "read" })).runs[0].reason, "permission denied")
  await permissions({ revision, grants: ["starter", "notify"], destinations: [] })
  await create("After permission", 2)
  const saved = await rpc("read")
  assert.equal(JSON.parse(saved.doc).notifications.length, 1)
  console.log("before grant denied, after grant one notification")
  cardID = JSON.parse(saved.doc).cards[0].id
  const beforeTest = await rules({ kind: "read" })
  const { preview } = await rules({ kind: "test", revision: beforeTest.revision,
    hookID: "review-gate", cardID, from: "todo", to: "review" })
  assert.equal(preview.execution, "unchecked")
  assert.deepEqual(preview.runtimeChecks, ["kanban.run-agent"])
  assert.deepEqual(await rules({ kind: "read" }), beforeTest)
  assert.equal((await rpc("read")).version, saved.version)
  assert.equal(reviewerCalls, 0)
  console.log("saved Review preview flagged unchecked permission; no board, run or model activity")
  async function until(label, check) {
    const end = Date.now() + 20000
    while (Date.now() < end) {
      const current = await rpc("read")
      if (check(JSON.parse(current.doc))) return current
      await new Promise(resolve => setTimeout(resolve, 350))
    }
    console.log("runs", (await rules({ kind: "read" })).runs.map(r => [r.hookId, r.status, r.reason]))
    throw Error(`Missing ${label}`)
  }
  await api(`/api/session/${sessionID}/prompt`, { text: "FIXTURE_DELIVERY", model: { providerID: "fixture", modelID: "chat" } })
  const delivery = await until("delivery", b => b.comments.some(c => c.kind === "delivery"))
  await rpc("mutate", { op: { actor: "Fixture", version: delivery.version, change: { kind: "move", id: cardID, columnId: "review" } } })
  const reviewed = await until("Reviewer reply", b => b.comments.some(c => c.author === "Reviewer"))
  const [source, reply] = JSON.parse(reviewed.doc).comments
  assert.equal(reply.parentId, source.id)
  assert.equal(source.sessionID, sessionID)
  const runs = (await rules({ kind: "read" })).runs
  const gate = runs.find(r => r.hookId === "review-gate")
  assert.equal(gate.status, "success")
  assert.ok(gate.sessionID && gate.sessionID !== sessionID)
  assert.equal(reply.sessionID, gate.sessionID)
  assert.equal(JSON.parse(reviewed.doc).cards[0].columnId, "review")
  assert.match(reply.body, /^ACCEPT\nSynthetic/)
  assert.equal(reviewerCalls, 1)
  console.log("synthetic verdict posted under delivery by matching Reviewer session; card remains in Review")
  await stop()
  await start()
  await ready()
  const reopened = await rpc("read")
  assert.equal(reopened.version, reviewed.version)
  assert.equal(JSON.parse(reopened.doc).notifications.length, 1)
  assert.equal(JSON.parse(reopened.doc).comments.length, 2)
  assert.deepEqual(JSON.parse(reopened.doc).comments, JSON.parse(reviewed.doc).comments)
  assert.deepEqual((await permissions()).grants, ["starter", "notify"])
  assert.equal((await rules({ kind: "read" })).runs.length, 3)
  console.log("restart retained grants, history, one notification and one verdict")
} catch (e) {
  console.error(errors.replaceAll(password, "[redacted]").replaceAll(root, "<private>").split("\n").filter(l => !l.includes("watcher") && /error|plugin|kanban|warn/i.test(l)).slice(-6).map(l => l.slice(0,300)))
  console.error(e.message)
  process.exitCode = 1
} finally {
  await stop()
  fixture.close()
  fixture.closeAllConnections()
  const size = bytes(root)
  rmSync(root, { recursive: true, force: true, maxRetries: 4 })
  console.log("removed isolated profile bytes", size)
}
