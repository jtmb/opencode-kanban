// OpenCode 2.6 migration, plan item K5: the Start session dialog in the Psychoscript GUI (gui/lib/start-dialog.js,
// the `start` dialog in gui/init.js): the server's choices (agents, models, efforts, the goal command), the prompt and
// goal checks, the server's startSession, then the link on the card and the chat's tab. Loads gui/ through the
// vendored host stub at the ES2019 library level with a fake server; synthetic data only.
// Run: node --test tests/gui_start.test.mjs   (bun test runs it too)
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)
const { createHost, findByKey, fire, textOf } = require("./psychoscript-host.cjs")
const gui = join(dirname(fileURLToPath(import.meta.url)), "..", "gui")
const core = require(join(gui, "lib", "core.js"))

const settle = async (rounds = 16) => { for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve)) }
const KEY = "ses_start\n/work/app"
const CHOICES = {
  agents: [{ id: "build", name: "Build", description: "", model: null }, { id: "plan", name: "Plan", description: "", model: { providerID: "anthropic", id: "sonnet" } }],
  models: [
    { providerID: "anthropic", id: "opus", name: "Opus", variants: ["high", "max"] },
    { providerID: "anthropic", id: "sonnet", name: "Sonnet", variants: [] },
  ],
  defaultModel: { providerID: "anthropic", id: "opus" },
  goal: true,
}

function fixture(options = {}) {
  const e = { now: () => "2026-12-10T10:00:00.000Z", id: (() => { let i = 0; return () => `st-${++i}` })(), actor: "tester" }
  const result = core.createCard(core.emptyBoard(), {
    title: options.title || "Write the spec", columnId: "todo",
    description: options.description !== undefined ? options.description : "Cover the API.",
  }, e)
  return { board: result.board, card: result.card }
}

function fakeServer(board, options) {
  let doc = core.encodeBoard(board)
  let version = 1
  const calls = []
  const e = core.defaultEnv("tester")
  const answer = (output) => ({ ok: true, status: 200, json: { output }, text: "" })
  const refuse = (message) => ({ ok: false, status: 400, json: { type: "board_error", message }, text: "" })
  return {
    calls,
    links: () => core.decodeBoard(doc).board.cards[0].sessions,
    release: () => options.hold.release(),
    async RpcAsync(rpcId, method, input, scope) {
      calls.push({ method, input, scope })
      if (method === "targetChoices" && options.targetMissing) return { ok: false, status: 404, json: null, text: "" }
      if (method === "targetChoices" && options.targetBusy) return { ok: false, status: 503, json: null, text: "" }
      if (method === "targetChoices") return answer(Object.assign({}, CHOICES, { agents: [{ id: "review", name: "Review", description: "", model: null }], goal: !options.oldNode }))
      if (method === "targetStart") {
        // No Kanban in that project: nothing answers the RPC there.
        if (options.targetMissing) return { ok: false, status: 404, json: null, text: "" }
        return answer(input.goal && options.goalFails ? { sessionID: "ses_remote", goalError: "goal refused" } : { sessionID: "ses_remote" })
      }
      if (method === "read") return answer({ projectID: "proj-1", doc, version })
      if (method === "agents") return answer({ agents: [] })
      if (method === "sessionChoices") return options.choicesFail ? refuse("no registries") : answer(options.noGoal ? Object.assign({}, CHOICES, { goal: false }) : CHOICES)
      if (method === "startSession") {
        if (options.hold) await new Promise((resolve) => { options.hold.release = resolve })
        if (options.startFails) return refuse("The server is busy.")
        if (options.advance) version++
        return answer(input.goal && options.goalFails ? { sessionID: "ses_new", goalError: "goal refused" } : { sessionID: "ses_new" })
      }
      if (method === "mutate") {
        const change = input.op.change
        if (change.kind !== "linkSession") return refuse(`no ${change.kind}`)
        if (options.race) {
          options.race = false
          version++
        }
        if (input.op.version !== version) return refuse("Board changed.")
        if (options.linkFails) return refuse("Link unavailable.")
        doc = core.encodeBoard(core.linkSession(core.decodeBoard(doc).board, change.id, change.link, e))
        version++
        if (options.lostReply) return refuse("Reply lost.")
        return answer({ doc, version })
      }
      return refuse("no")
    },
    OnEvent() { return { Connect() { return { Connected: true, Disconnect() {} } } } },
    IsLocal: () => true,
  }
}

