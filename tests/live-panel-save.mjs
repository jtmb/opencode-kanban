// Installed CLI, disposable profile, synthetic project, no Desktop window and no model.
// Live regression for "Could not save the board: rpc.invalid_output: Expected boolean at [\"legacyImported\"]":
// a panel save (the card editor's call) on a board that was never legacy-imported must pass the host's own
// RPC output validation. Run: node tests/live-panel-save.mjs (OPENCODE_CLI overrides the CLI path).
import { spawn, execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import assert from "node:assert/strict"

const root = mkdtempSync(join(tmpdir(), "kanban-panel-save-"))
const directory = join(root, "demo")
const plugin = fileURLToPath(new URL("../", import.meta.url))
const cli = process.env.OPENCODE_CLI || "opencode"
const password = randomUUID()
const env = { OPENCODE_SERVER_PASSWORD: password, OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_PROJECT_CONFIG: "1" }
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
env.OPENCODE_DB = join(root, "data", "opencode.db")
mkdirSync(directory)

const host = "127.0.0.1"
let child, base, log = ""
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
const rpc = async (method, input) => {
  const result = await api(`/api/rpc/opencode-kanban.server/${method}`, { input })
  return result.output ?? result
}

try {
  execFileSync("git", ["init", "-q"], { cwd: directory, env, windowsHide: true })
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=demo@example.invalid", "commit", "--allow-empty", "-qm", "Test board"], { cwd: directory, env, windowsHide: true })
  writeFileSync(env.OPENCODE_CONFIG, JSON.stringify({ plugins: [{ package: plugin.replaceAll("\\", "/").replace(/\/$/, "") }] }))
  const socket = createServer()
  socket.listen(0, host)
  await once(socket, "listening")
  const port = socket.address().port
  await new Promise((resolve) => socket.close(resolve))
  base = `http://${host}:${port}`
  child = spawn(cli, ["serve", "--hostname", host, "--port", String(port), "--print-logs", "--log-level", "info"],
    { cwd: directory, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { log = (log + chunk).slice(-20000) })
  const until = Date.now() + 30000
  for (;;) {
    try { await api("/api/rpc/opencode-kanban.server/ping", { input: {} }); break }
    catch (error) { if (Date.now() >= until) throw error; await new Promise((resolve) => setTimeout(resolve, 400)) }
  }
  const sessionID = (await api("/api/session", { title: "Synthetic panel save", location: { directory } })).id
  assert.ok(sessionID, "session created")
  const before = await rpc("read", { sessionID, panel: true })
  assert.equal(before.doc, null, "a fresh project starts with no stored board (never legacy-imported)")
  // Create a card, then save an edit to it the way the card editor does (panel, reversible).
  const created = await rpc("mutate", { sessionID, panel: true, reversible: true,
    op: { version: 0, actor: "kanban", change: { kind: "create", input: { title: "Edit me" } } } })
  assert.equal(created.version, 1)
  assert.ok(!("legacyImported" in created), "no legacyImported key on a never-imported board")
  const cardID = JSON.parse(created.doc).cards[0].id
  const edited = await rpc("mutate", { sessionID, panel: true, reversible: true,
    op: { version: 1, actor: "kanban", change: { kind: "update", id: cardID, patch: { description: "Saved from the panel" } } } })
  assert.equal(edited.version, 2)
  assert.equal(JSON.parse(edited.doc).cards[0].description, "Saved from the panel")
  console.log(`PASS live panel save on a never-imported board: create v${created.version}, edit v${edited.version}, reply keys ${Object.keys(edited).join(",")}`)
} catch (error) {
  console.error(`FAIL ${error.message}\n--- server log tail ---\n${log.slice(-3000)}`)
  process.exitCode = 1
} finally {
  if (child?.pid && child.exitCode === null && !child.signalCode) { const exit = once(child, "exit"); child.kill(); await exit }
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
}
