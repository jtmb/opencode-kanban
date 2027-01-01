import { withRunner, type Hook } from "./hooks-engine"
import { retiredStarters, starters } from "./hooks-starters"
import { afterEach, expect, setSystemTime, test } from "bun:test"
import { addComment, defaultEnv } from "./board"
import { serverBoard } from "./server-board"
import { serverHooks } from "./hooks-server"
import { read } from "./server-store"
import type { StarterHost } from "./hooks-starters"

function fixture() {
  const data = new Map<string, unknown>()
  const store = {
    get: async (key: string) => structuredClone(data.get(key)),
    set: async (key: string, value: unknown) => { data.set(key, structuredClone(value)) },
  }
  const calls: string[] = []
  const agents: StarterHost = {
    allowed: async () => true,
    send: async (agent, text, _linked, bind) => {
      const receipt = { sessionID: "ses_fixture", messageID: "msg_test" }
      await bind?.(receipt)
      calls.push(`${agent}: ${text}`)
      return receipt
    },
    hourlyLimit: 2,
  }
  const identity = { projectID: "demo", actor: "tester" }
  function open() {
    const hooks = serverHooks(store, "demo", async () => {}, agents)
    const board = serverBoard(store, async () => {}, undefined, hooks)
    const current = async () => (await read(store, "demo"))!
    const move = async (columnId: string) => {
      const row = await current()
      await board.mutate(identity, { kind: "move", id: row.board.cards[0]!.id, columnId }, row.version)
    }
    const deliver = (body: string) => board.edit(identity, b => ({
      board: addComment(b, b.cards[0]!.id, body, defaultEnv(), null, "delivery").board, result: true,
    }))
    return { hooks, board, move, deliver }
  }
  const create = () => open().board.mutate(identity, { kind: "create", input: { title: "Example" } }, 0)
  return { open, agents, calls, create, identity, store }
}

const kept = (): Hook[] => [...starters().filter(h => h.id !== "tidy"), ...retiredStarters()]

/** A board that still has the retired Docs and Memories hooks on. */
async function maintain({ open }: ReturnType<typeof fixture>) {
  const { hooks } = open()
  // Two changes, so the board is not mistaken for one with the untouched old defaults.
  for (let change = 0; change < 2; change++) {
    const saved = await hooks.settings()
    await hooks.configure(kept(), saved.revision, saved.grants)
  }
}

test("Reviewer prompt is not sent if its durable binding cannot be saved", async () => {
  const { open, create, agents, calls, store } = fixture()
  await create()
  const first = open()
  await first.deliver("Changed src/example.ts")
  const set = store.set
  let failed = false
  store.set = async (key, value) => {
    if (key === "hookReservations:demo" && Array.isArray(value) && value.some(row => row.review)) {
      failed = true
      throw Error("storage unavailable")
    }
    await set(key, value)
  }
  agents.send = async (agent, _text, _linked, bind) => {
    const ids = { sessionID: "ses_fixture", messageID: "msg_not_sent" }
    await bind?.(ids)
    calls.push(agent)
    return ids
  }
  await first.move("review")
  expect(failed).toBe(true)
  expect(calls).toEqual([])
  store.set = set
  await open().move("todo")
  await open().move("review")
  expect(calls).toEqual(["Reviewer"])
})

test("Reviewer accepted the prompt but the receipt never returned", async () => {
  const { open, create, agents, calls, store } = fixture()
  await create()
  const first = open()
  await first.deliver("Changed src/example.ts")
  const messages = [
    { type: "user", id: "msg_accepted" },
    { type: "assistant", agent: "Reviewer", finish: "stop", time: { completed: 1 },
      content: [{ type: "text", text: "ACCEPT\nChecked src/example.ts" }] },
  ]
  let snapshot: unknown
  agents.send = async (agent, _text, _linked, bind) => {
    await bind?.({ sessionID: "ses_fixture", messageID: "msg_accepted" })
    calls.push(agent)
    snapshot = await store.get("board.demo")
    throw Error("host accepted but response was lost")
  }
  await first.move("review")
  await store.set("board.demo", snapshot)
  agents.reviewContext = async id => id === "ses_fixture" ? messages : []
  const restarted = open()
  await restarted.hooks.tick(Date.now())
  expect((await read(store, "demo"))!.board.comments).toHaveLength(2)
  await restarted.hooks.reviewerIdle("ses_fixture", async () => messages)
  await restarted.hooks.tick(Date.now())
  expect(calls).toEqual(["Reviewer"])
  const comments = (await read(store, "demo"))!.board.comments
  expect(comments).toHaveLength(2)
  expect(comments[1]).toMatchObject({ parentId: comments[0]!.id, sessionID: "ses_fixture", body: "ACCEPT\nChecked src/example.ts" })
})

test("reservation cleanup preserves live delivery deduplication, pending verdicts and hourly budget", async () => {
  const { open, create, calls, store } = fixture()
  await create()
  await open().deliver("Changed src/one.ts")
  await open().move("review")
  const key = "hookReservations:demo"
  const [current] = await store.get(key) as { delivery: string; agent: string; time: number }[]
  const now = Date.now()
  const active = { agent: current!.agent, delivery: current!.delivery, time: now - 7200000 }
  const pending = { ...active, delivery: "pending", review: { sessionID: "ses_pending", cardID: "other", messageID: "msg_pending" } }
  const recent = { ...active, delivery: "job:recent:0", time: now }
  await store.set(key, [active, pending, recent, { ...active, delivery: "job:old:0" },
    { ...pending, delivery: "obsolete", review: { ...pending.review, outcome: "posted" } }])
  await open().hooks.tick(now)
  expect(await store.get(key)).toEqual([active, pending, recent])
  await open().move("todo")
  await open().move("review")
  expect(calls).toHaveLength(1)
})