async function withStart(options, run) {
  const fx = fixture(options)
  const server = fakeServer(fx.board, options)
  const dialogs = { opened: [], closed: 0, selects: [], pick: null }
  const tabs = []
  const drafts = []
  const tracked = []
  const matches = []
  // Swarm's contract, version 2, delivered live with its operations as functions (plugins/swarm/docs/CONTRACT.md).
  const swarmValue = options.swarm ? {
    version: 2, signal: "live", ops: "functions",
    nodes: [{ id: "local", name: "This laptop", healthy: true }, { id: "pi", name: "Home Pi", healthy: true }, { id: "box", name: "Old box", healthy: false }],
    projects: [
      { node: "local", nodeName: "This laptop", id: "p1", name: "app", worktree: "/work/app" },
      { node: "pi", nodeName: "Home Pi", id: "p2", name: "app", worktree: "/srv/app" },
      { node: "pi", nodeName: "Home Pi", id: "p3", name: "site", worktree: "/srv/site" },
    ],
    sessions: [],
    async match(node, source) { matches.push({ node, source }); return node === "pi" ? { best: { node: "pi", worktree: "/srv/app" }, candidates: [] } : { candidates: [] } },
    track(server, sessionID, label) { tracked.push({ server, sessionID, label }); return true },
  } : null
  const Contracts = { Use: () => (swarmValue ? { State: () => "active", Get: () => swarmValue, Changed: { Connect: () => ({ Disconnect() {} }) } } : null) }
  const host = createHost({
    root: gui,
    library: "es2019",
    options: { user: "tester" },
    services: {
      Contracts,
      Layout: { OpenDraft: (spec) => drafts.push(spec), OpenPanel() {}, TogglePanel() {}, OpenSettings() {} },
      Server: server,
      Dialog: {
        Open: (id, data) => dialogs.opened.push({ id, data }),
        Close: () => { dialogs.closed++ },
        ConfirmAsync: async () => true,
        SelectAsync: async (spec) => { dialogs.selects.push(spec); return dialogs.pick },
      },
      Menu: { OpenAsync: async () => null },
      System: {},
      Tabs: { Open: (spec) => { tabs.push(spec); return spec.sessionId } },
      Sessions: { Routed: () => ({ id: "ses_start" }) },
    },
  })
  await host.startWindow()
  const panel = host.find("AddPanel", "main")
  const render = () => host.render(panel, { sessionId: "ses_start", directory: "/work/app", active: true, placement: "side", width: 900, height: 900 })
  render()
  await settle()
  // Open the card, then Start session from its Sessions section.
  fire(findByKey(render(), `card:${fx.card.id}`), "onPress")
  await settle()
  fire(findByKey(render(), "start-session"))
  await settle()
  const dialog = host.find("AddDialog", "start")
  const draw = () => host.render(dialog, { data: { key: KEY } })
  const p = {
    fx, host, server, dialogs, tabs, drafts, tracked, matches, render, draw,
    switchChat: () => host.render(panel, { sessionId: "ses_next", directory: "/work/app", active: true, placement: "side", width: 900, height: 900 }),
    calls: (method) => server.calls.filter((c) => c.method === method).map((c) => c.input),
    scopes: (method) => server.calls.filter((c) => c.method === method).map((c) => c.scope),
    toast: () => host.toasts.at(-1),
  }
  try { await run(p) } finally { host.dispose() }
}

