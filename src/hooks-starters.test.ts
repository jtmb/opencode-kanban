import { withRunner } from "./hooks-engine"
import { starters } from "./hooks-starters"
import { expect, test } from "bun:test"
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

test("last epic child batches maintenance once even after reopening", async () => {
  const { open, calls, identity, store, agents } = fixture()
  agents.hourlyLimit = 12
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
    expect(text).toContain("Consolidate")
    expect(text).toContain(parentId)
    expect(text).toContain("src/app.ts")
  }
})

test("oversized memory index triggers a maintenance batch rather than routine edits", async () => {
  const { open, agents, calls, create } = fixture()
  agents.indexBytes = async () => 6001
  await create()
  await open().deliver("Changed docs/example.md")
  await open().move("done")
  expect(calls.filter(t => t.includes("Consolidate"))).toHaveLength(2)
})

test("first edit installs starters once; disabling and deletion survive reopen", async () => {
  const { open, create } = fixture()
  await create()
  const { hooks } = open()
  const saved = await hooks.settings()
  expect(saved.hooks.map(h => h.id)).toEqual(["review-gate", "memory", "docs"])
  await hooks.configure([{ ...saved.hooks[0]!, enabled: false }], saved.revision, saved.grants)
  await open().move("review")
  expect((await open().hooks.settings()).hooks.map(h => h.enabled)).toEqual([false])
  await hooks.configure([], saved.revision + 1, [])
  await open().move("todo")
  expect((await open().hooks.settings()).hooks).toEqual([])
})

test("review dispatch uses the latest delivery, deduplicates after reopen and shares an hourly cap", async () => {
  const { open, create, calls } = fixture()
  await create()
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
  const { open, create, calls } = fixture()
  await create()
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
  const { open, create, agents, calls } = fixture()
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
  await choose("subagent", "memory", "docs")
  await delivered("Changed src/one.ts")
  await open().move("done")
  expect(calls.map(c => c.split(":")[0])).toEqual(["Memories", "Docs"])
  expect(main).toEqual([])

  calls.length = 0
  // The default, also for boards saved before the choice existed: no `runner` means the main agent.
  {
    const { hooks } = open()
    const saved = await hooks.settings()
    await hooks.configure(starters(), saved.revision, saved.grants)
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
    await hooks.configure(saved.hooks.map(h => ({ ...h, enabled: true })), saved.revision, saved.grants)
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