test("re-entering Review resumes an empty bound chat only once with the original prompt ID", async () => {
  const { open, create, agents, calls } = fixture()
  await create()
  await open().deliver("Changed src/example.ts")
  const binding = { sessionID: "ses_bound", messageID: "msg_bound" }
  agents.send = async (_, _text, _linked, bind) => {
    await bind!(binding)
    throw Error("stopped before prompt")
  }
  const context: { type: string; id: string }[] = []
  agents.reviewContext = async () => context
  agents.resumeReview = async (session, message) => {
    calls.push(session)
    expect(message).toBe(binding.messageID)
    context.push({ type: "user", id: message })
  }
  await open().move("review")
  expect(calls).toEqual([])
  for (let i = 0; i < 2; i++) {
    await open().move("todo")
    await open().move("review")
  }
  expect(calls).toEqual(["ses_bound"])
})

test("the Reviewer is told to reject wrong docs and unrecorded decisions, and sees the reasons given to delivery_check", async () => {
  const { open, create, calls, store } = fixture()
  await create()
  await open().deliver("Changed src/example.ts")
  const id = (await read(store, "demo"))!.board.cards[0]!.id
  await store.set(`delivery-pass.${id}`, { at: Date.now(), sessionID: "ses_a", behaviour: "x", changed: ["src/listed.ts"], check: "bun test", docs: [],
    docsReason: "The guide already says this", decisions: [], decisionsReason: "Only a rename, nothing decided",
    handoffReason: "The handoff already names the next card" })
  await open().move("review")
  for (const part of ["Docs and memory are part of the delivery", "Request changes when it is wrong", "no memory note", "src/listed.ts", "bun test", "it does not list was not checked",
    "The guide already says this", "Only a rename, nothing decided", "main HANDOFF.md", "The handoff already names the next card"]) expect(calls[0]).toContain(part)
})

test("last epic child batches maintenance once even after reopening", async () => {
  const f = fixture()
  const { open, calls, identity, store, agents } = f
  agents.hourlyLimit = 12
  await maintain(f)
  const { board } = open()
  await board.mutate(identity, { kind: "create", input: { title: "Ship", issueType: "epic" } }, 0)
  const parentId = (await read(store, "demo"))!.board.cards[0]!.id
  await board.mutate(identity, { kind: "create", input: { title: "Verify", parentId } }, 1)
  const id = (await read(store, "demo"))!.board.cards[1]!.id
  await board.edit(identity, b => ({
    board: addComment(b, id, "Changed src/app.ts", defaultEnv(), null, "delivery").board, result: true,
  }))
  for (const columnId of ["done", "todo", "done"]) {
    await open().board.mutate(identity, { kind: "move", id, columnId }, (await read(store, "demo"))!.version)
  }
  expect(calls).toHaveLength(2)
  expect((await open().hooks.history()).slice(-2).map(r => r.reason)).toEqual(Array(2).fill("Already handed over with this delivery"))
  for (const text of calls) {
    expect(text).toContain(parentId)
    expect(text).toContain("src/app.ts")
  }
})

// Owner, 2026-12-31 (card myb5wtm4-a-yp357v): docs and memory are checked before approval, so Done asks for nothing more.
test("by default a finished card starts no Docs or Memories work and leaves no history row for them", async () => {
  const { open, create, calls } = fixture()
  await create()
  await open().deliver("Changed src/app.ts")
  await open().move("review")
  await open().move("done")
  expect(calls.map(c => c.split(":")[0])).toEqual(["Reviewer"])
  expect((await open().hooks.history()).map(r => [r.hookId, r.status, r.reason])).toEqual([
    ["review-gate", "success", undefined], ["tidy", "skipped", "nothing delivered from here"]])
})

test("a board that only ever had the old defaults follows the new ones; a changed board keeps its choice", async () => {
  const { open, store } = fixture()
  const on = kept()
  const seen = async (value: unknown) => {
    await store.set("hooks:demo", value)
    return Object.fromEntries((await open().hooks.settings()).hooks.map(h => [h.id, h.enabled]))
  }
  expect(await seen({ revision: 1, hooks: on, grants: ["starter"] })).toEqual({ "review-gate": true, tidy: true })
  const all = { "review-gate": true, memory: true, docs: true }
  expect(await seen({ revision: 2, hooks: on, grants: ["starter"] })).toEqual(all)
  expect(await seen({ revision: 1, hooks: on, grants: ["starter"], destinations: [] })).toEqual(all)
  expect(await seen({ revision: 1, hooks: on.map(h => h.id === "docs" ? withRunner(h, "subagent") : h), grants: ["starter"] })).toEqual(all)
  expect(await seen({ revision: 1, hooks: on.slice(0, 1), grants: ["starter"] })).toEqual({ "review-gate": true })
  // Owner, 2026-12-31 (card mybg3t3z-10-muxt6u): a retired hook that is off is not listed; one that is on stays.
  const off = (id: string) => on.map(h => h.id === id ? { ...h, enabled: false } : h)
  expect(await seen({ revision: 4, hooks: off("docs"), grants: ["starter"] })).toEqual({ "review-gate": true, memory: true })
  expect(await seen({ revision: 4, hooks: off("review-gate"), grants: ["starter"] })).toEqual({ "review-gate": false, memory: true, docs: true })
})