test("Start session opens with the card's prompt and the server's agents, models, efforts and goal", () => withStart({}, async (p) => {
  assert.deepEqual(p.dialogs.opened, [{ id: "start", data: { key: KEY } }])
  assert.equal(p.host.find("AddDialog", "start").spec.title, "Start a session from this card")
  const tree = p.draw()
  assert.equal(findByKey(tree, "prompt-field").props.editor.Text(), core.sessionPrompt(p.fx.card))
  assert.deepEqual(p.calls("sessionChoices"), [{ sessionID: "ses_start" }])
  assert.deepEqual(findByKey(tree, "agent-select").props.options.map((o) => o.label), ["Build", "Plan"])
  assert.equal(findByKey(tree, "agent-select").props.value, "build")
  assert.equal(findByKey(tree, "model-button").props.text, "Opus", "Build has no model, so the host default shows")
  assert.deepEqual(findByKey(tree, "effort-select").props.options.map((o) => o.label), ["Default", "high", "max"])
  assert.ok(findByKey(tree, "goal-switch"))
  assert.equal(textOf(findByKey(tree, "help")), "The chat's title is the card's title.")
  fire(findByKey(tree, "agent-select"), "onChange", { value: "plan" })
  assert.equal(findByKey(p.draw(), "model-button").props.text, "Sonnet", "Plan's own model shows")
  assert.equal(findByKey(p.draw(), "effort-select"), undefined, "Sonnet has no efforts")
}))

test("starting with defaults sends the prompt, links the chat to the card, opens its tab and says so", () => withStart({}, async (p) => {
  fire(findByKey(p.draw(), "start-session"))
  await settle()
  assert.deepEqual(p.calls("startSession"), [{ sessionID: "ses_start", title: "Write the spec", text: core.sessionPrompt(p.fx.card), goal: false }])
  const link = p.calls("mutate").at(-1).op.change
  assert.equal(link.kind, "linkSession")
  assert.equal(link.id, p.fx.card.id)
  assert.deepEqual({ sessionID: link.link.sessionID, server: link.link.server, title: link.link.title }, { sessionID: "ses_new", server: "local", title: "Write the spec" })
  assert.deepEqual(p.tabs, [{ sessionId: "ses_new", focus: true, server: "local" }])
  assert.equal(p.dialogs.closed, 1)
  assert.deepEqual(p.toast(), { variant: "success", title: "Session started", description: "Write the spec" })
  assert.ok(findByKey(p.render(), "session:local:ses_new"), "the detail lists the linked chat")
}))

for (const goal of [true, false]) {
  test(`board change during launch links once (goal=${goal})`, () => withStart({ advance: true }, async p => {
    if (goal) fire(findByKey(p.draw(), "goal-switch"), "onChange", { checked: true })
    const button = findByKey(p.draw(), "start-session")
    fire(button)
    fire(button)
    await settle()
    assert.equal(p.calls("startSession").length, 1)
    assert.equal(p.calls("startSession")[0].goal, goal)
    assert.equal(p.dialogs.closed, 1)
    assert.equal(p.tabs.length, 1)
    assert.deepEqual(p.server.links().map(s => s.sessionID), ["ses_new"])
    assert.deepEqual(p.host.toasts.map(t => t.title), ["Session started"])
  }))
}

test("a shared panel switching chat during launch keeps the original caller through a write conflict", () => withStart({ hold: {}, race: true }, async p => {
  const button = findByKey(p.draw(), "start-session")
  fire(button)
  await settle()
  p.switchChat()
  await settle()
  p.server.release()
  await settle()
  assert.equal(p.calls("startSession").length, 1)
  assert.deepEqual(p.calls("mutate").map(m => [m.sessionID, m.op.version]), [["ses_start", 1], ["ses_start", 2]])
  assert.deepEqual(p.scopes("mutate"), [{ directory: "/work/app" }, { directory: "/work/app" }])
  assert.equal(p.server.links().length, 1)
  assert.equal(p.dialogs.closed, 1)
}))

test("a lost link acknowledgement is verified without appending a duplicate", () => withStart({ lostReply: true }, async p => {
  fire(findByKey(p.draw(), "start-session"))
  await settle()
  assert.equal(p.dialogs.closed, 1)
  assert.equal(p.calls("mutate").length, 1)
  assert.equal(p.server.links().length, 1)
  assert.deepEqual(p.host.toasts.map(t => t.title), ["Session started"])
}))

