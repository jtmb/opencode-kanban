// Off-screen board captures on Desktop 2.6.4 to 2.6.7 (Windows only), for the visual review of the Kanban panel.
// It uses a private copy of gui/ that replaces only its RPC transport with a fixed made-up board, and a scratch
// profile per capture. The window is never shown.
// Usage (from plugins/kanban): KANBAN_OFFSCREEN_EXE=<opencode-desktop.exe> node tests/board-appearance.mjs <out dir>
//   <state>[:<theme>] ...   state: populated | empty | loading | error | narrow | wide | real; theme: dark (default) | light.
//   swarm | allboards | projectmenu: the populated board with a made-up Swarm (two machines, a chat linked on the
//   second machine), on the board, on the All boards tab, and with the Project menu open.
//   syncing: the populated board while GitHub Sync reports a sync running (the spinner in the sync control's slot).
//   create | find: native card dialogs. detail | detailerror | detailloading: on-demand discussion states.
//   start: the Start session dialog from the Sale banner card. startnode: the same with the made-up Swarm, set to the
//   second machine and its project, with the goal on (startold: its Kanban is too old for a goal; the private copy picks them after begin, since a select's popup is not scriptable).
//   real: a made-up board in the shape of a busy real one: an epic with a long title and 30 subtasks (numbered, some
//   nested, 19 done), a done story with 28 done subtasks, long titles everywhere, comments and an empty Todo.
//   scrolled | detailscrolled | settingsscrolled: a short, narrow window after the wheel turned over the board, a card and
//   Board settings; normalscrolled and widescrolled: the board at 1160 and 1600 wide (the wide one also turns sideways);
//   startscrolled: the Start session dialog in a window too short for it. startnarrow: that dialog in a narrow window.
//   narrowswarm | realnarrow | searchnarrow: a narrow side panel with a Swarm, with the busy board (an empty column on one
//   line) and with the search open. moremenu | viewmenu | filtermenu (and each with "narrow" after it): that menu open.
//   hooksgrants | hooksallowed | hooksaddress: hook permissions before and after the webhook action is allowed, and with only the address allowed. Each scroll state fails unless the panel really moved (owner report, 2026-12-21).
//   longnames<width>: a Swarm with a long project and machine name in a window that wide (for example longnames820).
//   hookswaiting | detailwaiting: a review the hourly limit stopped, in the hook history and as the note on its card.
//   Every capture fails when two things in the header row, or the tabs and the tools beside them, overlap.
// KANBAN_TREE_DIR, when set, keeps each capture's drawn tree there.
// Writes <state>-<theme>.png and fails unless the tree shows the state's expected text and no "Stopped drawing".
// The fixture refuses every server call except `read` (and `syncStatus` in syncing), so the header shows the sync warning (⚠) in every capture.
import { spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createRequire } from "node:module"
const core = createRequire(import.meta.url)("../gui/lib/core.js")
const output = resolve(process.argv[2])
const extraStates = {
  hookstest: ["hooks", "Unchecked:"], hookshistory: ["hooks", "requested changes"], hooksgates: ["hooks", "requested changes"], hookswaiting: ["hooks", "starts by itself"],
  hooksgrants: ["load-grants", "Action off, and destination not allowed."], hooksallowed: ["load-grants", "Both allowed. Hooks can send here."], hooksaddress: ["load-grants", "Action off. This destination is allowed, but nothing is sent."], hooksweb: ["hooks", "HTTPS webhook"],
  hooksmain: ["hooks", "Main agent does Docs"], hooksmainnarrow: ["hooks", "Main agent does Docs"],
  hooksdefaults: ["hooks", "Create a maintenance card"], hooksdefaultsnarrow: ["hooks", "Create a maintenance card"],
  hooks: ["hooks", "Review gate"], hooksnarrow: ["hooks", "Review gate"],
  hooksempty: ["hooks", "Add default hooks"], hookserror: ["hooks", "Offline sample"],
  hooksloading: ["hooks", "Loading hooks"], hookseditor: ["hooks", "Hook name"], hookseditormain: ["hooks", "The chat that delivered the card"],
  list: ["tab-list", "Updated"], timeline: ["tab-timeline", "No dates"],
  settings: ["settings", "Export and import"], settingsnarrow: ["settings", "Export and import"],
  inbox: ["inbox", "No notifications"],
  create: ["new-card", "Estimate (minutes)"], find: ["find", "Search tasks"],
  detail: [null, "Use the short headline"], detailunchecked: [null, "Not checked yet"], detailreasons: [null, "None: "], detailnarrow: [null, "Use the short headline"], detailwaiting: [null, "Review waiting."],
  detailscrolled: [null, "Comments"], settingsscrolled: ["settings", "Export and import"],
  detailerror: [null, "Could not load history"],
  detailloading: [null, "Loading comments and activity"],
}
const CHECKS = {
  full: { at: Date.now() - 7200000, behaviour: "The export keeps the order of the columns, and an empty column is exported too.",
    docs: ["docs/EXPORT.md", "README.md"], docsReason: "", decisions: ["export-keeps-column-order"], decisionsReason: "" },
  reasons: { at: Date.now() - 7200000, behaviour: "The export button has more space around it.",
    docs: [], docsReason: "The button's place is not described in any document.", decisions: [], decisionsReason: "A spacing fix; nothing here has to be remembered." },
}
const MENUS = Object.fromEntries([["moremenu", "more", "Board settings"], ["viewmenu", "view-options", "Compact cards"], ["filtermenu", "filter", "Show subtasks"]]
  .flatMap(([name, key, text]) => [[name, [key, text]], [`${name}narrow`, [key, text]]]))