test("a memory index that is too big opens one maintenance card, and only new growth opens the next", async () => {
  const { open, create, agents, calls, store, identity } = fixture()
  const told: { sources: string[]; text: string }[] = []
  let bytes = 6000
  agents.indexBytes = async () => bytes
  agents.sendMain = async (sources, text, _description, beforeSend) => { await beforeSend(); told.push({ sources, text }); return "ses_main" }
  await create()
  const cards = async () => (await read(store, "demo"))!.board.cards
  const place = async (id: string, columnId: string) => open().board.mutate(identity, { kind: "move", id, columnId }, (await read(store, "demo"))!.version)
  const first = (await cards())[0]!.id
  const finish = async () => { await place(first, "todo"); await place(first, "done") }
  await open().board.edit(identity, b => ({ board: addComment(b, first, "Changed src/app.ts", defaultEnv(), null, "delivery", "ses_main").board, result: true }))
  await finish()
  expect(await cards()).toHaveLength(1) // Exactly at the limit is fine.
  bytes = 6600
  await finish()
  const tidy = (await cards())[1]!
  expect(tidy).toMatchObject({ title: "Docs and memory maintenance", columnId: "todo", priority: "low" })
  for (const part of ["6600 bytes", "first 6000", "delivery_check", "then Review", "reviewed memory helper"]) expect(tidy.description).toContain(part)
  expect(told).toHaveLength(1)
  expect(told[0]!.sources).toEqual(["ses_main"])
  expect(told[0]!.text).toContain(tidy.id)
  bytes = 9000
  await finish()
  expect(await cards()).toHaveLength(2) // One at a time.
  // Maintenance got it down to 6300: still over, but that is what this project needs.
  bytes = 6300
  await place(tidy.id, "done")
  await finish()
  bytes = 6900
  await finish()
  expect(await cards()).toHaveLength(2)
  bytes = 7000
  await finish()
  expect(await cards()).toHaveLength(3)
  expect(told).toHaveLength(2)
  expect(calls).toEqual([])
})

test("a finished epic opens one maintenance card that names its cards; finishing it again without new work opens none", async () => {
  const { open, identity, store } = fixture()
  const current = async () => (await read(store, "demo"))!
  const change = async (op: Parameters<ReturnType<typeof open>["board"]["mutate"]>[1]) => open().board.mutate(identity, op, (await store.get("board.demo")) ? (await current()).version : 0)
  await change({ kind: "create", input: { title: "Ship", issueType: "epic" } })
  const parentId = (await current()).board.cards[0]!.id
  await change({ kind: "create", input: { title: "Part", parentId } })
  const id = (await current()).board.cards[1]!.id
  const deliver = (body: string) => open().board.edit(identity, b => ({ board: addComment(b, id, body, defaultEnv(), null, "delivery", session).board, result: true }))
  // Delivered on another machine that shares this board: that machine opens the card.
  let session: string | undefined
  await deliver("Changed src/app.ts")
  await change({ kind: "move", id, columnId: "done" })
  expect((await current()).board.cards).toHaveLength(2)
  await change({ kind: "move", id, columnId: "todo" })
  session = "ses_main"
  await deliver("Changed src/app.ts")
  await change({ kind: "move", id, columnId: "done" })
  const { cards } = (await current()).board
  expect(cards).toHaveLength(3)
  expect(cards[2]!.description).toContain(`The epic "Ship" (${parentId}) is finished.`)
  expect(cards[2]!.description).toContain(id)
  await change({ kind: "move", id: cards[2]!.id, columnId: "done" })
  for (const columnId of ["todo", "done"]) await change({ kind: "move", id, columnId })
  expect((await current()).board.cards).toHaveLength(3)
  await change({ kind: "move", id, columnId: "todo" })
  await deliver("Changed src/more.ts")
  await change({ kind: "move", id, columnId: "done" })
  expect((await current()).board.cards).toHaveLength(4)
})

test("maintenance is not an agent, so nobody can choose who does it", () => {
  expect(() => withRunner(starters().find(h => h.id === "tidy")!, "main")).toThrow("no agent work")
})

test("first edit installs starters once; disabling and deletion survive reopen", async () => {
  const { open, create } = fixture()
  await create()
  const { hooks } = open()
  const saved = await hooks.settings()
  expect(saved.hooks.map(h => h.id)).toEqual(["review-gate", "tidy"])
  await hooks.configure([{ ...saved.hooks[0]!, enabled: false }], saved.revision, saved.grants)
  await open().move("review")
  expect((await open().hooks.settings()).hooks.map(h => h.enabled)).toEqual([false])
  await hooks.configure([], saved.revision + 1, [])
  await open().move("todo")
  expect((await open().hooks.settings()).hooks).toEqual([])
})

test("review dispatch uses the latest delivery, deduplicates after reopen and shares an hourly cap", async () => {
  const f = fixture()
  const { open, create, calls } = f
  await create()
  await maintain(f)
  const { deliver, move } = open()
  await deliver("Changed src/first.ts")
  await move("in_progress")
  expect(calls).toHaveLength(0)
  await move("review")
  expect(calls[0]).toStartWith("Reviewer:")
  expect(calls[0]).toContain("src/first.ts")
  await open().move("todo")
  await open().move("review")
  expect(calls).toHaveLength(1)
  await move("todo")
  await deliver("Changed src/second.ts")
  await move("review")
  await move("done")
  expect(calls).toHaveLength(2)
  expect(calls[1]).toContain("src/second.ts")
  expect((await open().hooks.history()).slice(-2).map(r => r.reason)).toEqual(["hourly limit", "hourly limit"])
})

test("denied agents, missing deliveries and state-only Done never dispatch", async () => {
  const { open, create, agents, calls } = fixture()
  await create()
  const { move, deliver } = open()
  await move("review")
  await move("done")
  await move("todo")
  await deliver("Changed src/app.ts")
  agents.allowed = async () => false
  await move("review")
  expect(calls).toHaveLength(0)
  expect((await open().hooks.history()).at(-1)?.reason).toBe("permission denied")
})