test("a failed link offers only link retry, never a second launch", async () => {
  const options = { linkFails: true }
  await withStart(options, async p => {
    const button = findByKey(p.draw(), "start-session")
    fire(button)
    await settle()
    assert.equal(p.dialogs.closed, 1)
    assert.equal(p.tabs.length, 1)
    assert.equal(p.host.toasts.length, 1)
    assert.match(p.toast().title, /Session started/)
    const retry = p.toast().actions[0]
    assert.equal(retry.label, "Retry link")
    options.linkFails = false
    fire(button)
    retry.run()
    retry.run()
    await settle()
    assert.equal(p.calls("startSession").length, 1)
    assert.deepEqual(p.server.links().map(s => s.sessionID), ["ses_new"])
    assert.equal(p.tabs.length, 1)
    assert.equal(p.toast().title, "Chat linked")
  })
})

test("an agent, a picked model and an effort are sent; Host default clears the model", () => withStart({}, async (p) => {
  fire(findByKey(p.draw(), "agent-select"), "onChange", { value: "plan" })
  p.dialogs.pick = "anthropic/opus"
  fire(findByKey(p.draw(), "model-button"))
  await settle()
  const select = p.dialogs.selects.at(-1)
  assert.equal(select.options[0].label, "Host default")
  assert.deepEqual(select.options.slice(1).map((o) => [o.label, o.group]), [["Opus", "anthropic"], ["Sonnet", "anthropic"]])
  fire(findByKey(p.draw(), "effort-select"), "onChange", { value: "max" })
  fire(findByKey(p.draw(), "start-session"))
  await settle()
  const input = p.calls("startSession").at(-1)
  assert.equal(input.agent, "plan")
  assert.deepEqual(input.model, { providerID: "anthropic", id: "opus", variant: "max" })
}))

test("a prompt is required without a goal; with the goal the card's goal is sent; a refused goal is reported", () => withStart({ goalFails: true }, async (p) => {
  findByKey(p.draw(), "prompt-field").props.editor.SetText("   ")
  fire(findByKey(p.draw(), "start-session"))
  await settle()
  assert.equal(textOf(findByKey(p.draw(), "error")), "Write a prompt first.")
  assert.equal(p.calls("startSession").length, 0)
  fire(findByKey(p.draw(), "goal-switch"), "onChange", { checked: true })
  assert.match(textOf(findByKey(p.draw(), "meter")), /^Goal [\d,]+ \/ 4,000 characters/)
  fire(findByKey(p.draw(), "start-session"))
  await settle()
  const input = p.calls("startSession").at(-1)
  assert.equal(input.goal, true)
  assert.equal(input.text, core.cardGoal(p.fx.card, ""))
  assert.deepEqual(p.toast(), { variant: "error", title: "The chat opened without its goal", description: "goal refused" })
  assert.equal(p.tabs.length, 1, "the chat still opens")
}))