Object.assign(extraStates, MENUS, { searchnarrow: ["search-toggle", "Close search"] })
const STATES = ["populated", "empty", "loading", "error", "narrow", "wide", "real", "swarm", "allboards", "projectmenu", "narrowswarm", "realnarrow", "syncing", "scrolled", "normalscrolled", "widescrolled", "start", "startnarrow", "startscrolled", "startnode", "startold", "startlink", "startfail", ...Object.keys(extraStates)]
// These sit in the More menu, whose rows the synthetic click driver cannot reach: the private copy answers it instead.
const IN_MORE = ["find", "hooks", "settings"]
const runs = process.argv.slice(3).map((arg) => { const [state, theme = "dark"] = arg.split(":"); return { state, theme } })
const LONG = /^longnames(\d{3,4})$/
if (!runs.length || runs.some(r => !(STATES.includes(r.state) || LONG.test(r.state)) || !["dark", "light"].includes(r.theme))) {
  throw Error(`Choose captures as <state>[:<theme>]; states ${STATES.join(", ")}; themes dark, light`)
}
const exe = process.env.KANBAN_OFFSCREEN_EXE
if (!exe || process.platform !== "win32") throw Error("Requires reviewed Windows Desktop offscreen tooling")
import { createHash } from "node:crypto"
const fingerprint = path => createHash("sha256").update(readFileSync(path)).digest("hex")
const build = fingerprint(exe)
// 2.6.4; 2.6.5 (exe + dll); 2.6.7 (exe + dll); 2.6.6 (exe + dll, the pair Ghost's native-appearance.mjs verifies).
const builds26 = [
  ["df77aa7d5407740a09ab285287034bad9de200862e03eb45a1c9dd30e1d4631a", "81541a9878aeb6b2a0f244a54a266287e5debdfc4e44ddd99df1045053aa1246"],
  ["8a25c284c6afd9b80e91431f09e40ad6d798a314d30d32b640884476385de61e", "239194c79771b78632092d711a85d1be479f5562d0b9e0ad41a7de4186103176"],
  ["03133456be9031ada603d87f7870cfbf937683bb932ed18cd2a9184672f1469c", "f03a099f7c0edc8242440ab5b764c938c85ce4c3fea2c651c099d6eb81fd13d9"],
  // The 2.6.6 rebuild with the Voice buttons.
  ["60ef79749463a6bb61c1deefbd6e1e5544b7af9191ae92f162cf9231b76180b7", "41c1d75a16f2c2c80c319d478ac10bde4502b7ff1fd9852f75d5d7fab21c1bda"],
  // 2.7.0.
  ["f3d5448977841ee755cbd27a1e5d16c5f3bf53bf97bc715ff47cf3d2fa1fd18e", "76b228db013be587f07ba5fdd281984e09baec2b1c7172012bacc0cf1b8526d1"],
]
if (build !== "159679557eea622fbd54879b829e5bac28a61c72bfbd029df26b20257bf9b3d8" &&
    !builds26.some(([e, d]) => build === e && fingerprint(exe.replace(/\.exe$/i, ".dll")) === d)) throw Error("Wrong build")
