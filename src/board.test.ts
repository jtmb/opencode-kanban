import { describe, expect, test } from "bun:test"
import * as B from "./board"
import { applyPanelOp } from "./board-ops"
import { decodeBoard, emptyBoard, encodeBoard, type Activity, type Board } from "./model"
import { testEnv } from "./testkit"

function seeded() {
  const env = testEnv()
  let board: Board = emptyBoard()
  const ids: string[] = []
  for (const title of ["Alpha", "Beta", "Gamma"]) {
    const result = B.createCard(board, { title }, env)
    board = result.board
    ids.push(result.card.id)
    env.tick()
  }
  return { env, board, ids }
}

const order = (board: Board, column: string) => B.columnCards(board, column).map((c) => c.title)

describe("ranks", () => {
  test("rankBetween with open ends returns a middle digit", () => {
    expect(B.rankBetween()).toBe("i")
  })
  test("rankBetween sorts strictly between its bounds", () => {
    for (const [a, b] of [["a", "b"], ["i", "j"], ["0i", "1"], ["az", "b"], [undefined, "1"], ["zz", undefined]] as const) {
      const r = B.rankBetween(a, b)
      if (a) expect(r > a).toBe(true)
      if (b) expect(r < b).toBe(true)
    }
  })
  test("rankBetween never ends in 0 and keeps room before itself", () => {
    let hi = "1"
    for (let i = 0; i < 30; i++) {
      hi = B.rankBetween(undefined, hi)
      expect(hi.endsWith("0")).toBe(false)
    }
  })
  test("rankBetween rejects inverted bounds", () => {
    expect(() => B.rankBetween("b", "a")).toThrow()
  })
  test("spreadRanks gives distinct ascending ranks", () => {
    const ranks = B.spreadRanks(100)
    expect(new Set(ranks).size).toBe(100)
    expect([...ranks].sort()).toEqual(ranks)
  })
  test("rebalance keeps a column's order", () => {
    const { board } = seeded()
    const balanced = B.rebalanceColumn(board, "todo")
    expect(order(balanced, "todo")).toEqual(order(board, "todo"))
  })
})

describe("cards", () => {
  test("create puts the card at the end of the first column", () => {
    const { board } = seeded()
    expect(order(board, "todo")).toEqual(["Alpha", "Beta", "Gamma"])
  })
  test("create requires a title", () => {
    expect(() => B.createCard(emptyBoard(), { title: "  " }, testEnv())).toThrow("A card needs a title.")
  })
  test("create copies the estimate into remaining (Ingenium createTask)", () => {
    const { card } = B.createCard(emptyBoard(), { title: "x", estimateMinutes: 90 }, testEnv())
    expect(card.remainingMinutes).toBe(90)
    expect(card.spentMinutes).toBe(0)
  })
  test("create logs a created activity", () => {
    const { board, card } = B.createCard(emptyBoard(), { title: "x" }, testEnv())
    expect(B.activityFor(board, card.id).map((a) => a.type)).toEqual(["created"])
  })
  test("update changes fields and logs which ones", () => {
    const { board, ids, env } = seeded()
    const next = B.updateCard(board, ids[0]!, { title: "Alpha 2", priority: "high" }, env)
    expect(B.getCard(next, ids[0]!)!.title).toBe("Alpha 2")
    const edit = B.activityFor(next, ids[0]!).find((a) => a.type === "edited")!
    expect(edit.payload.fields).toEqual(["title", "priority"])
  })
  test("update with no real change logs nothing", () => {
    const { board, ids, env } = seeded()
    const next = B.updateCard(board, ids[0]!, { title: "Alpha" }, env)
    expect(B.activityFor(next, ids[0]!).filter((a) => a.type === "edited")).toHaveLength(0)
  })
  test("update rejects negative minutes", () => {
    const { board, ids, env } = seeded()
    expect(() => B.updateCard(board, ids[0]!, { spentMinutes: -1 }, env)).toThrow()
  })
  test("delete removes the card with its comments, links, activity and notifications", () => {
    const { board, ids, env } = seeded()
    let next = B.addComment(board, ids[0]!, "hi", env).board
    next = B.addLink(next, ids[0]!, ids[1]!, "blocks", env)
    next.notifications.push({ id: "n", recipient: "a", cardId: ids[0]!, kind: "assigned", at: "", readAt: null })
    next = B.deleteCard(next, ids[0]!)
    expect(B.getCard(next, ids[0]!)).toBeUndefined()
    expect(next.comments).toHaveLength(0)
    expect(next.links).toHaveLength(0)
    expect(next.notifications).toHaveLength(0)
    expect(next.activity.some((a) => a.cardId === ids[0])).toBe(false)
  })
  test("delete detaches children instead of deleting them", () => {
    const { board, ids, env } = seeded()
    const next = B.deleteCard(B.updateCard(board, ids[1]!, { parentId: ids[0]! }, env), ids[0]!)
    expect(B.getCard(next, ids[1]!)!.parentId).toBeNull()
  })
  test("mutations never change the input board", () => {
    const { board, ids, env } = seeded()
    const before = JSON.stringify(board)
    B.moveCard(board, ids[0]!, "done", 0, env)
    B.updateCard(board, ids[0]!, { title: "z" }, env)
    expect(JSON.stringify(board)).toBe(before)
  })
})

