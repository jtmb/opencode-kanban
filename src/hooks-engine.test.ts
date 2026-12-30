import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { addFieldDef, createCard, moveCard, updateCard } from "./board"
import { emptyBoard } from "./model"
import { testEnv } from "./testkit"
import { hookEngine, type Hook, type HookHost } from "./hooks-engine"

function fixture() {
  const env = testEnv()
  const epic = createCard(emptyBoard(), { title: "Ship", issueType: "epic" }, env)
  const { board, card } = createCard(epic.board, { title: "Build", parentId: epic.card.id }, env)
  card.customFields.labels = ["release"]
  const db = new Map<string, string>()
  let current = board
  const host: HookHost = {
    env, read: async () => current,
    commit: async (before, after) => { expect(before).toBe(current); current = after },
    allow: async () => true,
    get: async key => JSON.parse(db.get(key) ?? "null"),
    set: async (key, value) => { db.set(key, JSON.stringify(value)) },
  }
  const event = { type: "card.created" as const, cardId: card.id }
  const hook: Hook = { id: "first", enabled: true, trigger: { type: event.type }, conditions: [],
    actions: [{ type: "comment", body: "Ready" }] }
  return { host, event, hook, db }
}

test("conditions are conjunctive; preview, disabled and mismatched hooks cannot act", async () => {
  const { host, hook, event, db } = fixture()
  const engine = hookEngine(host, "a")
  hook.conditions = [{ field: "type", value: "task" }, { field: "column", value: "todo" },
    { field: "priority", value: "none" }, { field: "assignee", value: "" },
    { field: "label", value: "release" }, { field: "has-parent", value: true }, { field: "parent-type", value: "epic" }]
  expect((await engine.run([hook], event, true))[0]?.status).toBe("preview")
  expect(db.size).toBe(0)
  expect((await engine.run([{ ...hook, enabled: false }], event))[0]?.reason).toBe("disabled")
  hook.conditions.push({ field: "label", value: "other" })
  expect((await engine.run([hook], event))[0]?.reason).toBe("condition")
  expect((await host.read()).comments).toHaveLength(0)
})

test("a self move cannot recur; only three hooks execute on a branch", async () => {
  const { host, hook, event } = fixture()
  const engine = hookEngine(host, "a")
  const hooks: Hook[] = [
    { ...hook, trigger: { type: "card.moved" }, actions: [{ type: "move", column: "in_progress" }] },
    { ...hook, id: "second", trigger: { type: "card.moved", from: "todo", to: "in_progress" } },
    { ...hook, id: "third", trigger: { type: "card.commented" }, actions: [{ type: "set-field", field: "assignee", value: "Alex" }] },
    { ...hook, id: "fourth", trigger: { type: "card.assigned" } },
  ]
  const runs = await engine.run(hooks, { ...event, type: "card.moved", from: "review", to: "todo" })
  expect(runs.filter(r => r.status === "success").map(r => r.hookId)).toEqual(["first", "second", "third"])
  expect(runs.map(r => r.reason)).toContain("cycle")
  expect(runs.map(r => r.reason)).toContain("depth")
  expect((await host.read()).comments).toHaveLength(1)
})

test("subtasks and notifications run in order; denial stops actions and history survives reopening", async () => {
  const { host, hook, event } = fixture()
  const engine = hookEngine(host, "a")
  hook.actions = [{ type: "create-subtask", title: "Check" }, { type: "notify", text: "Created" }]
  await engine.run([hook], event)
  expect((await host.read()).cards.at(-1)?.parentId).toBe(event.cardId)
  expect((await host.read()).notifications).toMatchObject([{ kind: "hook", text: "Created", cardId: event.cardId, readAt: null }])
  host.allow = async () => false
  await engine.run([hook], event)
  const reopened = await hookEngine(host, "a").history()
  expect(reopened.map(r => r.status)).toEqual(["success", "skipped", "failed"])
  expect(reopened[1]?.reason).toBe("cycle")
  expect(reopened[2]?.reason).toBe("permission denied")
  expect(await hookEngine(host, "b").history()).toEqual([])
  expect((await host.read()).cards).toHaveLength(3)
  for (let i = 0; i < 201; i++) await engine.run([{ ...hook, id: String(i) }], event)
  const history = await hookEngine(host, "a").history()
  expect(history).toHaveLength(200)
  expect(history[0]?.hookId).toBe("1")
  expect(history.at(-1)?.hookId).toBe("200")
})