let board = core.emptyBoard()
let serial = 0
function add(title, columnId, rest = {}) {
  const result = core.createCard(board, { title, columnId, ...rest }, {
    id: () => `sample-${++serial}`, now: () => "2026-12-10T10:00:00.000Z", actor: "demo",
  })
  board = result.board
  return result.card.id
}
// Due dates relative to the day of the capture, in the shape of assets/readme/board.png: three due soon, one overdue.
const day = (offset) => { const d = new Date(); d.setDate(d.getDate() + offset); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}` }
const timelineSample = process.env.KANBAN_TIMELINE_SAMPLE === "1"
add("Discount codes in checkout", "todo", { assignee: "Dana", priority: "high", dueDate: day(5),
  ...(timelineSample ? { startDate: day(2) } : {}) })
add("Sale email draft", "todo", { assignee: "Sam", priority: "low", dueDate: day(4) })
const parentId = add("Spring sale landing page", "in_progress", { assignee: "Dana", priority: "high", issueType: "story", dueDate: day(2) })
add("Mobile hero image", "todo", { parentId, assignee: "Dana" })
add("Sale grid layout", "in_progress", { parentId, assignee: "Dana" })
add("Countdown timer", "done", { parentId, assignee: "Dana" })
add("Cart total rounding bug", "in_progress", { assignee: "Lee", priority: "critical", issueType: "bug", dueDate: day(-1) })
const findSample = process.env.KANBAN_FIND_SAMPLE
const banner = add("Sale banner copy", "review", { priority: "medium",
  ...(findSample ? { description: "Before🚀" + "new ".repeat(9) + "an Beta is" + " now".repeat(9) + "🚀after" } : {}) })
// The Swarm states link this card to a chat on the second machine, so its status row shows.
const swarmBoard = { ...board, cards: board.cards.map((card) => card.id !== banner ? card : { ...card, sessions: [{ sessionID: "ses_lab", server: "opencode-swarm:lab", title: "Write the banner", createdAt: "2026-12-10T10:00:00.000Z" }] }) }
const SWARM_VALUE = {
  version: 2, signal: "live", ops: "rpc", at: 1, executor: {},
  nodes: [{ id: "local", name: "This computer", local: true, enabled: true, labels: [], health: "healthy", healthy: true, capabilities: {}, running: 0, waiting: 0, slots: 2 },
    { id: "opencode-swarm:lab", name: "Lab", local: false, enabled: true, labels: [], health: "healthy", healthy: true, capabilities: {}, running: 1, waiting: 0, slots: 2 }],
  projects: [
    { node: "local", nodeName: "This computer", id: "prj_shop", name: "shop", worktree: "C:/work/shop" },
    { node: "local", nodeName: "This computer", id: "prj_docs", name: "docs", worktree: "C:/work/docs" },
    { node: "opencode-swarm:lab", nodeName: "Lab", id: "prj_api", name: "api", worktree: "/srv/api" },
  ],
  sessions: [{ server: "opencode-swarm:lab", sessionID: "ses_lab", state: "running" }],
}
const SWARM_STATES = ["swarm", "narrowswarm", "allboards", "projectmenu", "startnode", "startold"]
// The Start session dialog's choices, made up. startold: a machine whose Kanban is too old for a goal.
const CHOICES = {
  agents: [{ id: "build", name: "Build", description: "", model: null }, { id: "plan", name: "Plan", description: "", model: null }],
  models: [{ providerID: "acme", id: "swift-2", name: "Swift 2", variants: ["high", "max"] }],
  defaultModel: { providerID: "acme", id: "swift-2" },
}
// The "real" board: long titles and many subtasks, the shape the owner's live board has (2026-12-19).
const realBoard = (() => {
  const saved = board
  board = core.emptyBoard()
  const epic = add("Acme Web - Follow-ups, icon hover labels and moving projects between Fleet machines", "in_progress", { issueType: "epic" })
  const open = ["07 · Update Acme Web on every machine after the release", "09 · Office PC - Update and restart the installed plugins", "Kanban - Programmable hooks on card moves", "Automations - Side panel parity with the legacy page"]
  for (const t of open) add(t, "in_progress", { parentId: epic })
  const twelve = add("12 · Acme Web - Memory and the platform 2.6 migration", "in_progress", { parentId: epic })
  for (const t of ["12.2 · Kanban - platform 2.6 GUI", "12.3 · Orchestration - platform 2.6 GUI", "12.4 · Goal Enhancements - platform 2.6 GUI", "12.5 · Acme Web - Other plugins on platform 2.6"]) add(t, "in_progress", { parentId: twelve })
  const six = add("06 · Fleet - Move a whole project between machines", "in_progress", { parentId: epic, priority: "high" })
  for (const t of ["06.9 · Fleet - Project move to the second machine", "06.8 · Fleet - Project move UI in the side panel"]) add(t, "in_progress", { parentId: six })
  for (let i = 1; i <= 7; i++) add(`06.${i} · Fleet - Project move step ${i} with a long description title`, "done", { parentId: six })
  for (const t of ["12.1 · Acme Web - platform 2.6 impact review", "12.6 · Acme Web - Disk space cleanup", "10 · This PC - Fix the stale plugin copies", "01 · Assistant - Harden the backup path", "02 · Plugin Logs - Review follow-ups", "04 · Acme Web - UX vision review rule", "03 · Kanban - Re-stamp the build id", "11 · Side panels - Automatic width", "08 · Plugin Logs - Live page", "05 · All plugins - Every icon names itself on hover"]) add(t, "done", { parentId: epic })
  add("Kanban - Restore parity after the Rust rework", "done", { parentId: epic, assignee: "Sam" })
  const story = add("voice-app - Desktop Live conversation and read-aloud on one release", "done", { issueType: "story", priority: "high" })
  for (let i = 1; i <= 28; i++) add(`D${i} - Live conversation step ${i} with a reasonably long title`, "done", { parentId: story })
  add("B1 - Board on server and agent tools", "done", { issueType: "story" })
  const result = board
  board = saved
  return result
})()
// More columns than fit, so the board also scrolls sideways.
const wideBoard = ["Design", "Testing", "Blocked", "Shipped"].reduce((b, name) => { const next = core.addColumn(b, name); return next.board || next }, realBoard)
/** The drawn boxes that overlap: the name against the actions, each action against the next, the tabs against the tools. */
function overlaps(tree) {
  const boxes = new Map()
  const walk = (node) => {
    if (!node || typeof node !== "object") return
    if (typeof node.path === "string" && Array.isArray(node.rect)) {
      const at = node.path.match(/\/(header\/header-content|toolbar)\/(.+)$/)
      if (at && node.path.includes("/side-body")) boxes.set(at[2], node.rect)
    }
    Object.values(node).forEach(walk)
  }
  walk(tree)
  const actions = ["sync-control", "inbox-control", "more", "new-card"].map((key) => `header-actions/${key}`)
  const tabs = [...boxes.keys()].filter((key) => /^views\/tab-[^/]+$/.test(key))
  const names = [...boxes.keys()].filter((key) => key.startsWith("heading/"))
  const pairs = [...names.map((key) => [key, "header-actions"]), ...actions.slice(1).map((key, i) => [actions[i], key]), ...tabs.map((key) => [key, "tools"])]
  // Boxes on different rows never clash, whatever their left and right edges.
  const clash = ([ax, ay, aw, ah], [bx, by, bw, bh]) => ax + aw > bx + 0.5 && bx + bw > ax + 0.5 && ay + ah > by + 0.5 && by + bh > ay + 0.5
  return pairs.filter(([a, b]) => boxes.has(a) && boxes.has(b) && clash(boxes.get(a), boxes.get(b)))
    .map(([a, b]) => `${a} ends at ${boxes.get(a)[0] + boxes.get(a)[2]}, ${b} starts at ${boxes.get(b)[0]}`)
}
const GRANTS = ["hooksgrants", "hooksallowed", "hooksaddress"]
mkdirSync(output, { recursive: true })
const root = mkdtempSync(join(tmpdir(), "board-look-"))
try {
  const dir = join(root, "plugins", "opencode-kanban")
  cpSync(new URL("../gui/", import.meta.url), dir, { recursive: true })
  const driver = join(root, "plugins", "zz-capture")
  mkdirSync(driver)
  writeFileSync(join(driver, "plugin.toml"), 'id = "zz-capture"\nname = "Capture"\nversion = "0.1.0"\ncontract = "1.22"\n')
  writeFileSync(join(driver, "init.js"), `module.exports = require("@opencode/plugin").defineWindow(ctx => {
    ctx.GetService("Commands").Run("opencode-kanban.open")
  })`)
  const rpc = join(dir, "lib", "rpc.js")
  const transport = readFileSync(rpc, "utf8")
  const init = join(dir, "init.js")
  const original = readFileSync(init, "utf8")
  const syncView = join(dir, "lib", "sync-page-view.js")
  const view = readFileSync(syncView, "utf8")
  const swarmFile = join(dir, "lib", "swarm.js")
  const swarmSource = readFileSync(swarmFile, "utf8")
  const controllerFile = join(dir, "lib", "controller.js")
  const controllerSource = readFileSync(controllerFile, "utf8")
  const MORE = 'const picked = await Menu.OpenAsync({ anchorKey, label: "More"'
  if (!controllerSource.includes(MORE)) throw Error("lib/controller.js changed: update the capture's More menu stand-in")
  const starterFile = join(dir, "lib", "start-dialog.js")
  const starterSource = readFileSync(starterFile, "utf8")
  const BEGIN = "editor.SetText(core.sessionPrompt(card))\n      reload()"
  if (!starterSource.includes(BEGIN)) throw Error("lib/start-dialog.js changed: update the capture's node pick")
  const projectsFile = join(dir, "lib", "projects.js")
  const projectsSource = readFileSync(projectsFile, "utf8")
  const NAMES = "return { name: parts.name, where: [parts.node,"
  if (!projectsSource.includes(NAMES)) throw Error("lib/projects.js changed: update the capture's long names")
  const LIVE = "live = Contracts && typeof Contracts.Use === \"function\" ? Contracts.Use(CONTRACT_ID) : null"
  if (!swarmSource.includes(LIVE)) throw Error("lib/swarm.js changed: update the capture's Swarm stand-in")
  for (const { state, theme } of runs) {
    if (timelineSample) {
      const file = join(dir, "lib", "panel.js")
      writeFileSync(file, readFileSync(file, "utf8").replace("state: controller.state,", 'state: Object.assign({}, controller.state, { view: "timeline" }),'))
    }
    if (state === "find" && findSample) {
      const file = join(dir, "lib", "find-dialog.js")
      writeFileSync(file, readFileSync(file, "utf8").replaceAll('query = ""', 'query = "  beta  "').replace('editor.SetText("")', 'editor.SetText(query)'))
    }
    const name = `${state}-${theme}`
    // Show the actual owner section on the private renderer's panel surface.
    writeFileSync(syncView, GRANTS.includes(state) ? view + "\nmodule.exports.permissionSections = (page, p) => ui.col({ key: 'permissions', gap: 16 }, [hookSection(page, p), webhookSection(page, p)])\n" : view)
    writeFileSync(init, GRANTS.includes(state) ? original.replace("renderPanel(entry, props, env(() => now))",
      `require("./lib/sync-page-view").permissionSections({ owner: () => true, hookPermissions() {} },
        { permissions: ${state === "hooksaddress" ? '{ grants: ["starter"], destinations: ["https://events.example.org/kanban"], candidates: ["https://events.example.org/kanban"] }' : state === "hooksallowed" ? '{ grants: ["starter", "webhook"], destinations: ["https://events.example.org/kanban"], candidates: ["https://events.example.org/kanban", "https://chat.example.org/team"] }' : '{ grants: ["starter"], destinations: [], candidates: ["https://events.example.org/kanban"] }'} })`) : original)
    const wanted = extraStates[state]?.[0]
    writeFileSync(controllerFile, IN_MORE.includes(wanted) ? controllerSource.replace(MORE, `const picked = ${JSON.stringify(wanted)} || await Menu.OpenAsync({ anchorKey, label: "More"`) : controllerSource)
    const profile = join(root, name)
    mkdirSync(profile)
    const long = LONG.exec(state)
    const swarmOn = SWARM_STATES.includes(state) || !!long
    writeFileSync(projectsFile, long ? projectsSource.replace(NAMES, 'return { name: "storefront-checkout", where: ["OFFICE-WORKSTATION-7",') : projectsSource)
    // Only the Swarm states see a Swarm: its contract is a fixed made-up value, followed "live".
    // startnode: the second machine and its project, as a person picks them with Run on and Project on node.
    // The card and dialog both use start-session. Give the synthetic click driver a unique target.
    writeFileSync(starterFile, state === "startlink" || state === "startfail"
      ? starterSource.replace('key: "start-session"', 'key: "submit-launch"')
      : state === "startnode" || state === "startold"
      ? starterSource.replace(BEGIN, `${BEGIN}\n      api.setNode("opencode-swarm:lab"); api.setProject("/srv/api")${state === "startnode" ? "; api.setGoal(true)" : ""}`)
      : starterSource)
    writeFileSync(swarmFile, swarmOn ? swarmSource.replace(LIVE, `live = { State: () => "active", Get: () => (${JSON.stringify(SWARM_VALUE)}), Generation: () => 1 }`) : swarmSource)
    const payload = { version: 1, projectID: "demo", doc: core.encodeBoard(state === "empty" ? core.emptyBoard() : state === "widescrolled" ? wideBoard : state === "real" || state === "realnarrow" || /^(normal|wide)?scrolled$/.test(state) ? realBoard : swarmOn ? swarmBoard : board) }
    let history = ""
    if (state.startsWith("detail")) {
      payload.commentCounts = JSON.stringify([[banner, 1]])
      const discussion = core.addComment(board, banner, state === "detailwaiting" ? "Review waiting. This board has started 12 agents in the last hour, which is its limit. The review starts by itself at about 2026-12-10 11:05 UTC if the card is still in Review. Nobody needs to move the card." : "Use the short headline", {
        id: () => `sample-${++serial}`, now: () => "2026-12-10T10:05:00.000Z", actor: state === "detailwaiting" ? "Kanban hooks" : "Dana",
      }).board
      const response = { version: 1, projectID: "demo", doc: JSON.stringify({ check: state === "detailunchecked" ? null : CHECKS[state === "detailreasons" ? "reasons" : "full"], comments: discussion.comments, activity: [] }) }
      const result = state === "detailerror" ? "throw Error('Offline')" : state === "detailloading" ? "return new Promise(() => {})" : `return ${JSON.stringify(response)}`
      history = `if (input.history === ${JSON.stringify(banner)}) { ${result} } `
    }
    const read = state === "error" ? "throw Error('The server did not answer in time')" : state === "loading" ? "return new Promise(() => {})" : `${history}return ${JSON.stringify(payload)}`
    // syncing: GitHub Sync reports a sync running, so the header shows its spinner in the fixed slot (owner, 2026-12-19).
    const sync = state === "syncing" ? `if (method === "syncStatus") return { status: { state: "syncing", conflicts: 0 } }\n    ` : ""
    const choices = state.startsWith("start")
      ? `if (method === "sessionChoices" || method === "targetChoices") return Object.assign(${JSON.stringify(CHOICES)}, { goal: ${state !== "startold"} })\n    `
      : ""
    const launch = state === "startlink" ? `if (method === "startSession") return { sessionID: "ses_sample" };\n    ` : ""
    const hooks = state === "hooksempty" ? [] : [
      { id: "review-gate", enabled: true, trigger: { type: "card.moved", to: "review" }, conditions: [], actions: [{ type: "starter", agent: "Reviewer" }] },
      { id: "sample", name: "Release checklist", enabled: false, trigger: { type: "card.moved", from: "todo", to: "in_progress" },
        conditions: [{ field: "priority", value: "high" }], actions: [{ type: "create-subtask", title: "Verify the release notes" }] },
    ]
    if (state.startsWith("hooksmain")) hooks[1] = { id: "docs", enabled: true, trigger: { type: "card.done" }, conditions: [], actions: [{ type: "starter", agent: "Docs" }] }
    if (state.startsWith("hooksmain")) hooks.push({ id: "own", name: "Update the changelog", enabled: true, trigger: { type: "card.moved", to: "review" }, conditions: [],
      actions: [{ type: "run-agent", agent: "Inspector", target: "new", prompt: "Update the changelog for {{card.id}}" }] })
    // The two default hooks as a new board has them.
    if (state.startsWith("hooksdefaults")) hooks.splice(1, 1, ...[["tidy", "Tidy"]].map(([id, agent]) =>
      ({ id, enabled: true, trigger: { type: "card.done", includeEpicCompletion: true }, conditions: [], actions: [{ type: "starter", agent }] })))
    if (state.startsWith("hookseditor")) hooks[1].actions = [{ type: "run-agent", agent: "Inspector", target: "linked", prompt: "Check {{card.title}}",
      ...(state === "hookseditormain" && { runner: "main" }) }]
    if (state === "hooksweb") hooks[1].actions = [{ type: "webhook", url: "https://events.example.org/kanban" }]
    if (state === "hookstest") {
      hooks[1].enabled = true
      hooks[1].actions = [{ type: "move", column: "review" }, { type: "run-agent", agent: "Inspector", target: "new", prompt: "Check" }]
    }
    if (state === "hookshistory" || state === "hookswaiting") hooks.splice(1)
    const runs = hooks.length ? [{ hookId: "review-gate", status: "success", cardId: "sample-42", event: "card.moved",
      durationMs: 73, started: "2026-12-20T12:00:00Z", sessionID: "ses_example", tokens: 123 }] : []
    if (state === "hookshistory" || state === "hooksgates") runs.unshift(
    { hookId: "reviewer-approval", status: "passed", cardId: banner, event: "card.moved", started: new Date(Date.now() - 300000).toISOString(), durationMs: 0 },
    { hookId: "reviewer-approval", status: "blocked", cardId: banner, event: "card.moved", started: new Date(Date.now() - 2400000).toISOString(), durationMs: 0,
      reason: "The Reviewer requested changes on this card's latest delivery. Move it to In Progress, fix them, and deliver it again." },
    { hookId: "delivery-check", status: "blocked", cardId: banner, event: "card.moved", started: new Date(Date.now() - 7200000).toISOString(), durationMs: 0,
      reason: "This card has no passing delivery_check. Run the project's check on the final files, call delivery_check with this card in cards, then move the card." })
  if (state === "hookswaiting") Object.assign(runs[0], { status: "skipped", sessionID: undefined, tokens: undefined, reason: "hourly limit; starts by itself at about 2026-12-20 12:40 UTC" })
    const preview = { execution: "blocked", blockedActions: ["move"], missingGrants: [], runtimeChecks: ["kanban.run-agent"] }
    const hookResponse = state === "hookserror" ? "" : state === "hooksloading" ? 'if (method === "hooks") return new Promise(() => {});' :
      `if (method === "hooks") return JSON.parse(input.request).kind === "test" ? ${JSON.stringify({ result: JSON.stringify({ preview }) })} : ${JSON.stringify({ result: JSON.stringify({ revision: 1, hooks, runs, defaults: state !== "hooksempty", runners: true, gates: { "delivery-check": true, "reviewer-approval": state !== "hooksempty" } }) })};`
    writeFileSync(rpc, transport.replace("const response = await Server.RpcAsync(id, method, input, opts)", `if (method === "read") { ${read} }\n    ${hookResponse}${sync}${choices}${launch}throw Error("Offline sample")`))
    const env = { OPENCODE_NO_LOCAL_SERVER: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", RUNE_DIRS_ROOT: profile }
    for (const k of ["SystemRoot", "WINDIR", "PATH", "COMSPEC"]) env[k] = process.env[k]
    for (const k of ["HOME", "USERPROFILE", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA", "OPENCODE_CONFIG_DIR", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) env[k] = profile
    // Synthetic pointer inside the session header's Board action at the default scene size.
    const events = process.env.KANBAN_TOPBAR_HOVER === "1" && ["populated", "empty"].includes(state)
      ? [{ t: 1, type: "move", x: 410, y: 69 }]
      : state === "allboards" ? [{ t: 1, type: "click", key: "tab-all" }]
      : extraStates[state] ? [{ t: 1, type: "click", key: IN_MORE.includes(extraStates[state][0]) ? "more" : extraStates[state][0] || `card:${banner}` }]
      : /^(normal|wide)?scrolled$/.test(state) ? []
      : state === "projectmenu" ? [{ t: 1, type: "click", key: "project-menu" }]
      : state.startsWith("start") ? [{ t: 1, type: "click", key: `card:${banner}` }, { t: 2, type: "click", key: "start-session" }] : null
    if (state === "startscrolled" || state === "startnarrow") events.push({ t: 1.5, type: "scroll", x: 600, y: 350, dy: state === "startscrolled" ? -750 : -550 })
    events?.sort((a, b) => a.t - b.t)
    // The card is below the fold in a short or narrow window: turn the board first.
    if (state === "startscrolled" || state === "startnarrow") events.unshift({ t: 0.5, type: "scroll", x: 600, y: state === "startscrolled" ? 380 : 600, dy: state === "startscrolled" ? -500 : -400 })
    const script = join(profile, "script.json")
    if (state === "hookstest") events.push({ t: 2, type: "click", key: "edit:sample" }, { t: 3, type: "click", key: "test-hook" })
    if (state.startsWith("hookseditor") || state === "hooksweb") events.push({ t: 2, type: "click", key: "edit:sample" })
    if (state === "startlink" || state === "startfail") events.push({ t: 3, type: "click", key: "goal-switch" }, { t: 4, type: "click", key: "submit-launch" })
    if (state.endsWith("scrolled")) events.push({ t: 3, type: "scroll", x: state === "detailscrolled" || state === "widescrolled" ? 1000 : 600, y: state === "startscrolled" ? 200 : 500, dy: -400 })
    if (state === "widescrolled") events.push({ t: 4, type: "scroll", x: 1000, y: 500, dx: -400 })
    if (events) writeFileSync(script, JSON.stringify(events))
    const size = long ? `${long[1]}x800` : state === "startscrolled" ? "820x440" : state === "startnarrow" ? "820x800" : state === "normalscrolled" ? "1160x700" : state === "widescrolled" ? "1600x700" : state === "detailscrolled" ? "1400x700" : state.endsWith("scrolled") ? "820x700" : /^hooks.*narrow$/.test(state) || state === "hookstest" ? "820x1100" : state.startsWith("hooks") ? "1160x1100" :
      state === "find" && findSample === "narrow" ? "820x800" :
      state === "detailnarrow" || state === "settingsnarrow" ? "820x1600" : state.startsWith("detail") ? "1400x1600"
      : state.includes("narrow") ? "820x800" : state === "wide" || state.startsWith("start") ? "1600x800" : "1160x800"
    const result = spawnSync(exe, ["--snap", join(output, `${name}.png`), "--theme", theme,
      "--size", size, "--plugin-dir", join(root, "plugins"), "--scene", "streaming", "--at", events ? String(events[events.length - 1].t + (state === "startlink" || state === "startfail" ? 0.6 : state.startsWith("start") ? 3 : 1)) : "0.5", "--tree", join(profile, "tree.json"), ...(events ? ["--script", script] : [])],
    { env, cwd: profile, windowsHide: true, timeout: 30000, encoding: "utf8" })
    console.log(name, result.status)
    if (result.status !== 0) throw result.error || Error(result.stderr.slice(-400))
    const tree = readFileSync(join(profile, "tree.json"), "utf8")
    if (state === "startlink" || state === "startfail") {
      const success = state === "startlink"
      if (tree.includes("Stopped drawing") || tree.includes("Start a session from this card") === success ||
          !tree.includes(success ? "Retry link" : "Offline sample")) throw Error(`Unexpected launch result: ${name}`)
      continue
    }
    if (process.env.KANBAN_TREE_DIR) writeFileSync(join(process.env.KANBAN_TREE_DIR, `${name}.tree.json`), tree)
    const expected = extraStates[state]?.[1] || { loading: "Loading board", error: "did not answer in time", empty: "No cards" }[state] || { real: "Acme Web - Follow-ups", scrolled: "Acme Web - Follow-ups", normalscrolled: "Acme Web - Follow-ups", widescrolled: "Acme Web - Follow-ups", startnarrow: "Start session", startscrolled: "Start session", swarm: "Running", narrowswarm: "This computer", realnarrow: "Acme Web - Follow-ups", allboards: "No board yet", projectmenu: "Refresh projects", syncing: "Syncing", start: "A new chat opens in this project", startnode: "The goal is the prompt below", startold: "Start with goal cannot be used here" }[state] || "Mobile hero image"
    const clash = overlaps(JSON.parse(tree))
    if (clash.length) throw Error(`${name} overlaps: ${clash.join("; ")}`)
    if (state.endsWith("scrolled")) {
      const key = { scrolled: "board-scroll", detailscrolled: "detail-body", settingsscrolled: "settings-body", normalscrolled: "board-scroll", widescrolled: "board-scroll", startscrolled: "body" }[state]
      const find = (node) => !node || typeof node !== "object" ? undefined : node.key === key && node.scroll ? node : Object.values(node).map(find).find(Boolean)
      const moved = find(JSON.parse(tree))
      console.log(name, "scrolled", JSON.stringify(moved && moved.scroll))
      if (!moved || moved.scroll[1] <= 0 || (state === "widescrolled" && moved.scroll[0] <= 0)) throw Error(`${name} did not scroll: ${JSON.stringify(moved && moved.scroll)}`)
    }
    if (!tree.includes(expected) || tree.includes("Stopped drawing")) throw Error(`Missing ${expected} in ${state}`)
  }
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 })
}