describe("moves", () => {
  test("move across columns lands at the requested index", () => {
    const { board, ids, env } = seeded()
    let next = B.moveCard(board, ids[0]!, "review", undefined, env)
    next = B.moveCard(next, ids[1]!, "review", 0, env)
    expect(order(next, "review")).toEqual(["Beta", "Alpha"])
  })
  test("move within a column reorders and persists through rank", () => {
    const { board, ids, env } = seeded()
    const next = B.moveCard(board, ids[2]!, "todo", 0, env)
    expect(order(next, "todo")).toEqual(["Gamma", "Alpha", "Beta"])
    expect(order(JSON.parse(JSON.stringify(next)), "todo")).toEqual(["Gamma", "Alpha", "Beta"])
  })
  test("entering Done stamps completedAt and leaving clears it", () => {
    const { board, ids, env } = seeded()
    const done = B.moveCard(board, ids[0]!, "done", undefined, env)
    expect(B.getCard(done, ids[0]!)!.completedAt).not.toBeNull()
    const back = B.moveCard(done, ids[0]!, "todo", undefined, env)
    expect(B.getCard(back, ids[0]!)!.completedAt).toBeNull()
  })
  test("cross-column move logs moved with from and to", () => {
    const { board, ids, env } = seeded()
    const next = B.moveCard(board, ids[0]!, "review", undefined, env)
    const moved = B.activityFor(next, ids[0]!).find((a) => a.type === "moved")!
    expect(moved.payload).toEqual({ from: "todo", to: "review", fromName: "Todo", toName: "Review" })
  })
  test("move into a missing column fails", () => {
    const { board, ids, env } = seeded()
    expect(() => B.moveCard(board, ids[0]!, "nope", 0, env)).toThrow("That column no longer exists.")
  })
  test("many inserts at the front stay ordered (rebalance when ranks collide)", () => {
    const { board, ids, env } = seeded()
    let next = board
    for (let i = 0; i < 60; i++) next = B.moveCard(next, i % 2 ? ids[0]! : ids[2]!, "todo", 0, env)
    expect(B.columnCards(next, "todo")).toHaveLength(3)
  })
  test("bulk move moves every selected card", () => {
    const { board, ids, env } = seeded()
    const next = B.bulkMove(board, ids, "done", env)
    expect(order(next, "done")).toEqual(["Alpha", "Beta", "Gamma"])
  })
  test("bulk set changes priority and assignee", () => {
    const { board, ids, env } = seeded()
    const next = B.bulkSet(board, [ids[0]!, ids[1]!], { priority: "low", assignee: "sam" }, env)
    expect(next.cards.filter((c) => c.priority === "low" && c.assignee === "sam")).toHaveLength(2)
  })
})