test("disk-backed history survives a fresh engine; storage failure prevents execution", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kanban-hook-"))
  try {
    const { host, hook, event } = fixture()
    const file = join(dir, "history.json")
    await writeFile(file, "[]")
    const open = () => hookEngine({ ...host,
      get: async () => JSON.parse(await readFile(file, "utf8")),
      set: async (_, rows) => writeFile(file, JSON.stringify(rows)),
    }, "board")
    const engine = open()
    await Promise.all([engine.run([hook], event), engine.run([hook], event)])
    expect((await open().history()).map(r => r.status)).toEqual(["success", "success"])
    host.set = async () => { throw Error("disk full") }
    await expect(hookEngine(host, "board").run([hook], event)).rejects.toThrow("disk full")
    expect((await host.read()).comments).toHaveLength(2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// Card my3vjuvm-f-l5yn1t: labels are a "Labels" (or "Label") custom field saved under its generated ID; the old literal
// customFields.labels key still counts, and other multi-select fields are not labels.
test("a label condition matches a Labels custom field set on the card, and stops after the label is removed", async () => {
  const env = testEnv()
  let board = addFieldDef(emptyBoard(), { name: "Labels", type: "multi_select", options: ["release", "docs"] }, env)
  board = addFieldDef(board, { name: "Areas", type: "multi_select", options: ["release", "api"] }, env)
  board = addFieldDef(board, { name: "Tier", type: "single_select", options: ["gold"] }, env)
  const labels = board.customFieldDefs.find(d => d.name === "Labels")!, areas = board.customFieldDefs.find(d => d.name === "Areas")!, tier = board.customFieldDefs.find(d => d.name === "Tier")!
  const created = createCard(board, { title: "Build", customFields: { [labels.id]: ["release"], [areas.id]: ["api"], [tier.id]: "gold" } }, env)
  expect(created.card.customFields).toEqual({ [labels.id]: ["release"], [areas.id]: ["api"], [tier.id]: "gold" })
  let current = moveCard(created.board, created.card.id, "in_progress", undefined, env)
  const moved = { type: "card.moved" as const, cardId: created.card.id, from: "todo", to: "in_progress" }
  const db = new Map<string, string>()
  const host: HookHost = { env, read: async () => current, commit: async (_before, after) => { current = after },
    allow: async () => true, get: async key => JSON.parse(db.get(key) ?? "null"), set: async (key, value) => { db.set(key, JSON.stringify(value)) } }
  const hook: Hook = { id: "labeled", enabled: true, trigger: { type: "card.moved" },
    conditions: [{ field: "label", value: "release" }], actions: [{ type: "comment", body: "Labeled" }] }
  const engine = hookEngine(host, "labels")
  // Preview matches and does nothing; the real run adds the comment exactly once.
  expect((await engine.run([hook], moved, true))[0]).toMatchObject({ status: "preview" })
  expect(current.comments).toHaveLength(0)
  expect((await engine.run([hook], moved))[0]).toMatchObject({ status: "success" })
  expect(current.comments.filter(c => c.body === "Labeled")).toHaveLength(1)
  // A different label value does not match.
  expect((await engine.run([{ ...hook, conditions: [{ field: "label", value: "docs" }] }], moved))[0]).toMatchObject({ status: "skipped", reason: "condition" })
  // Removing the label on the card stops the match, through a normal card edit.
  current = updateCard(current, created.card.id, { customFields: { ...current.cards.find(c => c.id === created.card.id)!.customFields, [labels.id]: [] } }, env)
  expect((await engine.run([hook], moved))[0]).toMatchObject({ status: "skipped", reason: "condition" })
  expect(current.comments.filter(c => c.body === "Labeled")).toHaveLength(1)
  // An unrelated multi-select field with the same option text is not a label, and a single-select "Label" field counts.
  current = updateCard(current, created.card.id, { customFields: { [areas.id]: ["release"], [tier.id]: "gold" } }, env)
  expect((await engine.run([hook], moved))[0]).toMatchObject({ status: "skipped", reason: "condition" })
  const single = updateCard(current, created.card.id, { customFields: { [tier.id]: "gold" } }, env)
  const singleBoard = { ...single, customFieldDefs: [...single.customFieldDefs, { id: "label_single", name: "Label", type: "single_select" as const, options: ["gold"] }] }
  current = { ...singleBoard, cards: singleBoard.cards.map(c => c.id === created.card.id ? { ...c, customFields: { ...c.customFields, label_single: "gold" } } : c) }
  expect((await engine.run([{ ...hook, conditions: [{ field: "label", value: "gold" }] }], moved))[0]).toMatchObject({ status: "success" })
  // The legacy literal customFields.labels key still matches (list or single string).
  current = updateCard(single, created.card.id, { customFields: { labels: ["release"] } }, env)
  expect((await engine.run([hook], moved))[0]).toMatchObject({ status: "success" })
  current = updateCard(single, created.card.id, { customFields: { labels: "release" } }, env)
  expect((await engine.run([hook], moved))[0]).toMatchObject({ status: "success" })
})