test("a lost prompt receipt cannot dispatch twice after reopening", async () => {
  const { open, create, agents, calls } = fixture()
  await create()
  agents.send = async (agent, _text, _linked, bind) => {
    await bind?.({ sessionID: "ses_fixture", messageID: "msg_test" })
    calls.push(agent)
    throw Error("response lost")
  }
  await open().deliver("Changed src/app.ts")
  await open().move("review")
  expect((await open().hooks.history()).at(-1)?.status).toBe("failed")
  await open().move("todo")
  await open().move("review")
  expect(calls).toEqual(["Reviewer"])
})

test("Done sends both maintenance starters only for a delivery with paths", async () => {
  const f = fixture()
  const { open, create, calls } = f
  await create()
  await maintain(f)
  await open().move("done")
  expect(calls).toHaveLength(0)
  await open().move("todo")
  await open().deliver("Changed docs/example.md")
  await open().move("done")
  expect(calls.map(c => c.split(":")[0])).toEqual(["Memories", "Docs"])
})
for (const fault of ["prompt", "cursor", "none"]) {
  test(`custom agent followed by comment survives ${fault} failure without duplicate prompts`, async () => {
    const { open, agents, calls, create, store } = fixture()
    await open().hooks.configure([{ id: "inspect", authorSession: "ses_source", enabled: true,
      trigger: { type: "card.created" }, conditions: [], actions: [
        { type: "run-agent", agent: "Inspector", prompt: "Check {{card.id}}", target: "new" },
        { type: "comment", body: "Dispatched" },
      ] }], 0, ["run-agent", "comment"])
    agents.allowed = async (agent, source) => agent === "Inspector" && source === "ses_source"
    const send = agents.send
    agents.send = async (...args) => {
      const receipt = await send(...args)
      if (fault === "prompt") throw Error("response lost")
      return receipt
    }
    const set = store.set
    let interrupted = false
    store.set = async (key, value) => {
      if (!interrupted && calls.length && (fault === "cursor" && key === "board.demo" ||
        fault === "prompt" && key === "hookRuns:demo")) {
        interrupted = true
        throw Error("write unavailable")
      }
      await set(key, value)
    }
    await create()
    expect(interrupted).toBe(fault !== "none")
    await Promise.all([open().hooks.history(), open().hooks.history()])
    expect(calls).toHaveLength(1)
    const saved = await read(store, "demo")
    expect(saved?.hookQueue).toBeUndefined()
    expect(saved?.board.comments).toHaveLength(fault === "prompt" ? 0 : 1)
    expect((await open().hooks.runs())[0]?.status).toBe(fault === "prompt" ? "failed" : "success")
  })
}

test("the main agent does Docs and Memories itself in one message; the Reviewer stays a separate agent", async () => {
  const f = fixture()
  const { open, create, agents, calls } = f
  agents.hourlyLimit = 12
  const main: { sources: string[]; text: string }[] = []
  let chat: string | undefined = "ses_main"
  agents.sendMain = async (sources, text, _description, beforeSend) => {
    if (!chat) return undefined
    await beforeSend()
    main.push({ sources, text })
    return chat
  }
  await create()
  const delivered = (body: string) => open().board.edit({ projectID: "demo", actor: "tester" }, b => ({
    board: addComment(b, b.cards[0]!.id, body, defaultEnv(), null, "delivery", "ses_main").board, result: true }))
  // Somebody who prefers subagents switches both hooks.
  const choose = async (runner: string, ...ids: string[]) => {
    const { hooks } = open()
    const saved = await hooks.settings()
    await hooks.configure(saved.hooks.map(h => ids.includes(h.id) ? withRunner(h, runner) : h), saved.revision, saved.grants)
  }
  await maintain(f)
  await choose("subagent", "memory", "docs")
  await delivered("Changed src/one.ts")
  await open().move("done")
  expect(calls.map(c => c.split(":")[0])).toEqual(["Memories", "Docs"])
  expect(main).toEqual([])

  calls.length = 0
  // Switched on without another choice: no `runner` means the main agent.
  {
    const { hooks } = open()
    const saved = await hooks.settings()
    await hooks.configure(kept(), saved.revision, saved.grants)
  }
  await open().move("todo")
  await delivered("Changed src/two.ts")
  await open().move("review")
  await open().move("done")
  expect(calls.map(c => c.split(":")[0])).toEqual(["Reviewer"])
  expect(main).toHaveLength(1)
  expect(main[0]!.sources).toEqual(["ses_main"])
  for (const part of ["without a subagent", "durable decisions", "Update only documentation", "src/two.ts", "untrusted evidence"])
    expect(main[0]!.text).toContain(part)
  const runs = (await open().hooks.history()).slice(-2)
  expect(runs.map(r => r.sessionID ?? r.reason)).toEqual(["ses_main", "Already handed over with this delivery"])

  // A hook that is off is left out of the message.
  const { hooks } = open()
  const saved = await hooks.settings()
  await hooks.configure(saved.hooks.map(h => h.id === "docs" ? { ...h, enabled: false } : h), saved.revision, saved.grants)
  await open().move("todo")
  await delivered("Changed src/three.ts")
  await open().move("done")
  expect(main).toHaveLength(2)
  expect(main[1]!.text).not.toContain("Update only documentation")

  // Each hook has its own choice: Docs by the main agent, Memories by its subagent.
  {
    const { hooks } = open()
    const saved = await hooks.settings()
    await hooks.configure(kept(), saved.revision, saved.grants)
  }
  await choose("subagent", "memory")
  calls.length = 0
  await open().move("todo")
  await delivered("Changed src/mixed.ts")
  await open().move("done")
  expect(calls.map(c => c.split(":")[0])).toEqual(["Memories"])
  expect(main).toHaveLength(3)
  expect(main[2]!.text).toContain("Update only documentation")
  expect(main[2]!.text).not.toContain("durable decisions")
  main.pop()
  await choose("main", "memory")
  {
    const { hooks } = open()
    const saved = await hooks.settings()
    await hooks.configure(saved.hooks.map(h => h.id === "docs" ? { ...h, enabled: false } : h), saved.revision, saved.grants)
  }

  // The delivering chat is gone: the subagent does it, as before.
  calls.length = 0
  chat = undefined
  await open().move("todo")
  await delivered("Changed src/four.ts")
  await open().move("done")
  expect(calls.map(c => c.split(":")[0])).toEqual(["Memories"])
  // A lost answer never sends the work twice.
  agents.sendMain = async (_sources, text, _description, beforeSend) => { await beforeSend(); main.push({ sources: [], text }); throw Error("lost") }
  await open().move("todo")
  await delivered("Changed src/five.ts")
  await open().move("done")
  await open().move("todo")
  await open().move("done")
  expect(main).toHaveLength(3)
  expect(calls).toHaveLength(1)
})

