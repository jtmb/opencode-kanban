import { expect, test } from "bun:test"
import { createCard, defaultEnv } from "./board"
import { serverBoard } from "./server-board"
import { read } from "./server-store"
import { serverHooks } from "./hooks-server"
import type { Hook } from "./hooks-engine"

function setup() {
  const data = new Map<string, unknown>()
  const store = {
    get: async (key: string) => structuredClone(data.get(key)),
    set: async (key: string, value: unknown) => { data.set(key, structuredClone(value)) },
  }
  const identity = { projectID: "demo", actor: "owner" }
  const open = () => {
    const hooks = serverHooks(store, "demo", async () => {})
    const board = serverBoard(store, async () => {}, undefined, hooks)
    return { hooks, board }
  }
  const rule: Hook = { id: "welcome", enabled: true, trigger: { type: "card.created" },
    conditions: [], actions: [{ type: "create-subtask", title: "Follow up" }] }
  return { data, store, open, identity, rule }
}

// docs/DELIVERY-CHECK.md, HOOKS.md and DELIVERY-ASSURANCE.md name these causes, and the Hooks page shows them.
test("Reviewer approval is asked for unless Review gate is off, removed or not allowed to run", async () => {
  const gate = (enabled: boolean): Hook => ({ id: "review-gate", enabled, trigger: { type: "card.moved", to: "review" },
    conditions: [], actions: [{ type: "starter", agent: "Reviewer" }] })
  const asked = async (rules: Hook[], grants: string[]) => {
    // Saved permissions (`destinations`) keep a missing grant missing; without them it is repaired on read.
    const { data, store } = setup()
    data.set("hooks:demo", { revision: 1, hooks: rules, grants, destinations: [] })
    // Whether an agent could really start is not looked at: a review that fails to start does not lift the gate.
    const agents = new Proxy({}, { get: () => () => { throw Error("no agent can start") } })
    return serverHooks(store, "demo", async () => {}, agents as never).reviews()
  }
  expect(await asked([gate(true)], ["starter"])).toBe(true)
  expect(await asked([gate(false)], ["starter"])).toBe(false)
  expect(await asked([], ["starter"])).toBe(false)
  expect(await asked([gate(true)], [])).toBe(false)
})

test("only committed panel and tool edits dispatch; hook writes keep their chain across the server boundary", async () => {
  const { store, open, identity, rule } = setup()
  const { hooks, board } = open()
  await hooks.configure([rule], 0, ["create-subtask"])
  const change = { kind: "create" as const, input: { title: "First" } }
  const response = await board.mutate(identity, change, 0, true, true)
  expect(response.version).toBe(2)
  expect(response).not.toHaveProperty("token")
  await expect(board.mutate(identity, change, 0)).rejects.toThrow("changed")
  expect((await read(store, "demo"))?.board.cards).toHaveLength(2)
  expect((await hooks.history()).map(r => r.reason ?? r.status)).toEqual(["success", "cycle"])
  const reopened = open()
  await reopened.board.edit(identity, current => ({
    board: createCard(current, { title: "Tool" }, defaultEnv()).board, result: true,
  }))
  expect((await read(store, "demo"))?.board.cards).toHaveLength(4)
  expect(await reopened.hooks.history()).toHaveLength(4)
})

test("a board from before hooks gets the defaults at its next edit; an emptied one stays empty", async () => {
  const { data, open, identity } = setup()
  const { hooks, board } = open()
  await hooks.setDefaults(false)
  await board.mutate(identity, { kind: "create", input: { title: "Old card" } }, 0)
  expect(data.has("hooks:demo")).toBe(false)
  await hooks.setDefaults(true)
  await board.mutate(identity, { kind: "create", input: { title: "New card" } }, 1)
  expect(data.get("hooks:demo")).toMatchObject({ revision: 1, grants: ["starter"] })
  expect((await hooks.settings()).hooks.map(h => h.id)).toEqual(["review-gate", "tidy"])
  await hooks.configure([], 1, ["starter"])
  await board.mutate(identity, { kind: "create", input: { title: "Third" } }, 2)
  expect((await open().hooks.settings()).hooks).toEqual([])
})