test("a goal made too long by the prompt shows the meter in danger, and Reference the card instead drops the prompt", () => withStart({}, async (p) => {
  fire(findByKey(p.draw(), "goal-switch"), "onChange", { checked: true })
  findByKey(p.draw(), "prompt-field").props.editor.SetText("x".repeat(5000))
  let tree = p.draw()
  assert.equal(findByKey(tree, "meter").props.color, "status-danger")
  assert.match(textOf(findByKey(tree, "meter")), / shortened from /, "the goal text is shortened to the limit, as legacy cardGoal")
  fire(findByKey(tree, "reference-card"))
  tree = p.draw()
  assert.equal(findByKey(tree, "prompt-field").props.editor.Text(), "")
  assert.equal(findByKey(tree, "reference-card"), undefined)
  assert.equal(findByKey(tree, "meter").props.color, "text-weak")
}))
test("goal carries only the owner's edit: inserted text and an edit inside the description send their delta", () => withStart({}, async (p) => {
  const base = core.sessionPrompt(p.fx.card)
  fire(findByKey(p.draw(), "goal-switch"), "onChange", { checked: true })
  findByKey(p.draw(), "prompt-field").props.editor.SetText(`Start with the export.\n${base}`)
  fire(findByKey(p.draw(), "start-session"))
  await settle()
  let input = p.calls("startSession").at(-1)
  assert.equal(input.goal, true)
  assert.equal(input.text, core.cardGoal(p.fx.card, "Start with the export."))
  assert.match(input.text, /Prompt from the owner:\nStart with the export\.$/)
  assert.doesNotMatch(input.text, /Write the spec\n\nCover the API/, "the stored prompt is not repeated in the goal")
  // An edit inside the stored description sends only the changed middle.
  return withStart({}, async (q) => {
    fire(findByKey(q.draw(), "goal-switch"), "onChange", { checked: true })
    findByKey(q.draw(), "prompt-field").props.editor.SetText(core.sessionPrompt(q.fx.card).replace("Cover the API.", "Cover the full API!"))
    fire(findByKey(q.draw(), "start-session"))
    await settle()
    input = q.calls("startSession").at(-1)
    assert.equal(input.text, core.cardGoal(q.fx.card, "full API!"))
    assert.match(input.text, /Prompt from the owner:\nfull API!$/)
  })
}))

test("a 12,000-character stored description and 200-character title never enter the started goal", () => withStart({ title: "T".repeat(200), description: "D".repeat(12_000) }, async (p) => {
  fire(findByKey(p.draw(), "goal-switch"), "onChange", { checked: true })
  const tree = p.draw()
  assert.match(textOf(findByKey(tree, "meter")), /4,000 characters/)
  assert.doesNotMatch(textOf(findByKey(tree, "meter")), /shortened from/)
  fire(findByKey(tree, "start-session"))
  await settle()
  const sent = p.calls("startSession").at(-1).text
  assert.ok(sent.length <= core.GOAL_LIMIT)
  assert.match(sent, new RegExp(`kanban_get \\(cardID ${p.fx.card.id}\\)`))
  assert.doesNotMatch(sent, /D{1000}/)
}))

test("a one-letter card title cannot eat the first letter of a replaced prompt", () => withStart({ title: "a", description: "" }, async (p) => {
  fire(findByKey(p.draw(), "goal-switch"), "onChange", { checked: true })
  const editor = findByKey(p.draw(), "prompt-field").props.editor
  assert.equal(editor.Text(), "a")
  editor.SetText("audit validation")
  fire(findByKey(p.draw(), "start-session"))
  await settle()
  const sent = p.calls("startSession").at(-1).text
  assert.match(sent, /Prompt from the owner:\naudit validation$/)
  assert.doesNotMatch(sent, /Prompt from the owner:\nudit validation/)
}))

test("Start with goal can be turned off again; without the server's goal command it is off and says why", async () => {
  await withStart({ noGoal: true }, async (p) => {
    assert.equal(findByKey(p.draw(), "goal-switch").props.disabled, true)
    assert.equal(textOf(findByKey(p.draw(), "goal-blocked")), "Start with goal cannot be used here. This OpenCode has no /goal command.")
    fire(findByKey(p.draw(), "start-session"))
    await settle()
    assert.equal(p.calls("startSession").at(-1).goal, false)
  })
  await withStart({}, async (p) => {
    fire(findByKey(p.draw(), "goal-switch"), "onChange", { checked: true })
    fire(findByKey(p.draw(), "goal-switch"), "onChange", { checked: false })
    fire(findByKey(p.draw(), "start-session"))
    await settle()
    assert.equal(p.calls("startSession").at(-1).goal, false)
  })
})