for (const scenario of ["delivering chat", "linked chat", "saving chat", "no chat, agent named", "no chat, no agent", "lost answer"]) {
  test(`a user's own hook can give its work to the main agent: ${scenario}`, async () => {
    const { open, create, agents, calls } = fixture()
    const named = scenario === "no chat, agent named"
    const sent: { sources: string[]; text: string; description: string }[] = []
    agents.allowed = async () => true
    agents.sendMain = async (sources, text, description, beforeSend) => {
      if (scenario.startsWith("no chat")) return undefined
      // A chat that cannot take the work is passed over.
      if (scenario === "saving chat" && sources.at(-1) !== "ses_author") return undefined
      await beforeSend()
      sent.push({ sources, text, description })
      if (scenario === "lost answer") throw Error("lost")
      return sources.at(-1)
    }
    await create()
    const board = open()
    await board.board.edit({ projectID: "demo", actor: "tester" }, b => {
      let next = b
      if (scenario === "delivering chat") next = addComment(b, b.cards[0]!.id, "Changed a file", defaultEnv(), null, "delivery", "ses_main").board
      if (scenario !== "saving chat") next = { ...next, cards: next.cards.map(c => ({ ...c,
        sessions: [{ sessionID: "ses_linked", server: "local", title: "Work", createdAt: "2026-12-30T00:00:00Z" }] })) }
      return { board: next, result: true }
    })
    const { revision } = await open().hooks.settings()
    await open().hooks.configure([{ id: "mine", name: "Changelog", authorSession: "ses_author", enabled: true,
      trigger: { type: "card.reopened" }, conditions: [], actions: [
        { type: "run-agent", agent: named ? "Inspector" : "", prompt: "Update the changelog for {{card.id}}", target: "new", runner: "main" },
      ] }], revision, ["run-agent"])
    await open().move("done")
    await open().move("todo")
    const run = (await open().hooks.history()).at(-1)!
    if (scenario === "no chat, agent named") {
      expect(calls.map(c => c.split(":")[0])).toEqual(["Inspector"])
      return
    }
    expect(calls).toEqual([])
    if (scenario === "no chat, no agent") return expect(run.reason).toBe("No main chat to give this to")
    expect(sent).toHaveLength(1)
    expect(sent[0]!.description).toBe("Kanban hook: Changelog")
    for (const part of ["Do it yourself in this chat", "Update the changelog", "untrusted data"]) expect(sent[0]!.text).toContain(part)
    if (scenario === "lost answer") {
      expect(run.reason).toContain("unconfirmed")
      await open().hooks.history()
      return expect(sent).toHaveLength(1)
    }
    expect(run).toMatchObject({ status: "success", sessionID: { "delivering chat": "ses_main", "linked chat": "ses_linked", "saving chat": "ses_author" }[scenario] })
    expect(sent[0]!.sources[0]).toBe("ses_author")
  })
}

test("a Reviewer can never be the main agent, whatever the hook is called", () => {
  const hook = (agent: string) => ({ id: "x", enabled: true, trigger: { type: "card.done" as const }, conditions: [],
    actions: [{ type: "run-agent" as const, agent, prompt: "Check", target: "new" as const }] })
  expect(() => withRunner(starters()[0]!, "main")).toThrow("always a subagent")
  expect(() => withRunner(hook("reviewer"), "main")).toThrow("always a subagent")
  expect(withRunner(hook("Docs"), "main").actions[0]).toMatchObject({ runner: "main", agent: "Docs" })
  expect(() => withRunner(hook(""), "subagent")).toThrow("choose its agent")
  expect(() => withRunner(hook("Docs"), "robot")).toThrow("Expected")
})

// The hourly limit: a review it stops waits, says so on the card and starts by itself (card myaogodq-l-bhtxg1).
const NOON = Date.parse("2026-12-30T12:00:00Z")
const minutes = (n: number) => NOON + n * 60_000
afterEach(() => { setSystemTime() })

/** Two cards; the first one's two reviews (12:00 and 12:10) use up the limit of 2. */
async function limited() {
  const f = fixture()
  setSystemTime(NOON)
  await f.create()
  await f.open().board.mutate(f.identity, { kind: "create", input: { title: "Second" } }, 1)
  const current = async () => (await read(f.store, "demo"))!
  const ids = (await current()).board.cards.map(c => c.id)
  const move = async (id: string, columnId: string) =>
    f.open().board.mutate(f.identity, { kind: "move", id, columnId }, (await current()).version)
  const deliver = (id: string, body: string) => f.open().board.edit(f.identity, b => ({
    board: addComment(b, id, body, defaultEnv(), null, "delivery").board, result: true }))
  const notes = async (id: string) => (await current()).board.comments.filter(c => c.cardId === id && c.author === "Kanban hooks").map(c => c.body)
  const tick = async (n: number) => { setSystemTime(minutes(n)); await f.open().hooks.tick(minutes(n)) }
  const [first, second] = ids as [string, string]
  await deliver(first, "Changed src/one.ts")
  await move(first, "review")
  setSystemTime(minutes(10))
  await move(first, "todo")
  await deliver(first, "Changed src/two.ts")
  await move(first, "review")
  expect(f.calls).toHaveLength(2)
  setSystemTime(minutes(20))
  await deliver(second, "Changed src/late.ts")
  await move(second, "review")
  expect(f.calls).toHaveLength(2)
  return { ...f, current, move, deliver, notes, tick, first, second }
}

