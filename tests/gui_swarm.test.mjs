// The board's reader of Swarm's optional `opencode-swarm.nodes` v2 contract (gui/lib/swarm.js), against fake
// Contracts and Server services: both delivery forms, both operation forms, and Swarm absent.
import test from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
const require = createRequire(import.meta.url)
const { createSwarm } = require("../gui/lib/swarm.js")
const { createProjects } = require("../gui/lib/projects.js")
const core = require("../gui/lib/core.js")

const tick = () => new Promise((resolve) => setImmediate(resolve))
const signal = () => {
  const handlers = []
  return { Connect: (fn) => { handlers.push(fn); return { Disconnect() {} } }, fire: (...args) => handlers.forEach((fn) => fn(...args)) }
}
const value = (extra) => Object.assign({
  version: 2, signal: "live", ops: "functions", at: 1,
  nodes: [{ id: "local", name: "This computer", local: true }, { id: "opencode-swarm:lab", name: "Lab", local: false }],
  projects: [
    { node: "local", nodeName: "This computer", id: "prj_app", name: "app", worktree: "/work/app" },
    { node: "opencode-swarm:lab", nodeName: "Lab", id: "prj_api", name: "api", worktree: "/srv/api" },
  ],
  sessions: [{ server: "opencode-swarm:lab", sessionID: "ses_1", state: "needs-input" }],
  executor: {},
}, extra)

function fakes({ live, snapshot, rpc } = {}) {
  const changed = signal()
  const events = signal()
  const calls = []
  const Contracts = live === undefined ? undefined : {
    Use: () => ({ State: () => (live ? "active" : "inactive"), Get: () => live, Generation: () => 1, Changed: changed }),
  }
  const Server = {
    OnEvent: (prefix, opts) => { calls.push(["OnEvent", prefix, opts]); return events },
    RpcAsync: async (id, method, input, opts) => {
      calls.push([id, method, input, opts])
      if (rpc) return rpc(method, input)
      if (method === "nodesSnapshot") return snapshot === undefined ? { ok: false, status: 404 } : { ok: true, json: { output: { json: JSON.stringify(snapshot) } } }
      return { ok: false, status: 500 }
    },
  }
  return { Contracts, Server, changed, events, calls }
}

test("swarm: absent, inactive or another version means no Swarm features", async () => {
  for (const live of [undefined, null, { version: 1, nodes: [] }]) {
    const f = fakes({ live })
    const swarm = createSwarm({ Contracts: f.Contracts, Server: f.Server })
    await tick()
    assert.equal(swarm.active(), false)
    assert.deepEqual(swarm.projects(), [])
    assert.equal(swarm.sessionState("opencode-swarm:lab", "ses_1"), "unknown")
    await assert.rejects(swarm.refreshProjects(), /Swarm is not available/)
  }
})

test("swarm: the live form is followed, and its functions are called directly", async () => {
  const refreshed = []
  const tracked = []
  const live = value({ refreshProjects: async (node) => { refreshed.push(node); return [] }, track: (s, id, label) => { tracked.push([s, id, label]); return true } })
  const f = fakes({ live })
  let redraws = 0
  const swarm = createSwarm({ Contracts: f.Contracts, Server: f.Server, changed: () => redraws++ })
  await tick()
  assert.equal(swarm.active(), true)
  assert.deepEqual(swarm.projects("opencode-swarm:lab").map((p) => p.name), ["api"])
  assert.equal(swarm.sessionState("opencode-swarm:lab", "ses_1"), "needs-input")
  swarm.track("opencode-swarm:lab", "ses_2", "Fix it")
  swarm.track("opencode-swarm:lab", "ses_2", "Fix it")
  await tick()
  assert.deepEqual(tracked, [["opencode-swarm:lab", "ses_2", "Fix it"]], "one follow per chat")
  await swarm.refreshProjects()
  assert.deepEqual(refreshed, [undefined])
  const before = redraws
  live.at = 2
  live.executor = { alive: true, seq: 9 }
  f.changed.fire("active")
  assert.equal(redraws, before, "a republish that changes nothing the board draws does not redraw it")
  live.sessions = [{ server: "opencode-swarm:lab", sessionID: "ses_1", state: "running" }]
  f.changed.fire("active")
  assert.equal(redraws, before + 1, "a new session state redraws the board")
  assert.equal(swarm.sessionState("opencode-swarm:lab", "ses_1"), "running")
  assert.ok(!f.calls.some((c) => c[1] === "nodesTrack" || c[1] === "nodesRefreshProjects"), "no RPC in the functions form")
})