test("starters saved without their permission get it back, unless the owner turned it off", async () => {
  const { data, open } = setup()
  const { hooks } = open()
  const { hooks: list } = await hooks.settings()
  data.set("hooks:demo", { revision: 1, hooks: list, grants: [] })
  expect((await hooks.settings()).grants).toEqual(["starter"])
  await hooks.permissions(1, [], [], async () => true)
  expect((await hooks.settings()).grants).toEqual([])
})

test("a move grant cannot substitute for a Review or Done gate", async () => {
  const { store, open, identity, rule } = setup()
  const { hooks, board } = open()
  await hooks.configure(["review", "done"].map(column => ({
    ...rule, id: column, actions: [{ type: "move", column }],
  })), 0, ["move"])
  await board.mutate(identity, { kind: "create", input: { title: "Unreviewed" } }, 0)
  expect((await hooks.history()).map(r => r.reason)).toEqual(["permission denied", "permission denied"])
  expect((await read(store, "demo"))?.board.cards[0]?.columnId).toBe("todo")
})

test("restart drains a committed event even if history was unavailable before dispatch", async () => {
  const { store, open, identity, rule, data } = setup()
  const { hooks, board } = open()
  await hooks.configure([rule], 0, ["create-subtask"])
  const set = store.set
  store.set = async (key, value) => {
    if (key === "hookRuns:demo") throw Error("offline")
    await set(key, value)
  }
  await board.mutate(identity, { kind: "create", input: { title: "Pending" } }, 0)
  expect((await read(store, "demo"))?.board.cards).toHaveLength(1)
  expect(data.get("board.demo")).toHaveProperty("hookQueue")
  store.set = set
  await Promise.all([open().board.read("demo"), open().board.read("demo")])
  expect((await read(store, "demo"))?.board.cards).toHaveLength(2)
  expect((await open().hooks.history()).map(r => r.reason ?? r.status)).toEqual(["success", "cycle"])
  expect(data.get("board.demo")).not.toHaveProperty("hookQueue")
})

test("a crash after a board action resumes at the next action, including nested events", async () => {
  const { store, open, identity, rule } = setup()
  const { hooks, board } = open()
  rule.actions.push({ type: "comment", body: "Only once" })
  await hooks.configure([rule], 0, ["create-subtask", "comment"])
  const get = store.get
  const set = store.set
  let offline = false
  store.set = async (key, value) => {
    if (offline) throw Error("offline")
    await set(key, value)
    if (key === "board.demo" && (value as { version: number }).version === 2) offline = true
  }
  store.get = async key => {
    if (offline) throw Error("offline")
    return get(key)
  }
  await board.mutate(identity, { kind: "create", input: { title: "Parent" } }, 0)
  offline = false
  await open().board.read("demo")
  await open().board.read("demo")
  const current = await read(store, "demo")
  expect(current?.board.cards).toHaveLength(2)
  expect(current?.board.comments.map(c => c.body)).toEqual(["Only once"])
  expect((await open().hooks.history()).map(r => r.reason ?? r.status)).toEqual(["success", "cycle"])
})

test("a lost action write response is reconciled against the persisted cursor", async () => {
  const { store, open, identity, rule } = setup()
  const { hooks, board } = open()
  rule.actions.push({ type: "comment", body: "Continued" })
  await hooks.configure([rule], 0, ["create-subtask", "comment"])
  const set = store.set
  store.set = async (key, value) => {
    await set(key, value)
    if (key === "board.demo" && (value as { version: number }).version === 2) throw Error("response lost")
  }
  await board.mutate(identity, { kind: "create", input: { title: "Parent" } }, 0)
  store.set = set
  await open().board.read("demo")
  const result = await read(store, "demo")
  expect(result?.board.cards).toHaveLength(2)
  expect(result?.board.comments.map(c => c.body)).toEqual(["Continued"])
})