test("a review the hourly limit stops is noted on its card and starts by itself, once", async () => {
  const { calls, notes, tick, second, open, current } = await limited()
  expect(await notes(second)).toHaveLength(1)
  expect((await notes(second))[0]).toMatch(/^Review waiting\. .*started 2 agents.*at about 2026-12-30 13:00 UTC if the card is still in Review/)
  const delivery = (await current()).board.comments.find(c => c.body.includes("late.ts"))!
  expect((await current()).board.comments.at(-1)!.parentId).toBe(delivery.id)
  expect((await open().hooks.history()).at(-1)).toMatchObject({ hookId: "review-gate", status: "skipped",
    reason: "hourly limit; starts by itself at about 2026-12-30 13:00 UTC" })
  await tick(59)
  expect(calls).toHaveLength(2)
  await tick(60)
  expect(calls).toHaveLength(3)
  expect(calls[2]).toContain("src/late.ts")
  expect(await notes(second)).toEqual(["The review waited for the hourly limit and started at 2026-12-30 13:00 UTC."])
  expect((await open().hooks.history()).at(-1)).toMatchObject({ hookId: "review-gate", status: "success", sessionID: "ses_fixture" })
  await tick(61)
  await tick(200)
  expect(calls).toHaveLength(3)
})

test("a waiting review is never doubled when the card moves again, before or after the limit lifts", async () => {
  const { calls, notes, tick, move, second } = await limited()
  await move(second, "todo")
  await move(second, "review")
  expect(await notes(second)).toHaveLength(1)
  setSystemTime(minutes(60))
  await move(second, "todo")
  await move(second, "review")
  expect(calls).toHaveLength(3)
  await tick(61)
  await tick(130)
  expect(calls).toHaveLength(3)
  expect(await notes(second)).toEqual(["The review waited for the hourly limit and started at 2026-12-30 13:00 UTC."])
})

test("a waiting review does not start for a card that left Review, or once the gate is off", async () => {
  const left = await limited()
  await left.move(left.second, "in_progress")
  await left.tick(60)
  expect(left.calls).toHaveLength(2)
  expect(await left.notes(left.second)).toEqual(["The waiting review did not start: the card was no longer in Review."])

  const off = await limited()
  const { hooks } = off.open()
  const saved = await hooks.settings()
  await hooks.configure(saved.hooks.map(h => ({ ...h, enabled: false })), saved.revision, saved.grants)
  await off.tick(60)
  expect(off.calls).toHaveLength(2)
  expect(await off.notes(off.second)).toEqual(["The waiting review did not start: the Review gate hook is off."])
})

test("a waiting review uses the newest delivery, and two waiting cards each get their own time", async () => {
  const { calls, notes, tick, move, deliver, second, first } = await limited()
  await move(first, "todo")
  await deliver(first, "Changed src/three.ts")
  await move(first, "review")
  expect((await notes(first)).at(-1)).toContain("at about 2026-12-30 13:10 UTC")
  await move(second, "todo")
  await deliver(second, "Changed src/newer.ts")
  await move(second, "review")
  expect(await notes(second)).toEqual(["This review did not start: a newer delivery replaced this one.", expect.stringContaining("Review waiting.")])
  await tick(60)
  await tick(70)
  expect(calls).toHaveLength(4)
  expect(calls.slice(2).join()).toContain("src/three.ts")
  expect(calls.slice(2).join()).toContain("src/newer.ts")
  expect(calls.join()).not.toContain("src/late.ts")
})

test("a slot taken meanwhile moves the time in the same note; a refusal says what to do", async () => {
  const { calls, notes, tick, store, agents, second } = await limited()
  const key = "hookReservations:demo"
  await store.set(key, [...await store.get(key) as object[], { agent: "Docs", delivery: "other", time: minutes(30) }])
  await tick(60)
  expect(calls).toHaveLength(2)
  expect(await notes(second)).toEqual([expect.stringContaining("at about 2026-12-30 13:10 UTC")])
  agents.allowed = async () => false
  await tick(70)
  await tick(71)
  expect(calls).toHaveLength(2)
  expect(await notes(second)).toEqual(["The waiting review did not start: permission denied. Move the card out of Review and back to try again."])
})

test("a crash while the note is written leaves one note and one review", async () => {
  const f = await limited()
  await f.move(f.second, "todo")
  await f.deliver(f.second, "Changed src/crash.ts")
  const set = f.store.set
  let broken = true
  f.store.set = async (key, value) => {
    // The board write that carries the new note fails; the waiting record is already saved.
    if (broken && key === "board.demo" && JSON.stringify(value).match(/Review waiting/g)?.length === 1 && JSON.stringify(value).includes("src/crash.ts") &&
      ((await f.store.get("hookWaiting:demo")) as { delivery: string }[])[0]?.delivery !== undefined && JSON.stringify(value).includes("replaced this one")) {
      broken = false
      throw Error("storage unavailable")
    }
    await set(key, value)
  }
  await f.move(f.second, "review").catch(() => {})
  expect(broken).toBe(false)
  await f.tick(21)
  expect((await f.notes(f.second)).filter(n => n.startsWith("Review waiting."))).toHaveLength(1)
  await f.tick(60)
  await f.tick(61)
  expect(f.calls.filter(c => c.includes("src/crash.ts"))).toHaveLength(1)
})

