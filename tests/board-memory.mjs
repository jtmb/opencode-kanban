// Off-screen memory check of the board panel on Desktop 2.6.4 (Windows only), with no server and made-up data.
// The window script has a 64 MB limit; the live panel stopped with "Execution exceeded its memory limit of 67108864
// bytes" when two chats of one project held a 7 MB board each (2026-12-19).
//
//   $env:KANBAN_OFFSCREEN_EXE = "$env:LOCALAPPDATA\Programs\ai.opencode.desktop\opencode-desktop.exe"
//   node tests/board-memory.mjs [chats=2] [comments=4235]
//
// Draws a board in the shape of the busiest real one (470 cards, `comments` comments of about 1.1 KB, 6,647 activity
// entries; about 7.5 MB of document at 4,235 comments) while `chats` chats of the same project have shown it, and
// fails if any panel stops drawing. The comments and activity are built inside the stand-in at run time so the script
// itself stays small. Exits 0 when the board draws.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { createHash } from "node:crypto"
import { panelSummary } from "../src/panel-summary.ts"

const chats = Number(process.argv[2] || 2)
const comments = Number(process.argv[3] || 4235)
if (!(chats >= 1 && comments >= 0)) throw Error("Usage: node tests/board-memory.mjs [chats>=1] [comments>=0]")
const exe = process.env.KANBAN_OFFSCREEN_EXE
if (!exe || process.platform !== "win32") throw Error("Requires reviewed Windows Desktop 2.6.4 offscreen tooling")
if (createHash("sha256").update(readFileSync(exe)).digest("hex") !== "159679557eea622fbd54879b829e5bac28a61c72bfbd029df26b20257bf9b3d8") throw Error("Wrong build")
const core = createRequire(import.meta.url)(resolve("gui/lib/core.js"))

let board = core.emptyBoard()
let serial = 0
const add = (title, columnId, rest = {}) => {
  const result = core.createCard(board, { title, columnId, ...rest }, { id: () => `c-${++serial}`, now: () => "2026-12-10T10:00:00.000Z", actor: "demo" })
  board = result.board
  return result.card.id
}
const columns = ["todo", "in_progress", "review", "done"]
let epic
for (let i = 0; i < 470; i++) {
  if (i % 40 === 0) epic = add(`Epic ${i} with a long title that wraps across several lines of the card`, "in_progress", { issueType: "epic", description: "D ".repeat(400) })
  else add(`Card ${i} - a made-up task title of a usual length`, columns[i % 4], { parentId: i % 3 ? epic : undefined, priority: "medium", description: "x ".repeat(300) })
}
// Project on the server side of the transport, not inside the memory-limited window.
const ids = board.cards.map(c => c.id)
board.activity = []
for (let i = 0; i < comments; i++) board.comments.push({ id: "cm-" + i, cardId: ids[i % ids.length], parentId: null, author: "me", body: "Made-up note " + i + ". " + "lorem ipsum dolor sit amet ".repeat(40), reactions: {}, createdAt: "2026-12-10T10:00:00.000Z", editedAt: null })
for (let i = 0; i < 6647; i++) board.activity.push({ id: "ac-" + i, cardId: ids[i % ids.length], actor: "demo-actor", type: "moved", payload: { from: "todo", to: "in_progress", note: "x".repeat(80) }, at: "2026-12-10T10:00:00.000Z" })
const payload = { version: 1, projectID: "demo", ...panelSummary(board) }
console.log(`full ${Buffer.byteLength(core.encodeBoard(board))} bytes; panel ${Buffer.byteLength(JSON.stringify(payload))} bytes`)

const root = mkdtempSync(join(tmpdir(), "board-memory-"))
try {
  const plugins = join(root, "plugins")
  const dir = join(plugins, "opencode-kanban")
  cpSync(resolve("gui"), dir, { recursive: true })
  const rpc = join(dir, "lib", "rpc.js")
  const CALL = "const response = await Server.RpcAsync(id, method, input, opts)"
  const transport = readFileSync(rpc, "utf8")
  if (!transport.includes(CALL)) throw Error("lib/rpc.js changed: update the stand-in")
  writeFileSync(rpc, transport.replace(CALL, `if (method === "read" && input.panel) return ${JSON.stringify(payload)}\n    throw Error("Offline sample")`))
  // The other chats of the same project, as when the owner has switched between them: each asks for its board.
  const init = join(dir, "init.js")
  const START = /\n(\s*)entry\.session\.start\(\)\r?\n/
  const source = readFileSync(init, "utf8")
  if (!START.test(source)) throw Error("init.js changed: update the stand-in")
  if (chats > 1) writeFileSync(init, source.replace(START, (m) => `${m}    if (!String(sessionId).startsWith("ses_more")) task.defer(() => { for (let i = 1; i < ${chats}; i++) createBoard("ses_more" + i, directory) })\n`))
  const driver = join(plugins, "zz-capture")
  mkdirSync(driver)
  writeFileSync(join(driver, "plugin.toml"), 'id = "zz-capture"\nname = "Capture"\nversion = "0.1.0"\ncontract = "1.22"\n')
  writeFileSync(join(driver, "init.js"), 'module.exports = require("@opencode/plugin").defineWindow(ctx => { ctx.GetService("Commands").Run("opencode-kanban.open") })')
  const profile = join(root, "profile")
  mkdirSync(profile)
  const env = { OPENCODE_NO_LOCAL_SERVER: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", RUNE_DIRS_ROOT: profile }
  for (const k of ["SystemRoot", "WINDIR", "PATH", "COMSPEC"]) env[k] = process.env[k]
  for (const k of ["HOME", "USERPROFILE", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA", "OPENCODE_CONFIG_DIR", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) env[k] = profile
  const result = spawnSync(exe, ["--snap", join(root, "snap.png"), "--theme", "dark", "--size", "1160x800", "--plugin-dir", plugins,
    "--scene", "streaming", "--at", "8", "--tree", join(profile, "tree.json")], { env, cwd: profile, windowsHide: true, timeout: 180000, encoding: "utf8" })
  if (result.status !== 0) throw result.error || Error(result.stderr.slice(-400))
  const tree = readFileSync(join(profile, "tree.json"), "utf8")
  if (process.env.KANBAN_MEMORY_PNG) cpSync(join(root, "snap.png"), process.env.KANBAN_MEMORY_PNG)
  const stopped = tree.match(/Stopped drawing[^"]*/)
  const drawn = tree.includes("Card 1 - a made-up task")
  console.log(`chats ${chats}, comments ${comments}: ${stopped ? stopped[0] : drawn ? "the board draws" : "the board is not drawn"}`)
  if (stopped || !drawn) process.exitCode = 1
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 })
}