describe("search, filters and swimlanes", () => {
  test("search matches title and description case-insensitively", () => {
    const { board, ids, env } = seeded()
    const next = B.updateCard(board, ids[1]!, { description: "Fix the LOGIN form" }, env)
    expect(B.filterCards(next.cards, { query: "login" }).map((c) => c.title)).toEqual(["Beta"])
    expect(B.filterCards(next.cards, { query: "gam" }).map((c) => c.title)).toEqual(["Gamma"])
  })
  test("filters by priority, type and assignee combine", () => {
    const { board, ids, env } = seeded()
    let next = B.updateCard(board, ids[0]!, { priority: "high", assignee: "ana" }, env)
    next = B.updateCard(next, ids[1]!, { priority: "high", issueType: "story" }, env)
    expect(B.filterCards(next.cards, { priorities: ["high"] })).toHaveLength(2)
    expect(B.filterCards(next.cards, { priorities: ["high"], types: ["story"] }).map((c) => c.title)).toEqual(["Beta"])
    expect(B.filterCards(next.cards, { assignees: ["ana"] }).map((c) => c.title)).toEqual(["Alpha"])
  })
  test("assignee swimlanes put Unassigned last", () => {
    const { board, ids, env } = seeded()
    const next = B.updateCard(board, ids[1]!, { assignee: "zoe" }, env)
    expect(B.groupCards(next, next.cards, "assignee").map((l) => l.label)).toEqual(["zoe", "Unassigned"])
  })
  test("priority swimlanes run critical → low then No priority", () => {
    const { board, ids, env } = seeded()
    let next = B.updateCard(board, ids[0]!, { priority: "low" }, env)
    next = B.updateCard(next, ids[1]!, { priority: "critical" }, env)
    expect(B.groupCards(next, next.cards, "priority").map((l) => l.label)).toEqual(["Critical", "Low", "No priority"])
  })
  test("type swimlanes follow epic, story, task, subtask", () => {
    const { board, ids, env } = seeded()
    const next = B.updateCard(board, ids[2]!, { issueType: "epic" }, env)
    expect(B.groupCards(next, next.cards, "type").map((l) => l.label)).toEqual(["Epic", "Task"])
  })
  test("the board draws one card per ticket; filters find it through its subtasks", () => {
    const { board, ids, env } = seeded()
    let next = B.updateCard(board, ids[1]!, { parentId: ids[0]! }, env)
    next = B.updateCard(next, ids[2]!, { parentId: ids[1]!, columnId: "done", priority: "high" }, env)
    const titles = (filters: B.Filters, mode: B.Swimlane = "none") => B.boardCards(next, filters, mode).map((c) => c.title)
    expect(titles({})).toEqual(["Alpha"])
    expect(titles({ query: "gamma" })).toEqual(["Alpha"])
    expect(titles({ priorities: ["high"] }, "assignee")).toEqual(["Alpha"])
    expect(titles({ query: "nothing" })).toEqual([])
    expect(titles({}, "epic")).toEqual(["Alpha", "Beta", "Gamma"])
    expect(B.wipState(next, "done", B.boardCards(next, {}, "none")).count).toBe(0)
    expect(B.counts(next, ids[1]!)).toMatchObject({ children: 1, childrenDone: 1 })
    expect(B.counts(next, ids[0]!)).toMatchObject({ children: 1, childrenDone: 0 })
    const orphan = { ...next, cards: next.cards.filter((c) => c.id !== ids[0]) }
    expect(B.boardCards(orphan, {}, "none").map((c) => c.title)).toEqual(["Beta"])
  })
  test("descendants lists nested subtasks under their parent, unfinished columns first", () => {
    const { board, ids, env } = seeded()
    let next = B.updateCard(board, ids[1]!, { parentId: ids[0]! }, env)
    next = B.updateCard(next, ids[2]!, { parentId: ids[0]! }, env)
    next = B.createCard(next, { title: "Nested", parentId: ids[1]! }, env).board
    const nested = B.moveCard(next, ids[1]!, "done", undefined, env)
    const rows = (b: Board, id: string) => B.descendants(b, id).map((row) => [row.card.title, row.depth])
    expect(rows(nested, ids[0]!)).toEqual([["Gamma", 0], ["Beta", 0], ["Nested", 1]])
    expect(rows(nested, ids[2]!)).toEqual([])
    const loop = { ...nested, cards: nested.cards.map((c) => c.id === ids[0] ? { ...c, parentId: ids[1]! } : c) }
    expect(rows(loop, ids[0]!)).toEqual([["Gamma", 0], ["Beta", 0], ["Nested", 1]])
  })
  test("a subtask's short title drops its parent's topic", () => {
    const parent = "Agent Office — all work"
    expect(B.shortTitle("Agent Office T7 — live panel", parent)).toBe("T7 — live panel")
    expect(B.shortTitle("Agent Office — finish T2", parent)).toBe("Finish T2")
    expect(B.shortTitle("Agent Officer", parent)).toBe("Agent Officer")
    expect(B.shortTitle("T4 room floor", parent)).toBe("T4 room floor")
    expect(B.shortTitle("Agent Office", parent)).toBe("Agent Office")
    expect(B.shortTitle("Ticket part", "Ticket")).toBe("Ticket part")
    expect(B.shortTitle("Fix the login", "Fix — auth")).toBe("Fix the login")
    expect(B.shortTitle("Fix: login", "Fix: auth")).toBe("Login")
  })
  test("a row whose parent is in the other part is not indented under a neighbour", () => {
    const { board, ids, env } = seeded()
    let next = B.updateCard(board, ids[1]!, { parentId: ids[0]! }, env)
    next = B.updateCard(next, ids[2]!, { parentId: ids[0]! }, env)
    next = B.createCard(next, { title: "X", parentId: ids[2]! }, env).board
    next = B.moveCard(next, ids[2]!, "done", undefined, env)
    const rows = B.descendants(next, ids[0]!).map((row) => row.card)
    const part = (done: boolean) => B.nestRows(next, ids[0]!, rows.filter((c) => (c.columnId === "done") === done)).map((r) => [r.card.title, r.depth, r.under])
    expect(part(false)).toEqual([["Beta", 0, undefined], ["X", 0, "Gamma"]])
    expect(part(true)).toEqual([["Gamma", 0, undefined]])
    expect(B.nestRows(next, ids[0]!, rows).map((r) => [r.card.title, r.depth])).toEqual([["Beta", 0], ["Gamma", 0], ["X", 1]])
    // P done, Q under P unfinished, R under Q done, S under P done: S must not look like R's child.
    const t = testEnv()
    let tree = B.createCard(emptyBoard(), { title: "Top" }, t).board
    const id = (title: string) => tree.cards.find((c) => c.title === title)!.id
    for (const [title, parent, columnId] of [["P", "Top", "todo"], ["Q", "P", "todo"], ["R", "Q", "done"], ["S", "P", "done"]] as const) {
      tree = B.createCard(tree, { title, parentId: id(parent), columnId }, t).board
    }
    tree = B.moveCard(tree, id("P"), "done", undefined, t)
    const all = B.descendants(tree, id("Top")).map((row) => row.card)
    const list = (done: boolean) => B.nestRows(tree, id("Top"), all.filter((c) => (c.columnId === "done") === done)).map((r) => [r.card.title, r.depth, r.under])
    expect(list(true)).toEqual([["P", 0, undefined], ["R", 1, "Q"], ["S", 1, undefined]])
    expect(list(false)).toEqual([["Q", 0, "P"]])
  })
  test("no swimlanes is one lane with every card", () => {
    const { board } = seeded()
    expect(B.groupCards(board, board.cards, "none")).toHaveLength(1)
  })
})