test("choices that fail to load still allow a start; a failed start keeps the dialog open with the reason", async () => {
  await withStart({ choicesFail: true }, async (p) => {
    assert.equal(textOf(findByKey(p.draw(), "failed")), "Some choices could not be loaded. You can still start with the defaults.")
    // The switch stays when the choices are missing; the server says so if the goal cannot run (owner report, 2026-12-21).
    assert.equal(findByKey(p.draw(), "goal-switch").props.disabled, false)
    fire(findByKey(p.draw(), "goal-switch"), "onChange", { checked: true })
    fire(findByKey(p.draw(), "start-session"))
    await settle()
    assert.deepEqual(p.calls("startSession").map((c) => c.goal), [true])
  })
  await withStart({ startFails: true }, async (p) => {
    fire(findByKey(p.draw(), "start-session"))
    await settle()
    assert.deepEqual(p.toast(), { variant: "error", title: "Could not start the session", description: "board_error: The server is busy." })
    assert.equal(textOf(findByKey(p.draw(), "error")), "board_error: The server is busy.")
    assert.equal(p.dialogs.closed, 0)
    assert.equal(p.calls("mutate").length, 0, "nothing is linked")
    assert.equal(findByKey(p.draw(), "start-session").props.disabled, false)
  })
})

// ── K5 part 2e review fixes ──

test("a start still running when the dialog was dismissed and reopened neither closes the new dialog nor toasts", async () => {
  for (const startFails of [false, true]) {
    const hold = {}
    await withStart({ hold, startFails }, async (p) => {
      fire(findByKey(p.draw(), "start-session"))
      await settle()
      // The host dismisses the dialog; the user opens Start session again before the first start answers.
      fire(findByKey(p.render(), "start-session"))
      await settle()
      assert.equal(p.dialogs.opened.length, 2)
      const toasts = p.host.toasts.length
      hold.release()
      await settle()
      assert.equal(p.dialogs.closed, 0, `startFails=${startFails}: the reopened dialog stays open`)
      assert.equal(p.host.toasts.length, toasts, `startFails=${startFails}: no toast for the older start`)
      assert.equal(findByKey(p.draw(), "start-session").props.disabled, false, "the new dialog is not busy")
      assert.equal(findByKey(p.draw(), "error"), undefined, "nor shows the older start's error")
    })
  }
})

test("reselecting the host's default agent clears the pick, so a default start sends no agent", () => withStart({}, async (p) => {
  fire(findByKey(p.draw(), "agent-select"), "onChange", { value: "plan" })
  fire(findByKey(p.draw(), "agent-select"), "onChange", { value: "build" })
  fire(findByKey(p.draw(), "start-session"))
  await settle()
  assert.equal(p.calls("startSession").at(-1).agent, undefined)
}))
// Swarm (legacy NodePicker / ProjectPicker, session-link.tsx 475-484): another node and one of its listed projects.
test("without Swarm the dialog has no Run on or Project on node", () => withStart({}, async (p) => {
  const tree = p.draw()
  assert.equal(findByKey(tree, "node-select"), undefined)
  assert.equal(findByKey(tree, "project-select"), undefined)
  assert.equal(findByKey(tree, "header").props.description, "A new chat opens in this project and receives the prompt below. It is linked to the card.")
}))