test("swarm: the event form reads the local snapshot, re-reads on the nodes event, and calls the rpc operations", async () => {
  let snapshot = value({ signal: "event", ops: "rpc" })
  const f = fakes({
    live: value({ signal: "event", ops: "rpc", projects: [] }),
    rpc: (method, input) => {
      if (method === "nodesSnapshot") return { ok: true, json: { output: { json: JSON.stringify(snapshot) } } }
      if (method === "nodesRefreshProjects") return { ok: true, json: { output: { json: JSON.stringify({ ok: true, projects: [] }) } } }
      if (method === "nodesTrack") return { ok: true, json: { output: { json: JSON.stringify({ ok: false, error: "Swarm already follows 20 chats" }) } } }
      return { ok: false }
    },
  })
  const swarm = createSwarm({ Contracts: f.Contracts, Server: f.Server })
  await tick()
  assert.deepEqual(f.calls.find((c) => c[0] === "OnEvent"), ["OnEvent", "rpc.opencode-swarm.jobs.nodes", { server: "local" }])
  assert.deepEqual(swarm.projects().map((p) => p.name), ["app", "api"], "the snapshot, not the stale live value")
  snapshot = value({ signal: "event", ops: "rpc", projects: [] })
  f.events.fire({})
  await tick()
  assert.deepEqual(swarm.projects(), [], "re-read on the nodes event")
  await swarm.refreshProjects("opencode-swarm:lab")
  const refresh = f.calls.find((c) => c[1] === "nodesRefreshProjects")
  assert.deepEqual(refresh, ["opencode-swarm.jobs", "nodesRefreshProjects", { json: "{\"node\":\"opencode-swarm:lab\"}" }, { server: "local" }])
  const realNow = Date.now
  try {
    let now = realNow()
    Date.now = () => now
    swarm.track("opencode-swarm:lab", "ses_9")
    await tick()
    await tick()
    swarm.track("opencode-swarm:lab", "ses_9")
    await tick()
    assert.equal(f.calls.filter((c) => c[1] === "nodesTrack").length, 1, "a refused follow is not asked again on every draw")
    now += 60001
    swarm.track("opencode-swarm:lab", "ses_9")
    await tick()
    assert.equal(f.calls.filter((c) => c[1] === "nodesTrack").length, 2, "a refused follow is asked again after a minute")
  } finally {
    Date.now = realNow
  }
})

test("swarm: following a chat never loops with Swarm's republish (the live 64 MB memory-limit crash)", async () => {
  // Real Swarm republishes after every follow (`contractChanged`) with a new `at`, and fires the nodes event. Before the
  // fix the board cleared its follows and redrew on each publish, the redraw followed the chat again, and so on.
  let at = 1
  const snapshotNow = () => value({ signal: "event", ops: "rpc", at })
  const f = fakes({
    live: value({ signal: "event", ops: "rpc" }),
    rpc: (method) => {
      if (method === "nodesSnapshot") return { ok: true, json: { output: { json: JSON.stringify(snapshotNow()) } } }
      if (method === "nodesTrack") {
        at++
        setImmediate(() => f.events.fire({ at }))
        return { ok: true, json: { output: { json: JSON.stringify({ ok: true, state: "running" }) } } }
      }
      return { ok: false }
    },
  })
  let draws = 0
  let swarm
  // Each redraw draws the card again, and the card asks to follow its linked chat, as board-view.js does.
  const draw = () => { draws++; if (draws < 200) swarm.track("opencode-swarm:lab", "ses_1", "Linked") }
  swarm = createSwarm({ Contracts: f.Contracts, Server: f.Server, changed: draw })
  for (let i = 0; i < 30; i++) await tick()
  draw()
  for (let i = 0; i < 30; i++) await tick()
  assert.equal(f.calls.filter((c) => c[1] === "nodesTrack").length, 1, "one follow, however often Swarm republishes")
  assert.ok(draws <= 3, `the board redrew ${draws} times`)
})