describe("WIP", () => {
  test("count, limit and breach flag", () => {
    const { board, ids, env } = seeded()
    let next = B.updateColumn(board, "review", { wipLimit: 2 })
    next = B.bulkMove(next, ids, "review", env)
    expect(B.wipState(next, "review")).toEqual({ count: 3, limit: 2, over: true })
    expect(B.wipState(next, "todo")).toEqual({ count: 0, limit: null, over: false })
  })
  test("WIP limits never block a move", () => {
    const { board, ids, env } = seeded()
    const next = B.bulkMove(B.updateColumn(board, "review", { wipLimit: 1 }), ids, "review", env)
    expect(B.columnCards(next, "review")).toHaveLength(3)
  })
  test("WIP limit must be a whole number of at least 1", () => {
    expect(() => B.updateColumn(emptyBoard(), "todo", { wipLimit: 0 })).toThrow()
  })
})

describe("columns", () => {
  test("add inserts at an index with a unique id", () => {
    let board = B.addColumn(emptyBoard(), "Blocked", 3)
    board = B.addColumn(board, "Blocked")
    expect(board.columns.map((c) => c.id)).toEqual(["todo", "in_progress", "review", "blocked", "done", "blocked_2"])
  })
  test("rename and reorder", () => {
    let board = B.updateColumn(emptyBoard(), "todo", { name: "Backlog" })
    board = B.moveColumn(board, "done", 0)
    expect(board.columns.map((c) => c.name)).toEqual(["Done", "Backlog", "In Progress", "Review"])
  })
  test("delete moves its cards to the chosen column", () => {
    const { board, ids, env } = seeded()
    const next = B.deleteColumn(B.bulkMove(board, ids, "review", env), "review", "done", env)
    expect(next.columns.some((c) => c.id === "review")).toBe(false)
    expect(order(next, "done")).toEqual(["Alpha", "Beta", "Gamma"])
  })
  test("delete requires another existing target", () => {
    const env = testEnv()
    expect(() => B.deleteColumn(emptyBoard(), "todo", "todo", env)).toThrow()
    expect(() => B.deleteColumn(emptyBoard(), "todo", "missing", env)).toThrow()
  })
  test("the last column cannot be deleted", () => {
    const board = { ...emptyBoard(), columns: [emptyBoard().columns[0]!] }
    expect(() => B.deleteColumn(board, "todo", "x", testEnv())).toThrow("A board needs at least one column.")
  })
})