test("with Swarm, Run on another node takes Swarm's best project there, its choices and a goal switch; the chat is linked and followed", () => withStart({ swarm: true }, async (p) => {
  let tree = p.draw()
  assert.equal(findByKey(tree, "header").props.description, "Choose where to start the chat. It receives the prompt below and is linked to this card.")
  const node = findByKey(tree, "node-select")
  assert.equal(node.props.value, "local", "the board's own node first")
  assert.deepEqual(node.props.options.map((o) => o.label), ["This laptop", "Home Pi", "Old box (not responding)"])
  assert.equal(findByKey(tree, "project-select"), undefined, "the board's own node uses the board's project")
  assert.ok(findByKey(tree, "goal-switch"), "the goal is offered on the board's own node")

  fire(node, "onChange", { value: "pi" })
  await settle()
  assert.deepEqual(JSON.parse(JSON.stringify(p.matches)), [{ node: "pi", source: { server: "local", directory: "/work/app" } }])
  tree = p.draw()
  const project = findByKey(tree, "project-select")
  assert.equal(project.props.value, "/srv/app", "Swarm's best match is chosen")
  // Two projects named "app" across nodes; on this node the names are unique, so names show.
  assert.deepEqual(project.props.options.map((o) => o.label), ["app", "site"])
  assert.deepEqual(p.scopes("targetChoices").at(-1), { directory: "/srv/app", server: "pi" })
  assert.deepEqual(findByKey(tree, "agent-select").props.options.map((o) => o.label), ["Review"], "the node project's own agents")
  assert.equal(findByKey(tree, "goal-switch").props.disabled, false, "the goal is offered on another node too")

  fire(findByKey(tree, "start-session"))
  await settle()
  assert.deepEqual(p.calls("targetStart"), [{ title: "Write the spec", text: core.sessionPrompt(p.fx.card) }])
  assert.deepEqual(p.scopes("targetStart"), [{ directory: "/srv/app", server: "pi" }])
  assert.equal(p.calls("startSession").length, 0)
  const link = p.calls("mutate").at(-1).op.change
  assert.deepEqual({ kind: link.kind, sessionID: link.link.sessionID, server: link.link.server }, { kind: "linkSession", sessionID: "ses_remote", server: "pi" })
  assert.deepEqual(p.tabs.at(-1), { sessionId: "ses_remote", focus: true, server: "pi" })
  assert.deepEqual(p.tracked, [{ server: "pi", sessionID: "ses_remote", label: "Write the spec" }])
  assert.deepEqual(p.toast(), { variant: "success", title: "Session started", description: "Write the spec" })
}))

test("a goal on another node is the prompt itself, and the server is told it is a goal", () => withStart({ swarm: true, goalFails: true }, async (p) => {
  fire(findByKey(p.draw(), "node-select"), "onChange", { value: "pi" })
  await settle()
  fire(findByKey(p.draw(), "goal-switch"), "onChange", { checked: true })
  assert.match(textOf(findByKey(p.draw(), "goal-explain")), /cannot read this board/)
  const editor = findByKey(p.draw(), "prompt-field").props.editor
  editor.SetText("")
  fire(findByKey(p.draw(), "start-session"))
  await settle()
  assert.equal(textOf(findByKey(p.draw(), "error")), "Write a prompt first.")
  editor.SetText("x".repeat(core.GOAL_LIMIT + 1))
  assert.equal(findByKey(p.draw(), "reference-card"), undefined, "that agent cannot read the card")
  fire(findByKey(p.draw(), "start-session"))
  await settle()
  assert.match(textOf(findByKey(p.draw(), "error")), /^The goal is 4001 characters; the limit is 4000/)
  editor.SetText("Ship the export")
  fire(findByKey(p.draw(), "start-session"))
  await settle()
  assert.deepEqual(p.calls("targetStart"), [{ title: "Write the spec", text: "Ship the export", goal: true }])
  assert.deepEqual(p.toast(), { variant: "error", title: "The chat opened without its goal", description: "goal refused" })
}))

test("the choices and the prompt scroll, and the message with Cancel and Start session stays below them", () => withStart({}, async (p) => {
  const tree = p.draw()
  const body = findByKey(tree, "body")
  assert.equal(body.type, "col", "a box that only scrolls down cannot scroll in Desktop 2.6.6")
  assert.equal(body.props.scrollY, true)
  assert.ok(findByKey(body, "goal-switch") && findByKey(body, "prompt-field"))
  assert.equal(findByKey(body, "start-session"), undefined)
  assert.ok(findByKey(findByKey(tree, "foot"), "start-session"))
}))