// lib/projects.js: a pin opens the remembered board, or fails closed; it never falls back to the chat's own board.
function chooser({ projects, sessions, pins, active = true, refreshProjects }) {
  let prefs = { pins }
  const toasts = []
  const state = { active }
  const swarm = { active: () => state.active, version: () => "1", nodes: () => [{ id: "opencode-swarm:lab", name: "Lab" }], projects: (node) => (state.active ? projects : []).filter((p) => node === undefined || p.node === node), refreshProjects: refreshProjects || (async () => {}) }
  const deferred = []
  const api = createProjects({
    swarm,
    Sessions: { List: (opts) => sessions.filter((s) => s.serverId === opts.server && s.directory === opts.directory) },
    prefs: { get: () => prefs, set: (next) => { prefs = next } },
    toast: { success: (title) => toasts.push(title), error: (title, description) => toasts.push(`${title}: ${description}`) },
    defer: (fn) => deferred.push(fn),
  })
  const run = () => { while (deferred.length) deferred.shift()() }
  return { api, run, toasts, prefs: () => prefs, state }
}
const home = { key: "ses_home\n/work/app", sessionId: "ses_home", location: { server: "local", directory: "/work/app" } }
const lab = { server: "opencode-swarm:lab", directory: "/srv/api" }
const labProject = { node: "opencode-swarm:lab", nodeName: "Lab", id: "prj_api", name: "api", worktree: "/srv/api" }

test("projects: a pin shows Opening, then the remembered board on its own machine, marked pinned", () => {
  const c = chooser({ projects: [labProject], sessions: [{ id: "ses_api", serverId: "opencode-swarm:lab", directory: "/srv/api", projectId: "prj_api" }], pins: { [core.locationKey(home.location)]: lab } })
  assert.equal(c.api.view(home).pinState.status, "opening")
  c.run()
  const shown = c.api.view(home)
  assert.equal(shown.pinState, undefined)
  assert.deepEqual(shown.board, { sessionId: "ses_api", directory: "/srv/api", server: "opencode-swarm:lab" })
  assert.equal(c.api.boardLabel(home), "Lab · api · pinned")
})

test("projects: an unavailable pin fails closed with its reason, and Stop pinning returns to this chat's board", () => {
  const c = chooser({ projects: [labProject], sessions: [], pins: { [core.locationKey(home.location)]: lab } })
  c.api.view(home)
  c.run()
  const failed = c.api.view(home)
  assert.deepEqual(failed.pinState, { status: "failed", target: lab, reason: "Open a session in that project before opening its board." })
  assert.equal(failed.override, undefined, "never this chat's board in its place")
  c.api.unpin(home)
  assert.equal(c.prefs().pins, undefined)
  const after = c.api.view(home)
  assert.equal(after.pinState, undefined)
  assert.deepEqual(after.board, { sessionId: "ses_home", directory: "/work/app", server: "" })
  assert.deepEqual(c.toasts, ["Stopped pinning"])
})

// Review 2026-12-19: legacy fails a pin closed when Swarm is absent, and after the first refresh when the project is
// not listed (panel.tsx 240-265); the port showed "Opening the pinned board" forever in both cases.
test("projects: a pin with Swarm absent fails closed at once, and opens when Swarm arrives", () => {
  const c = chooser({ projects: [labProject], sessions: [{ id: "ses_api", serverId: "opencode-swarm:lab", directory: "/srv/api", projectId: "prj_api" }], pins: { [core.locationKey(home.location)]: lab }, active: false })
  const failed = c.api.view(home)
  assert.deepEqual(failed.pinState, { status: "failed", target: lab, reason: "Swarm is not available in this window." })
  assert.equal(failed.override, undefined)
  c.state.active = true
  c.api.view(home)
  c.run()
  const shown = c.api.view(home)
  assert.equal(shown.pinState, undefined, "resolved again once Swarm is in use")
  assert.deepEqual(shown.board, { sessionId: "ses_api", directory: "/srv/api", server: "opencode-swarm:lab" })
})