describe("custom fields", () => {
  test("every field type validates its values", () => {
    const def = (type: any, options?: string[]) => ({ id: "f", name: "F", type, options })
    expect(B.validateField(def("text"), "x")).toBeUndefined()
    expect(B.validateField(def("paragraph"), "x\ny")).toBeUndefined()
    expect(B.validateField(def("number"), 3)).toBeUndefined()
    expect(B.validateField(def("number"), "3")).toBe("Enter a number.")
    expect(B.validateField(def("date"), "2026-11-22")).toBeUndefined()
    expect(B.validateField(def("date"), "22/11/2026")).toBeDefined()
    expect(B.validateField(def("datetime"), "2026-11-22T10:00")).toBeUndefined()
    expect(B.validateField(def("url"), "https://example.com")).toBeUndefined()
    expect(B.validateField(def("url"), "javascript:alert(1)")).toBeDefined()
    expect(B.validateField(def("single_select", ["a", "b"]), "a")).toBeUndefined()
    expect(B.validateField(def("radio", ["a"]), "z")).toBeDefined()
    expect(B.validateField(def("multi_select", ["a", "b"]), ["a", "b"])).toBeUndefined()
    expect(B.validateField(def("checkboxes", ["a"]), ["c"])).toBeDefined()
    expect(B.validateField(def("number"), "")).toBeUndefined()
  })
  test("add, edit and remove definitions; removal clears card values", () => {
    const env = testEnv()
    let { board, card } = B.createCard(emptyBoard(), { title: "x" }, env)
    board = B.addFieldDef(board, { name: "Team", type: "single_select", options: ["A", "B"] }, env)
    const id = board.customFieldDefs[0]!.id
    board = B.updateCard(board, card.id, { customFields: { [id]: "A" } }, env)
    board = B.updateFieldDef(board, id, { name: "Squad" })
    expect(board.customFieldDefs[0]!.name).toBe("Squad")
    board = B.removeFieldDef(board, id)
    expect(board.customFieldDefs).toHaveLength(0)
    expect(B.getCard(board, card.id)!.customFields).toEqual({})
  })
  test("choice fields need options and names are unique", () => {
    const env = testEnv()
    expect(() => B.addFieldDef(emptyBoard(), { name: "T", type: "radio", options: [] }, env)).toThrow()
    const board = B.addFieldDef(emptyBoard(), { name: "T", type: "text" }, env)
    expect(() => B.addFieldDef(board, { name: "t", type: "text" }, env)).toThrow()
  })
  test('formula "<field> + N days" evaluates to an ISO date', () => {
    expect(B.evaluateFormula("Start + 3 days", { Start: "2026-11-28" })).toBe("2026-12-01")
    expect(B.evaluateFormula("release_date + 1 day", { release_date: "2026-01-31" })).toBe("2026-02-01")
  })
  test("formula with a missing input or unknown shape is a dash", () => {
    expect(B.evaluateFormula("Start + 3 days", {})).toBe("")
    expect(B.evaluateFormula("Start * 2", { Start: "2026-01-01" })).toBe("")
  })
  test("formula fields read the card's dates and other fields by name", () => {
    const env = testEnv()
    let { board, card } = B.createCard(emptyBoard(), { title: "x", dueDate: "2026-05-01" }, env)
    board = B.addFieldDef(board, { name: "Review by", type: "date", formula: "due + 2 days" }, env)
    expect(B.fieldValuesByName(board, B.getCard(board, card.id)!)["Review by"]).toBe("2026-05-03")
  })
  test("a malformed formula is rejected", () => {
    expect(() => B.addFieldDef(emptyBoard(), { name: "X", type: "date", formula: "soon" }, testEnv())).toThrow()
  })
})

describe("comments", () => {
  test("threaded comments group replies under their parent", () => {
    const { board, ids, env } = seeded()
    const first = B.addComment(board, ids[0]!, "Top", env)
    env.tick()
    const reply = B.addComment(first.board, ids[0]!, "Reply", env, first.comment.id)
    const t = B.threads(reply.board, ids[0]!)
    expect(t).toHaveLength(1)
    expect(t[0]!.replies.map((r) => r.body)).toEqual(["Reply"])
  })
  test("a reply to a reply attaches to the top comment", () => {
    const { board, ids, env } = seeded()
    const a = B.addComment(board, ids[0]!, "a", env)
    const b = B.addComment(a.board, ids[0]!, "b", env, a.comment.id)
    const c = B.addComment(b.board, ids[0]!, "c", env, b.comment.id)
    expect(c.comment.parentId).toBe(a.comment.id)
  })
  test("edit marks the comment edited", () => {
    const { board, ids, env } = seeded()
    const a = B.addComment(board, ids[0]!, "a", env)
    env.tick()
    const next = B.editComment(a.board, a.comment.id, "b", env)
    expect(next.comments[0]!.body).toBe("b")
    expect(next.comments[0]!.editedAt).not.toBeNull()
  })
  test("an empty comment is refused", () => {
    const { board, ids, env } = seeded()
    expect(() => B.addComment(board, ids[0]!, " ", env)).toThrow()
  })
  test("commenting logs a commented activity", () => {
    const { board, ids, env } = seeded()
    const a = B.addComment(board, ids[0]!, "a", env)
    expect(B.activityFor(a.board, ids[0]!).some((x) => x.type === "commented")).toBe(true)
  })
})

describe("links", () => {
  test("blocks is stored with its blocked_by inverse", () => {
    const { board, ids, env } = seeded()
    const next = B.addLink(board, ids[0]!, ids[1]!, "blocks", env)
    expect(B.linksFor(next, ids[0]!)[0]!.type).toBe("blocks")
    expect(B.linksFor(next, ids[1]!)[0]!.type).toBe("blocked_by")
  })
  test("relates_to is symmetric", () => {
    const { board, ids, env } = seeded()
    const next = B.addLink(board, ids[0]!, ids[1]!, "relates_to", env)
    expect(B.linksFor(next, ids[1]!)[0]!.type).toBe("relates_to")
  })
  test("duplicates and self links are rejected", () => {
    const { board, ids, env } = seeded()
    const next = B.addLink(board, ids[0]!, ids[1]!, "blocks", env)
    expect(() => B.addLink(next, ids[0]!, ids[1]!, "blocks", env)).toThrow("That link exists.")
    expect(() => B.addLink(board, ids[0]!, ids[0]!, "blocks", env)).toThrow()
  })
  test("removing one side removes both", () => {
    const { board, ids, env } = seeded()
    const next = B.addLink(board, ids[0]!, ids[1]!, "blocks", env)
    const removed = B.removeLink(next, B.linksFor(next, ids[1]!)[0]!.id, env)
    expect(removed.links).toHaveLength(0)
  })
  test("linking and unlinking log activity on both cards", () => {
    const { board, ids, env } = seeded()
    const linked = B.addLink(board, ids[0]!, ids[1]!, "blocks", env)
    const next = B.removeLink(linked, B.linksFor(linked, ids[0]!)[0]!.id, env)
    for (const id of [ids[0]!, ids[1]!]) {
      const types = B.activityFor(next, id).map((a) => a.type)
      expect(types).toContain("linked")
      expect(types).toContain("unlinked")
    }
  })
})