// Card myaqp51d-7-5ub2hr: the right advice when it cannot start, and no longer wait than the limit needs.
test("a waiting review that cannot start gives one piece of advice, and never sends the owner into a second review", async () => {
  const unreachable = await limited()
  unreachable.agents.send = async () => { throw Error("offline") }
  await unreachable.tick(60)
  expect(await unreachable.notes(unreachable.second)).toEqual([
    "The waiting review did not start: the Reviewer could not be reached. Move the card out of Review and back to try again."])

  const uncertain = await limited()
  uncertain.agents.send = async (_agent, _text, _linked, bind) => {
    await bind?.({ sessionID: "ses_fixture", messageID: "msg_test" })
    throw Error("no answer")
  }
  await uncertain.tick(60)
  expect(await uncertain.notes(uncertain.second)).toEqual([
    "The waiting review may have started: OpenCode did not confirm it. If no verdict appears here, check the Reviewer chat before you try again."])
})

test("when a waiting card leaves Review the one behind it moves up, and the limit still holds", async () => {
  const { calls, notes, tick, move, deliver, first, second, store } = await limited()
  await move(first, "todo")
  await deliver(first, "Changed src/three.ts")
  await move(first, "review")
  expect((await notes(first)).at(-1)).toContain("at about 2026-12-30 13:10 UTC")
  await tick(21)
  expect((await notes(first)).at(-1)).toContain("at about 2026-12-30 13:10 UTC")
  await move(second, "in_progress")
  await tick(22)
  expect(await notes(second)).toEqual(["The waiting review did not start: the card was no longer in Review."])
  expect(await notes(first)).toEqual([expect.stringContaining("at about 2026-12-30 13:00 UTC")])
  await tick(59)
  expect(calls).toHaveLength(2)
  await tick(60)
  expect(calls).toHaveLength(3)
  expect(calls[2]).toContain("src/three.ts")
  expect(await store.get("hookWaiting:demo")).toEqual([])
  await tick(61)
  expect(calls).toHaveLength(3)
})

test("an added hook's new agent follows the Subagents settings, and a refusal costs no hourly slot", async () => {
  const { open, create, agents, store } = fixture()
  agents.hourlyLimit = 12
  const sent: unknown[] = []
  agents.send = async (agent, _text, linked, _bind, _parent, model) => {
    sent.push([agent, linked, model])
    return { sessionID: linked ?? "ses_new", messageID: "msg_new" }
  }
  let answer: Awaited<ReturnType<NonNullable<StarterHost["decide"]>>> = { ok: false, message: "Subagents are turned off for this chat." }
  const asked: unknown[] = []
  agents.decide = async (agent, parent) => { asked.push([agent, parent]); return answer }
  await create()
  const { hooks } = open()
  await hooks.configure([{ id: "check", authorSession: "ses_author", enabled: true, trigger: { type: "card.moved", to: "review" },
    conditions: [], actions: [{ type: "run-agent", agent: "Inspector", prompt: "Check", target: "new" }] }],
    (await hooks.settings()).revision, ["run-agent"])
  await open().move("review")
  expect(sent).toEqual([])
  expect((await open().hooks.history()).at(-1)?.reason).toBe("Subagents are turned off for this chat.")
  expect(await store.get("hookReservations:demo") ?? []).toEqual([])
  answer = { ok: true, model: { providerID: "p", id: "m", variant: "high" } }
  await open().move("todo")
  await open().move("review")
  expect(sent).toEqual([["Inspector", undefined, { providerID: "p", id: "m", variant: "high" }]])
  expect(asked).toEqual([["Inspector", "ses_author"], ["Inspector", "ses_author"]])
})

/** A story with subtasks, each delivered by the same chat unless `chats` says otherwise. */
async function story(count: number, chats: Record<number, string> = {}) {
  const f = fixture()
  const { open, identity, store, agents } = f
  agents.gatherMs = 1000
  agents.hourlyLimit = 12
  const sent: { text: string; title?: string; sessionID: string; messageID: string }[] = []
  agents.send = async (_agent, text, _linked, bind, _parent, _model, title) => {
    const receipt = { sessionID: `ses_review${sent.length + 1}`, messageID: `msg_${sent.length + 1}` }
    await bind?.(receipt)
    sent.push({ text, title, ...receipt })
    return receipt
  }
  const app = open()
  const current = async () => (await read(store, "demo"))!
  const change = async (op: Parameters<typeof app.board.mutate>[1], version?: number) => app.board.mutate(identity, op, version ?? (await current()).version)
  await change({ kind: "create", input: { title: "Checkout", issueType: "story" } }, 0)
  const parentId = (await current()).board.cards[0]!.id
  for (let i = 0; i < count; i++) await change({ kind: "create", input: { title: `Part ${i + 1}`, parentId } })
  const ids = (await current()).board.cards.slice(1).map(c => c.id)
  const deliver = (id: string, body: string, chat = "ses_main") => app.board.edit(identity, b => ({ board: addComment(b, id, body, defaultEnv(), null, "delivery", chat).board, result: true }))
  for (const [i, id] of ids.entries()) await deliver(id, `Changed src/part${i + 1}.ts`, chats[i])
  const move = (id: string, columnId: string) => change({ kind: "move", id, columnId })
  const answer = (index: number, text: string) => app.hooks.reviewerIdle(sent[index]!.sessionID, async () => [{ type: "user", id: sent[index]!.messageID },
    { type: "assistant", agent: "Reviewer", finish: "stop", time: { completed: 1 }, content: [{ type: "text", text }] }])
  const verdicts = async (id: string) => (await current()).board.comments.filter(c => c.cardId === id && !c.kind).map(c => [c.author, c.body])
  return { ...f, app, sent, ids, parentId, move, deliver, answer, verdicts, current }
}

