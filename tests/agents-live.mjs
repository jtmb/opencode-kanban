// Do the shipped agents reach a real OpenCode server, and does a user's own agent win? Starts a private server per
// case (own config, database and state in a temporary folder; loopback, random password). No model is called.
// Usage: node tests/agents-live.mjs   (OPENCODE_CLI names another CLI)
import { spawn, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const plugin = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const desktop = join(process.env.LOCALAPPDATA ?? "", "Programs", "ai.opencode.desktop", "opencode-cli.exe")
const cli = process.env.OPENCODE_CLI ?? (process.platform === "win32" && existsSync(desktop) ? desktop : "opencode")
console.log("node tests/agents-live.mjs |", new Date().toISOString(), "|", process.platform, process.arch, "| OpenCode", (spawnSync(cli, ["--version"], { encoding: "utf8", windowsHide: true }).stdout ?? "").trim())
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms))
const OWN = "---\ndescription: \"My own reviewer\"\nmode: subagent\npermissions:\n  - action: shell\n    resource: \"*\"\n    effect: allow\n---\n\nMINE\n"

async function agents(files, projectFiles = {}, extra = {}, during) {
  const root = mkdtempSync(join(tmpdir(), "kanban-agents-"))
  const dir = (name) => { const p = join(root, name); mkdirSync(p, { recursive: true }); return p }
  const config = dir("config"), project = dir("project"), data = dir("data")
  writeFileSync(join(config, "opencode.jsonc"), JSON.stringify({ plugins: [{ package: plugin }], ...extra }))
  for (const [base, list] of [[config, files], [project, projectFiles]]) for (const [name, text] of Object.entries(list)) {
    mkdirSync(dirname(join(base, name)), { recursive: true }); writeFileSync(join(base, name), text)
  }
  const port = await new Promise((ok) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const n = s.address().port; s.close(() => ok(n)) }) })
  const password = randomBytes(12).toString("hex")
  const env = { ...process.env, HOME: root, USERPROFILE: root, OPENCODE_CONFIG: join(config, "opencode.jsonc"), OPENCODE_CONFIG_DIR: config,
    OPENCODE_DB: join(data, "opencode.db"), XDG_CONFIG_HOME: config, XDG_DATA_HOME: data, XDG_STATE_HOME: dir("state"), XDG_CACHE_HOME: dir("cache"),
    OPENCODE_DISABLE_AUTOUPDATE: "1", NO_COLOR: "1", OPENCODE_SERVER_PASSWORD: password }
  delete env.OPENCODE_SESSION_ID
  const child = spawn(cli, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { env, cwd: project, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
  let log = ""; child.stdout.on("data", (c) => { log += c }); child.stderr.on("data", (c) => { log += c })
  const headers = { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` }
  try {
    const read = async () => {
      const r = await fetch(`http://127.0.0.1:${port}/api/agent?${new URLSearchParams({ "location[directory]": project })}`, { headers })
      const body = await r.json(); return body.data ?? body
    }
    let list = []
    for (let i = 0; i < 60; i++) {
      await wait(1000)
      try { list = await read() } catch { continue }
      if (Array.isArray(list) && list.some((a) => a.id.toLowerCase() === "memories")) break
    }
    if (!Array.isArray(list) || !list.length) throw Error("no agent list: " + log.slice(-600))
    await wait(1500)
    if (!during) return await read()
    return await during({ config, read, wait })
  } finally {
    child.kill(); await new Promise((ok) => { child.once("exit", ok); setTimeout(ok, 5000) }); await wait(500)
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }) } catch (e) { console.log("left behind:", root, e.code) }
  }
}

// The last matching rule wins on the host.
const effect = (agent, action) => agent.permissions.filter((p) => (p.action === "*" || p.action === action) && p.resource === "*").at(-1)?.effect
const of = (list, name) => list.filter((a) => a.id.toLowerCase() === name)
let failed = 0
const check = (label, ok, seen) => { if (!ok) failed++; console.log(`${ok ? "ok  " : "FAIL"} ${label}${ok ? "" : `: ${JSON.stringify(seen)}`}`) }