describe("activity and sessions", () => {
  test("session_started is logged and the link is stored", () => {
    const { board, ids, env } = seeded()
    const next = B.linkSession(board, ids[0]!, { sessionID: "ses_1", server: "sidecar", title: "Alpha", createdAt: env.now() }, env)
    expect(B.getCard(next, ids[0]!)!.sessions).toHaveLength(1)
    expect(B.activityFor(next, ids[0]!)[0]!.type).toBe("session_started")
  })
  test("activity is newest first and described in words", () => {
    const { board, ids, env } = seeded()
    env.tick()
    const next = B.moveCard(board, ids[0]!, "review", undefined, env)
    const list = B.activityFor(next, ids[0]!)
    expect(list.map((a) => a.type)).toEqual(["moved", "created"])
    expect(B.describeActivity(next, list[0]!)).toBe("me moved it from Todo (todo) to Review (review)")
    const edited = B.updateCard(next, ids[0]!, { issueType: "story", dueDate: "2026-12-01" }, env)
    expect(B.describeActivity(edited, B.activityFor(edited, ids[0]!).find((a) => a.type === "edited")!)).toBe(
      "me edited type, due date",
    )
  })
  test("move history keeps the names from the move and resolves legacy entries without name snapshots", () => {
    const { board, ids, env } = seeded()
    const moved = B.moveCard(board, ids[0]!, "review", undefined, env)
    const entry = B.activityFor(moved, ids[0]!).find((a) => a.type === "moved")!
    expect(B.describeActivity(B.updateColumn(moved, "review", { name: "Peer review" }), entry))
      .toBe("me moved it from Todo (todo) to Review (review)")

    const legacy: Activity = { ...entry, payload: { from: "todo", to: "review" } }
    expect(B.describeActivity(moved, legacy)).toBe("me moved it from Todo (todo) to Review (review)")
    expect(B.describeActivity(moved, { ...legacy, payload: {} })).toBe(
      "me moved it from unknown column to unknown column",
    )
  })
  test("the session prompt is title then description", () => {
    const { board, ids, env } = seeded()
    const card = B.getCard(B.updateCard(board, ids[0]!, { description: "Do it" }, env), ids[0]!)!
    expect(B.sessionPrompt(card)).toBe("Alpha\n\nDo it")
  })
})

describe("time pie geometry (Ingenium tasks-visual expectations)", () => {
  test("card pie: r 18, offset by spent / estimate, tones by threshold", () => {
    const half = B.timePie(60, 30)
    expect(half.r).toBe(18)
    expect(half.circumference).toBeCloseTo(2 * Math.PI * 18)
    expect(half.offset).toBeCloseTo(half.circumference * 0.5)
    expect(half.tone).toBe("success")
    expect(B.timePie(100, 80).tone).toBe("warning")
    expect(B.timePie(60, 90).tone).toBe("danger")
    expect(B.timePie(60, 90).label).toBe("100")
    expect(B.timePie(0, 10).pct).toBe(0)
  })
  test("detail donut: r 36, -- when empty, over estimate is danger", () => {
    const empty = B.timeDonut(0, 0, 0)
    expect(empty.r).toBe(36)
    expect(empty.label).toBe("--")
    expect(empty.offset).toBeCloseTo(empty.circumference)
    const over = B.timeDonut(90, 0, 60)
    expect(over.over).toBe(true)
    expect(over.tone).toBe("danger")
    expect(B.timeDonut(30, 30, 60).label).toBe("50")
    expect(B.timeDonut(30, 0, 0).tone).toBe("warning")
  })
})