test("another node that cannot start a goal says why: an older Kanban, or a project without Kanban", async () => {
  await withStart({ swarm: true, oldNode: true }, async (p) => {
    fire(findByKey(p.draw(), "node-select"), "onChange", { value: "pi" })
    await settle()
    assert.equal(findByKey(p.draw(), "goal-switch").props.disabled, true)
    assert.equal(textOf(findByKey(p.draw(), "goal-blocked")), "Start with goal cannot be used here. Update Kanban on that machine to start with a goal there.")
  })
  await withStart({ swarm: true, targetMissing: true }, async (p) => {
    fire(findByKey(p.draw(), "node-select"), "onChange", { value: "pi" })
    // Picked while the choices load: the answer turns it off and says so.
    fire(findByKey(p.draw(), "goal-switch"), "onChange", { checked: true })
    assert.equal(findByKey(p.draw(), "goal-switch").props.checked, true)
    await settle()
    const said = "Start with goal was turned off: it cannot be used here. That project has no Kanban to start a goal with."
    assert.equal(findByKey(p.draw(), "goal-switch").props.checked, false)
    assert.equal(findByKey(p.draw(), "goal-switch").props.disabled, true)
    assert.equal(textOf(findByKey(p.draw(), "goal-blocked")), said, "the goal is never dropped quietly")
    fire(findByKey(p.draw(), "goal-switch"), "onChange", { checked: true })
    assert.equal(findByKey(p.draw(), "goal-switch").props.checked, false, "an old switch press cannot turn it back on")
    fire(findByKey(p.draw(), "node-select"), "onChange", { value: "local" })
    await settle()
    assert.equal(findByKey(p.draw(), "goal-blocked"), undefined)
    assert.equal(findByKey(p.draw(), "goal-switch").props.disabled, false)
  })
})

test("another machine that fails for another reason is not said to lack Kanban, and the goal can still be tried", () => withStart({ swarm: true, targetBusy: true }, async (p) => {
  fire(findByKey(p.draw(), "node-select"), "onChange", { value: "pi" })
  fire(findByKey(p.draw(), "goal-switch"), "onChange", { checked: true })
  await settle()
  assert.equal(findByKey(p.draw(), "goal-blocked"), undefined)
  assert.equal(textOf(findByKey(p.draw(), "failed")), "Some choices could not be loaded. You can still start with the defaults.")
  assert.equal(findByKey(p.draw(), "goal-switch").props.checked, true)
  fire(findByKey(p.draw(), "start-session"))
  await settle()
  assert.equal(p.calls("targetStart").at(-1).goal, true)
}))

test("another node with no matched project asks for one before starting", () => withStart({ swarm: true }, async (p) => {
  fire(findByKey(p.draw(), "node-select"), "onChange", { value: "box" })
  await settle()
  let tree = p.draw()
  assert.equal(findByKey(tree, "project-select"), undefined)
  assert.equal(textOf(findByKey(tree, "no-projects")), "Swarm lists no projects on this node.")
  fire(findByKey(tree, "start-session"))
  await settle()
  assert.equal(textOf(findByKey(p.draw(), "error")), "Choose a project on the selected node first.")
  assert.equal(p.calls("targetStart").length, 0)
  // Back on the board's node, its project and the goal return.
  fire(findByKey(p.draw(), "node-select"), "onChange", { value: "local" })
  await settle()
  tree = p.draw()
  assert.ok(findByKey(tree, "goal-switch"))
  assert.equal(p.calls("sessionChoices").length, 2, "the board's own choices are read again")
}))

test("a node project without Kanban gets a draft there, which is not linked", () => withStart({ swarm: true, targetMissing: true }, async (p) => {
  fire(findByKey(p.draw(), "node-select"), "onChange", { value: "pi" })
  await settle()
  fire(findByKey(p.draw(), "project-select"), "onChange", { value: "/srv/site" })
  await settle()
  assert.deepEqual(p.scopes("targetChoices").at(-1), { directory: "/srv/site", server: "pi" })
  const mutates = p.calls("mutate").length
  fire(findByKey(p.draw(), "start-session"))
  await settle()
  assert.deepEqual(p.drafts, [{ serverKey: "pi", directory: "/srv/site", prompt: core.sessionPrompt(p.fx.card) }])
  assert.equal(p.calls("mutate").length, mutates, "a draft is never linked")
  assert.deepEqual(p.toast(), { variant: "default", title: "Opened a draft", description: "Send it yourself; a draft cannot be linked to the card." })
  assert.equal(p.dialogs.closed, 1)
}))