const fresh = await agents({})
for (const name of ["reviewer", "docs", "memories"]) {
  const [a, ...more] = of(fresh, name)
  check(`fresh install lists ${name} once, as a subagent, without a model`, a && !more.length && a.mode === "subagent" && !a.model, a && { id: a.id, mode: a.mode, model: a.model })
}
const reviewer = of(fresh, "reviewer")[0]
check("Reviewer cannot edit, run commands, delegate, script or change the board", ["edit", "shell", "subagent", "execute", "kanban.move", "kanban.hooks_create", "kanban.run-agent", "automation_create", "generate_video"].every((x) => reviewer && effect(reviewer, x) === "deny"), reviewer?.permissions)
check("Reviewer can read", reviewer && effect(reviewer, "read") === "allow", reviewer?.permissions)
for (const [label, a, b] of [["the user's config folder", { "agents/reviewer.md": OWN }, {}], ["the project", {}, { ".opencode/agents/Reviewer.md": OWN }]]) {
  const list = await agents(a, b), own = of(list, "reviewer")
  check(`a Reviewer in ${label} stays exactly as written`, own.length === 1 && own[0].system.trim() === "MINE" && own[0].description === "My own reviewer" && effect(own[0], "shell") === "allow" && effect(own[0], "edit") !== "deny", own.map((x) => ({ id: x.id, d: x.description, s: x.system?.slice(0, 40), p: x.permissions.slice(-6) })))
  check(`the other two still arrive beside it`, of(list, "docs").length === 1 && of(list, "memories").length === 1, list.map((x) => x.id))
}
{
  const list = await agents({}, {}, { agents: { Docs: { disabled: true }, Reviewer: { model: "acme/small" } }, permissions: [{ action: "shell", resource: "*", effect: "allow" }] })
  const r = of(list, "reviewer")[0]
  check("a disabled agent stays away", !of(list, "docs").length, list.map((x) => x.id))
  check("a model chosen for Reviewer is kept with our text", r?.model?.id === "small" && r.system.startsWith("# Reviewer"), r && { model: r.model, s: r.system?.slice(0, 20) })
  check("a global rule that allows commands does not reach Reviewer", r && effect(r, "shell") === "deny", r?.permissions)
  check("no helper agent is left in the list", !list.some((x) => x.id.includes("baseline")), list.map((x) => x.id))
}
{
  const r = of(await agents({}, {}, { agents: { Reviewer: { permissions: [{ action: "shell", resource: "*", effect: "allow" }] } } }), "reviewer")[0]
  check("a rule the user sets for Reviewer itself has the last word, and only that one", r && effect(r, "shell") === "allow" && effect(r, "edit") === "deny" && r.system.startsWith("# Reviewer"), r?.permissions)
}
{
  // ski-game, 2026-12-23: a project that only gave its reviewer the browser was left with an empty agent.
  const rules = [{ action: "browser", resource: "*", effect: "allow" }, { action: "skill", resource: "browser", effect: "allow" }]
  const extra = { action: "demo_tool", resource: "*", effect: "allow" } // the host itself denies the browser when none is connected
  const project = { "opencode.json": JSON.stringify({ permissions: rules, agents: { reviewer: { permissions: [...rules, extra] }, build: { permissions: rules } } }) }
  const list = await agents({}, project)
  const [r, ...more] = of(list, "reviewer")
  check("a project's settings for `reviewer`, without text, reach the shipped Reviewer", r?.id === "Reviewer" && !more.length && r.mode === "subagent" && r.system?.startsWith("# Reviewer") && effect(r, "demo_tool") === "allow" && effect(r, "browser") === "deny" && effect(r, "edit") === "deny" && effect(r, "shell") === "deny", of(list, "reviewer"))
  const mine = of(await agents({ "agents/reviewer.md": OWN.replace("---\n", "---\nname: Reviewer\n") }, project), "reviewer")
  check("they reach the user's own Reviewer the same way, and no empty copy is left", mine.length === 1 && mine[0].system.trim() === "MINE" && mine[0].mode === "subagent" && mine[0].permissions.some((p) => p.action === "demo_tool") && effect(mine[0], "browser") === "deny", mine)
}
{
  const own = (list) => of(list, "reviewer")
  const seen = await agents({}, {}, {}, async ({ config, read, wait }) => {
    mkdirSync(join(config, "agents"), { recursive: true }); writeFileSync(join(config, "agents", "Reviewer.md"), OWN); await wait(4000)
    const added = await read(); rmSync(join(config, "agents", "Reviewer.md")); await wait(4000)
    const removed = await read()
    // A plugin listed after Kanban makes the host apply the user's files again.
    writeFileSync(join(config, "agents", "Reviewer.md"), OWN)
    mkdirSync(join(config, "later"), { recursive: true })
    writeFileSync(join(config, "later", "package.json"), JSON.stringify({ name: "later", version: "1.0.0", type: "module", exports: { ".": "./index.js" } }))
    writeFileSync(join(config, "later", "index.js"), 'export default { id: "later", setup: async () => {} }\n')
    writeFileSync(join(config, "opencode.jsonc"), JSON.stringify({ plugins: [{ package: plugin }, { package: join(config, "later") }] })); await wait(8000)
    return { added, removed, later: await read() }
  })
  const mine = (list) => own(list).length === 1 && own(list)[0].system.trim() === "MINE" && own(list)[0].permissions.filter((p) => p.action === "shell").length === 1
  check("a Reviewer written while running takes over", mine(seen.added), own(seen.added))
  check("ours returns when that file is removed", own(seen.removed).length === 1 && own(seen.removed)[0].system.startsWith("# Reviewer") && effect(own(seen.removed)[0], "shell") === "deny", own(seen.removed))
  check("the user's stays exact after a later plugin loads", mine(seen.later), own(seen.later))
}
console.log(failed ? `${failed} failed` : "all passed"); process.exit(failed ? 1 : 0)