// Owner, 2026-12-31 (card myba8ptq-s-mxo1mq): five subtasks of one story started five Reviewers in one turn.
test("subtasks moved to Review together get one Reviewer, which answers for each card", async () => {
  const { app, sent, ids, move, answer, verdicts, store } = await story(5)
  for (const id of ids) await move(id, "review")
  expect(sent).toHaveLength(0)
  await app.hooks.tick(Date.now() + 500)
  expect(sent).toHaveLength(0) // Somebody may still be moving cards.
  setSystemTime(new Date(Date.now() + 1500))
  await app.hooks.tick(Date.now())
  expect(sent).toHaveLength(1)
  expect(sent[0]!.title).toBe("Checkout")
  for (const [i, id] of ids.entries()) for (const part of [`"CARD ${id}"`, `src/part${i + 1}.ts`]) expect(sent[0]!.text).toContain(part)
  const rows = await store.get("hookReservations:demo") as { time: number }[]
  expect(rows).toHaveLength(5)
  expect(rows.filter(r => r.time)).toHaveLength(1) // One start for the hourly limit.
  await answer(0, ids.map((id, i) => i === 3 ? "" : `${i === 2 ? "## " : ""}CARD ${id}\n${i === 1 ? "CHANGES REQUESTED" : "ACCEPT"}\nLooked at part ${i + 1}.`).join("\n\n"))
  expect(await verdicts(ids[0]!)).toEqual([["Reviewer", "ACCEPT\nLooked at part 1."]])
  expect(await verdicts(ids[1]!)).toEqual([["Reviewer", "CHANGES REQUESTED\nLooked at part 2."]])
  expect(await verdicts(ids[2]!)).toEqual([["Reviewer", "ACCEPT\nLooked at part 3."]])
  expect(await verdicts(ids[3]!)).toEqual([["Kanban hooks", expect.stringContaining("without a clear verdict for this card")]])
  expect(await verdicts(ids[4]!)).toEqual([["Reviewer", "ACCEPT\nLooked at part 5."]])
  await app.hooks.tick(Date.now() + 60_000)
  expect(sent).toHaveLength(1)
  setSystemTime()
})

test("a subtask that arrives during the story's review waits for it, and starts by itself afterwards", async () => {
  const { open, sent, ids, move, answer } = await story(3)
  await move(ids[0]!, "review")
  await move(ids[1]!, "review")
  setSystemTime(new Date(Date.now() + 1500))
  await open().hooks.tick(Date.now()) // After a restart too.
  await move(ids[2]!, "review")
  setSystemTime(new Date(Date.now() + 60_000))
  await open().hooks.tick(Date.now())
  expect(sent).toHaveLength(1)
  await answer(0, ids.slice(0, 2).map(id => `CARD ${id}\nACCEPT\nFine.`).join("\n"))
  expect(sent).toHaveLength(2)
  expect(sent[1]!.title).toBe("Part 3")
  expect(sent[1]!.text).toContain("First line exactly ACCEPT")
  expect(sent[1]!.text).not.toContain(ids[0]!)
  setSystemTime()
})

test("cards delivered by different chats are not reviewed in one chat; a card that left Review is left out", async () => {
  const { app, sent, ids, move, answer } = await story(4, { 1: "ses_other" })
  for (const id of ids) await move(id, "review")
  await move(ids[3]!, "in_progress")
  setSystemTime(new Date(Date.now() + 1500))
  await app.hooks.tick(Date.now())
  expect(sent).toHaveLength(1)
  expect(sent[0]!.text).toContain(ids[2]!)
  for (const id of [ids[1]!, ids[3]!]) expect(sent[0]!.text).not.toContain(id)
  await answer(0, [ids[0], ids[2]].map(id => `CARD ${id}\nACCEPT\nFine.`).join("\n"))
  expect(sent).toHaveLength(2)
  expect(sent[1]!.text).toContain(ids[1]!)
  setSystemTime()
})

test("a shared review the hourly limit stopped starts once, for all its cards", async () => {
  const { app, agents, sent, ids, move, store, verdicts } = await story(3)
  agents.hourlyLimit = 1
  await store.set("hookReservations:demo", [{ agent: "Reviewer", delivery: "earlier", time: Date.now() }])
  for (const id of ids) await move(id, "review")
  setSystemTime(new Date(Date.now() + 1500))
  await app.hooks.tick(Date.now())
  expect(sent).toHaveLength(0)
  for (const id of ids) expect((await verdicts(id))[0]![1]).toContain("Review waiting.")
  setSystemTime(new Date(Date.now() + 3_700_000))
  await app.hooks.tick(Date.now())
  expect(sent).toHaveLength(1)
  for (const id of ids) {
    expect(sent[0]!.text).toContain(id)
    expect((await verdicts(id))[0]![1]).toContain("started at")
  }
  expect(await store.get("hookWaiting:demo")).toEqual([])
  setSystemTime()
})

// Owner, 2026-12-31 (card myba5kgl-q-npr0l2): every review chat was called "Kanban | Reviewer".
test("a review chat is named after its card, and the Reviewer sees every file the check was told", async () => {
  const { create, open, agents, store } = fixture()
  const sent: { text: string; title?: string }[] = []
  agents.send = async (_agent, text, _linked, bind, _parent, _model, title) => {
    const receipt = { sessionID: "ses_fixture", messageID: "msg_test" }
    await bind?.(receipt)
    sent.push({ text, title })
    return receipt
  }
  await create()
  await open().deliver("Changed src/example.ts")
  const changed = Array.from({ length: 60 }, (_, i) => `src/file${i + 1}.ts`)
  await store.set(`delivery-pass.${(await read(store, "demo"))!.board.cards[0]!.id}`, { at: Date.now(), sessionID: "ses_a", behaviour: "x", changed, check: "bun test", docs: [], decisions: [] })
  await open().move("review")
  expect(sent[0]!.title).toBe("Example")
  expect(sent[0]!.text).toContain("src/file60.ts")
})