describe("list sort", () => {
  test("every sort key orders cards and empties go last", () => {
    const { board, ids, env } = seeded()
    let next = B.updateCard(board, ids[0]!, { priority: "low", assignee: "zed", dueDate: "2026-12-01", issueType: "story" }, env)
    env.tick()
    next = B.updateCard(next, ids[1]!, { priority: "critical", assignee: "amy", dueDate: "2026-11-30", issueType: "epic" }, env)
    env.tick()
    next = B.moveCard(next, ids[2]!, "done", undefined, env)
    const titles = (key: B.SortKey, dir: "asc" | "desc" = "asc") => B.sortCards(next, next.cards, key, dir).map((c) => c.title)
    expect(titles("title")).toEqual(["Alpha", "Beta", "Gamma"])
    expect(titles("title", "desc")).toEqual(["Gamma", "Beta", "Alpha"])
    expect(titles("priority", "desc")).toEqual(["Beta", "Alpha", "Gamma"])
    expect(titles("assignee")).toEqual(["Beta", "Alpha", "Gamma"])
    expect(titles("due")).toEqual(["Beta", "Alpha", "Gamma"])
    expect(titles("type")).toEqual(["Beta", "Alpha", "Gamma"])
    expect(titles("column", "desc")[0]).toBe("Gamma")
    expect(titles("updated", "desc")[0]).toBe("Gamma")
  })
})

describe("presentation helpers", () => {
  test("initials, avatar hue and overdue", () => {
    expect(B.initials("Ada Lovelace King")).toBe("AL")
    expect(B.initials("")).toBe("?")
    expect(B.avatarHue("sam")).toBe(B.avatarHue("sam"))
    expect(B.isOverdue("2026-11-20", new Date(2026, 10, 22))).toBe(true)
    expect(B.isOverdue("2026-11-22", new Date(2026, 10, 22))).toBe(false)
    expect(B.isOverdue(null)).toBe(false)
  })
  test("findCard resolves id, prefix, exact title and unique substring", () => {
    const { board, ids } = seeded()
    expect(B.findCard(board, ids[1]!)!.title).toBe("Beta")
    expect(B.findCard(board, "gamma")!.title).toBe("Gamma")
    expect(B.findCard(board, "lph")!.title).toBe("Alpha")
    expect(B.findCard(board, "a")).toBeUndefined()
    expect(B.findCard(board, "nothing")).toBeUndefined()
  })
})

describe("a Done card never gains open work", () => {
  // Epic > Story, both Done.
  function closed() {
    const { board, ids, env } = seeded()
    let next = B.updateCard(board, ids[1]!, { parentId: ids[0]! }, env)
    next = B.bulkMove(next, [ids[1]!, ids[0]!], "done", env)
    env.tick()
    return { board: next, epic: ids[0]!, story: ids[1]!, loose: ids[2]!, env }
  }
  const columns = (board: Board, ...ids: string[]) => ids.map((id) => B.getCard(board, id)!.columnId)

  test("creating an open subtask reopens every Done card above it, with activity and no completion date", () => {
    const { board, epic, story, env } = closed()
    const { board: next, card } = B.createCard(board, { title: "New", parentId: story }, env)
    expect(columns(next, epic, story, card.id)).toEqual(["in_progress", "in_progress", "todo"])
    expect(B.getCard(next, epic)!.completedAt).toBeNull()
    expect(B.activityFor(next, epic)[0]).toMatchObject({ type: "moved", payload: { from: "done", to: "in_progress" } })
    expect(B.reopenedCards(board, next, card.id).sort()).toEqual([epic, story].sort())
    expect(columns(board, epic, story)).toEqual(["done", "done"])
  })
  test("putting an open card under a Done card, and taking a subtask out of Done, reopen it", () => {
    const { board, epic, story, loose, env } = closed()
    expect(columns(B.updateCard(board, loose, { parentId: epic }, env), epic, story)).toEqual(["in_progress", "done"])
    expect(columns(B.moveCard(board, story, "review", undefined, env), epic, story)).toEqual(["in_progress", "review"])
    expect(columns(B.updateCard(board, story, { columnId: "todo" }, env), epic)).toEqual(["in_progress"])
  })
  test("finished subtasks, plain edits and closing the parent leave Done alone", () => {
    const { board, epic, story, loose, env } = closed()
    expect(columns(B.createCard(board, { title: "Old", parentId: epic, columnId: "done" }, env).board, epic)).toEqual(["done"])
    expect(columns(B.updateCard(board, loose, { parentId: epic, columnId: "done" }, env), epic)).toEqual(["done"])
    expect(columns(B.updateCard(board, story, { title: "Renamed" }, env), epic, story)).toEqual(["done", "done"])
    const open = B.createCard(board, { title: "New", parentId: epic }, env)
    expect(columns(B.bulkMove(open.board, [open.card.id, epic], "done", env), epic, open.card.id)).toEqual(["done", "done"])
  })
  test("a board without an In Progress column reopens into the subtask's own column", () => {
    const { board, epic, story, env } = closed()
    const small = { ...board, columns: board.columns.filter((column) => column.id === "todo" || column.done) }
    expect(columns(B.createCard(small, { title: "New", parentId: story }, env).board, epic, story)).toEqual(["todo", "todo"])
  })
  test("an In Progress column that itself counts as done is not used to reopen a card", () => {
    const { board, epic, story, env } = closed()
    const odd = { ...board, columns: board.columns.map((column) => column.id === "in_progress" ? { ...column, done: true } : column) }
    expect(columns(B.createCard(odd, { title: "New", parentId: story }, env).board, epic, story)).toEqual(["todo", "todo"])
  })
})