test("projects: a pin waits for the first refresh of an empty project list, then fails closed as no longer listed", async () => {
  let refreshes = 0
  const c = chooser({ projects: [], sessions: [], pins: { [core.locationKey(home.location)]: lab }, refreshProjects: async () => { refreshes++ } })
  assert.equal(c.api.view(home).pinState.status, "opening", "an empty list before the first refresh is not trusted")
  c.api.view(home)
  c.run()
  await tick()
  assert.equal(refreshes, 1, "one first refresh")
  c.api.view(home)
  c.run()
  assert.deepEqual(c.api.view(home).pinState, { status: "failed", target: lab, reason: "That project is no longer listed." })
})

// Review 2 (2026-12-19) note 1: a pin that failed as "no longer listed" after the first refresh, whose project is
// listed only by the refresh Try again starts, opens with that one press (legacy re-ran its pin effect after a refresh).
// The real timing is modelled: the refresh answers before the new list is visible in the window (the executor
// republishes it 500 ms later, and the board redraws on that), so the pin must re-resolve on the new list, not on the
// refresh's promise.
test("projects: one Try again opens a failed pin whose project appears only from the refresh it starts", async () => {
  const projects = []
  const sessions = []
  let refreshes = 0
  const later = () => new Promise((resolve) => setTimeout(resolve, 5))
  const c = chooser({ projects, sessions, pins: { [core.locationKey(home.location)]: lab }, refreshProjects: async () => {
    refreshes++
    if (refreshes < 2) return
    setTimeout(() => {
      projects.push(labProject)
      sessions.push({ id: "ses_api", serverId: "opencode-swarm:lab", directory: "/srv/api", projectId: "prj_api" })
    }, 0)
  } })
  c.api.view(home)
  c.run()
  await tick()
  c.api.view(home)
  c.run()
  assert.equal(c.api.view(home).pinState.status, "failed", "not listed after the first refresh")
  c.api.retryPin(home)
  await later() // the refresh resolves, then the republished list arrives
  c.api.view(home) // the redraw that follows it
  c.run()
  const shown = c.api.view(home)
  assert.equal(refreshes, 2)
  assert.equal(shown.pinState, undefined, "one press is enough")
  assert.deepEqual(shown.board, { sessionId: "ses_api", directory: "/srv/api", server: "opencode-swarm:lab" })
})

test("projects: two overlapping refreshes share one Swarm refresh", async () => {
  let calls = 0
  let release
  const c = chooser({ projects: [labProject], sessions: [], pins: {}, refreshProjects: () => { calls++; return new Promise((resolve) => { release = resolve }) } })
  const a = c.api.refresh()
  const b = c.api.refresh()
  assert.equal(a, b, "the second call shares the running refresh")
  release()
  await a
  assert.equal(calls, 1)
  const d = c.api.refresh()
  assert.notEqual(d, a, "a new refresh starts once the first settles")
  release()
  await d
  assert.equal(calls, 2)
})

test("projects: a project on this computer is read through this window's own server (\"\"), not Swarm's \"local\"", () => {
  const appProject = { node: "local", nodeName: "This computer", id: "prj_lib", name: "lib", worktree: "/work/lib" }
  const c = chooser({ projects: [appProject], sessions: [{ id: "ses_lib", serverId: "local", directory: "/work/lib", projectId: "prj_lib" }], pins: {} })
  assert.equal(c.api.select(home, { server: "local", directory: "/work/lib" }), true)
  const shown = c.api.view(home)
  assert.deepEqual(shown.board, { sessionId: "ses_lib", directory: "/work/lib", server: "" })
  assert.deepEqual(shown.location, { server: "local", directory: "/work/lib" }, "Swarm's location is kept for labels and pins")
  assert.deepEqual(c.api.menuItems(home).slice(0, 3).map((i) => [i.id, i.enabled]), [["back", true], ["pin", true], ["refresh", true]])
})