test("failure acknowledging a finished run does not repeat it or lose the next hook", async () => {
  const { store, open, identity, rule, data } = setup()
  const { hooks, board } = open()
  const comment = (body: string): Hook => ({ ...rule, id: body, actions: [{ type: "comment", body }] })
  await hooks.configure([comment("One"), comment("Two")], 0, ["comment"])
  const set = store.set
  store.set = async (key, value) => {
    if (key === "board.demo" && (value as { version: number }).version === 2 &&
      (data.get(key) as { version?: number })?.version === 2) throw Error("ack lost")
    await set(key, value)
  }
  await board.mutate(identity, { kind: "create", input: { title: "Parent" } }, 0)
  expect((await read(store, "demo"))?.board.comments.map(c => c.body)).toEqual(["One"])
  store.set = set
  const reopened = open()
  await reopened.board.read("demo")
  expect((await read(store, "demo"))?.board.comments.map(c => c.body)).toEqual(["One", "Two"])
  expect((await reopened.hooks.history()).map(r => r.hookId)).toEqual(["One", "Two"])
})

test("missing grants deny writes, stale settings fail, interrupted runs are not replayed", async () => {
  const { store, open, identity, rule, data } = setup()
  const { hooks, board } = open()
  await hooks.configure([rule], 0, [])
  await expect(hooks.configure([rule], 0, ["create-subtask"])).rejects.toThrow("changed")
  await board.mutate(identity, { kind: "create", input: { title: "Original" } }, 0)
  expect((await hooks.history())[0]?.reason).toBe("permission denied")
  data.set("hookRuns:demo", [{ ...(await hooks.history())[0], status: "running" }])
  expect((await open().hooks.history())[0]?.reason).toContain("Interrupted")
  expect((await hooks.history())[0]?.status).toBe("failed")
  expect((await read(store, "demo"))?.board.cards).toHaveLength(1)
})
test("due tick commits occurrences with work, survives a lost receipt and rechecks changed dates", async () => {
  const { store, open, identity, rule } = setup()
  const { hooks, board } = open()
  await hooks.configure([{ ...rule, trigger: { type: "card.due" }, actions: [{ type: "comment", body: "Due" }] }], 0, ["comment"])
  await board.mutate(identity, { kind: "create", input: { title: "Task", dueDate: "2026-12-21" } }, 0)
  const midnight = Date.parse("2026-12-21T00:00:00Z")
  await hooks.tick(midnight - 1)
  expect(await hooks.runs()).toHaveLength(0)
  const set = store.set
  store.set = async (key, value) => {
    await set(key, value)
    if (key === "board.demo") throw Error("receipt lost")
  }
  await expect(hooks.tick(midnight)).rejects.toThrow("receipt lost")
  store.set = set
  expect((await read(store, "demo"))?.hookQueue).toHaveLength(1)
  await Promise.all([open().hooks.tick(midnight), hooks.tick(midnight)])
  expect((await read(store, "demo"))?.board.comments).toHaveLength(1)
  await board.edit(identity, b => ({ board: { ...b, cards: b.cards.map(c => ({ ...c, dueDate: "2026-12-22" })) }, result: true }))
  await open().hooks.tick(midnight + 86400000)
  await open().hooks.tick(midnight + 86400000)
  expect((await read(store, "demo"))?.board.comments).toHaveLength(2)
})
test("granted notification survives reopening and shares a cursor with the following comment", async () => {
  const { store, open, identity, rule } = setup()
  const { hooks, board } = open()
  await hooks.configure([{ ...rule, actions: [{ type: "notify", text: "Check the order" }, { type: "comment", body: "Sent" }] }], 0, ["notify", "comment"])
  await board.mutate(identity, { kind: "create", input: { title: "Order", assignee: "Alex" } }, 0)
  await open().hooks.history()
  const saved = (await read(store, "demo"))!.board
  expect(saved.notifications.filter(n => n.kind === "hook")).toMatchObject([{ recipient: "Alex", text: "Check the order" }])
  expect(saved.comments).toHaveLength(1)
})