// Card my3vhgfz-d-ger1hn: switching a column's Done role off reclassifies the cards in it without moving them.
describe("reclassifying a column's Done role", () => {
  const columns = (board: Board, ...ids: string[]) => ids.map((id) => B.getCard(board, id)!.columnId)
  // Review counts as done. Epic > Story > Task, with a second branch (Other) making the Epic a shared ancestor.
  function hierarchy() {
    const env = testEnv()
    let board = B.updateColumn(emptyBoard(), "review", { done: true }, env)
    const epic = B.createCard(board, { title: "Epic", issueType: "epic" }, env); board = epic.board
    const story = B.createCard(board, { title: "Story", parentId: epic.card.id }, env); board = story.board
    const task = B.createCard(board, { title: "Task", parentId: story.card.id }, env); board = task.board
    const other = B.createCard(board, { title: "Other", parentId: epic.card.id }, env); board = other.board
    const piece = B.createCard(board, { title: "Piece", parentId: other.card.id }, env); board = piece.board
    board = B.bulkMove(board, [piece.card.id, other.card.id, task.card.id, story.card.id, epic.card.id], "done", env)
    env.tick()
    board = B.moveCard(board, task.card.id, "review", undefined, env)
    env.tick()
    return { board, ids: { epic: epic.card.id, story: story.card.id, task: task.card.id, other: other.card.id, piece: piece.card.id }, env }
  }
  test("turning Done off clears completion and reopens every finished ancestor, sharing one, and leaves other columns alone", () => {
    const { board, ids, env } = hierarchy()
    for (const id of [ids.epic, ids.story, ids.task, ids.other, ids.piece]) expect(B.getCard(board, id)!.completedAt).not.toBeNull()
    env.tick()
    const next = applyPanelOp(board, { kind: "updateColumn", id: "review", patch: { done: false } }, env)
    expect(columns(next, ids.task, ids.story, ids.epic, ids.other, ids.piece)).toEqual(["review", "in_progress", "in_progress", "done", "done"])
    for (const id of [ids.task, ids.story, ids.epic]) expect(B.getCard(next, id)!.completedAt).toBeNull()
    // Cards in the other Done column are untouched, completion dates included.
    for (const id of [ids.other, ids.piece]) {
      expect(B.getCard(next, id)!.completedAt).toBe(B.getCard(board, id)!.completedAt)
      expect(B.getCard(next, id)!.updatedAt).toBe(B.getCard(board, id)!.updatedAt)
    }
    // Activity: the task's completion was cleared; each reopened ancestor moved out of Done.
    expect(B.activityFor(next, ids.task)[0]).toMatchObject({ type: "edited", payload: { fields: ["completedAt"] }, at: env.now() })
    expect(B.activityFor(next, ids.story)[0]).toMatchObject({ type: "moved", payload: { from: "done", to: "in_progress" } })
    expect(B.activityFor(next, ids.epic)[0]).toMatchObject({ type: "moved", payload: { from: "done", to: "in_progress" } })
    expect(B.reopenedCards(board, next, ids.task).sort()).toEqual([ids.epic, ids.story].sort())
    // The change survives saving and reloading.
    const reloaded = decodeBoard(encodeBoard(next)).board
    expect(reloaded.cards).toEqual(next.cards)
    expect(reloaded.activity).toEqual(next.activity)
    // Nothing changed on the original board.
    expect(B.getCard(board, ids.task)!.completedAt).not.toBeNull()
    expect(columns(board, ids.story, ids.epic)).toEqual(["done", "done"])
  })
  test("turning Done on completes the cards already in the column once; an unchanged role changes nothing", () => {
    const env = testEnv()
    let board = B.createCard(emptyBoard(), { title: "In review", columnId: "review" }, env).board
    board = B.createCard(board, { title: "Done", columnId: "done" }, env).board
    const doneCard = board.cards[1]!.id
    const same = applyPanelOp(board, { kind: "updateColumn", id: "review", patch: { done: false } }, env)
    expect(same).toEqual(board)
    env.tick()
    const next = applyPanelOp(board, { kind: "updateColumn", id: "review", patch: { done: true } }, env)
    expect(next).not.toEqual(board)
    expect(B.getCard(next, board.cards[0]!.id)!.completedAt).toBe(env.now())
    expect(B.getCard(next, doneCard)!.completedAt).toBe(B.getCard(board, doneCard)!.completedAt)
    expect(B.activityFor(next, board.cards[0]!.id)[0]).toMatchObject({ type: "edited", payload: { fields: ["completedAt"] } })
    // An explicit close of a parent stays allowed: a Done parent with only finished subtasks is not reopened.
    env.tick()
    const again = applyPanelOp(next, { kind: "updateColumn", id: "review", patch: { done: true } }, env)
    expect(again).toEqual(next)
  })
})
