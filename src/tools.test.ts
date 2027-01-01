import { Buffer } from "node:buffer"
import { expect, test } from "bun:test"
import { Tool } from "@opencode/plugin/effect"
import { Effect, Schema as S } from "effect"
import { addComment, createCard, defaultEnv, editComment } from "./board"
import { defineServerPlugin } from "./index"
import type { PanelOp } from "./board-ops"
import { emptyBoard, encodeBoard } from "./model"
import { exportBoard } from "./board-transfer"
import { boardIdentity, authorSlug, serverBoard, type BoardChanged } from "./server-board"
import { KanbanRpc } from "./rpc"
import { launchDecision } from "./launch-policy"
import { applyRemote, read, setConfig, type ServerStore, type StoredBoard } from "./server-store"
import { bindingKey, type SyncConfig } from "./sync/config"
import { projectBoard } from "./sync/projection"
import { OFF_STATUS } from "./sync/status"
import { join, resolve } from "node:path"
import type { DeliveryGate } from "./delivery-pass"
import { boardTools, gitRoot, hasDeliveryReference, type SessionID } from "./tools"

// These fixtures test the board RPC and tools, not sync. Boot with an inert activator so a default-location
// setup (the global sentinel) can never start a real sync worker against the fixture store: a live worker
// would read this machine's OPENCODE_KANBAN_HOME and touch the board of an actually configured project.
const inert = (() => ({
  status: () => OFF_STATUS, now() {}, reload() {}, release() {},
  info: async () => ({}), preview: async () => ({ config: null, connected: false }),
  bind: async () => {}, disconnect: async () => {},
})) as unknown as Parameters<typeof defineServerPlugin>[0]
const plugin = defineServerPlugin(inert, { siblingWait: 0 })

const worker = { sessionID: "ses_worker" as SessionID }
const other = { sessionID: "ses_other" as SessionID }
const sameSlug = { sessionID: "ses_same_slug" as SessionID }
const secondProject = { sessionID: "ses_second" as SessionID }
const denied = { sessionID: "ses_denied" as SessionID }

function fixture(findRepository?: (directory: string | undefined) => string | null, delivery?: Parameters<typeof boardTools>[0]["delivery"]) {
  const entries = new Map<string, StoredBoard>()
  const events: BoardChanged[] = []
  const calls: unknown[] = []
  const store: ServerStore = {
    get: async (key) => { calls.push(["get", key]); return entries.get(key) },
    set: async (key, value) => { entries.set(key, value) },
  }
  const board = serverBoard(store, async (event) => { events.push(event) })
  type Host = Parameters<typeof boardTools>[0]
  type Info = Effect.Success<ReturnType<Host["session"]["get"]>>
  const host: Host = {
    session: { get: ({ sessionID }) => {
      calls.push(["session", sessionID])
      const projectID = sessionID === secondProject.sessionID ? "second" : "first"
      const title = sessionID === other.sessionID ? "other-plugin | Test" : sessionID === sameSlug.sessionID ? "kanban | Parallel" : "kanban | B1"
      return Effect.succeed({ projectID, title, location: { directory: `/repos/${projectID}` } } as Info)
    } },
    permission: { assert: (input) => {
      calls.push(["assert", input])
      return input.sessionID === denied.sessionID ? Effect.fail(new Tool.Error({ message: "denied by host" })) : Effect.void
    } },
    ...(delivery && { delivery }),
  }
  const [list, get, create, update, comment, move] = boardTools(host, board, findRepository)
  return { store, board, events, calls, list, get, create, update, comment, move }
}

// Card 36 (owner 2026-12-17): in a Git repository, moving a card or subtask to Done tells the agent to commit.
test("in a Git repository a move to Done returns a commit reminder; Review, other columns and non-repositories do not", async () => {
  const asked: (string | undefined)[] = []
  const repo = fixture((directory) => { asked.push(directory); return directory === "/repos/first" ? "/repos/first" : null })
  const { cardID } = await run<{ cardID: string }>(repo.create.execute({ title: "Ship it" }, worker))
  const { cardID: childID } = await run<{ cardID: string }>(repo.create.execute({ title: "Part", parentID: cardID, type: "subtask" }, worker))
  for (const id of [cardID, childID]) await run(repo.comment.execute({ cardID: id, kind: "delivery", body: "See src/tools.ts" }, worker))
  expect(await run(repo.move.execute({ cardID, column: "In Progress" }, worker))).toEqual({ cardID, change: "moved", columnId: "in_progress" })
  expect(await run(repo.move.execute({ cardID, column: "Review" }, worker))).toEqual({ cardID, change: "moved", columnId: "review" })
  const done = await run<{ commit?: string }>(repo.move.execute({ cardID, column: "Done" }, worker))
  expect(done.commit).toContain("This project is a Git repository: commit this card's finished work now")
  expect(done.commit).toContain(`card ID ${cardID}`)
  expect(done.commit).toContain("never git add -A")
  const sub = await run<{ commit?: string }>(repo.move.execute({ cardID: childID, column: "done" }, worker))
  expect(sub.commit).toContain(`card ID ${childID}`)
  expect(asked).toContain("/repos/first")
  // Outside a repository the result is unchanged.
  const plain = fixture(() => null)
  const { cardID: other } = await run<{ cardID: string }>(plain.create.execute({ title: "No repo" }, worker))
  await run(plain.comment.execute({ cardID: other, kind: "delivery", body: "See README.md" }, worker))
  expect(await run(plain.move.execute({ cardID: other, column: "Done" }, worker))).toEqual({ cardID: other, change: "moved", columnId: "done" })
  expect(boardTools(repo as never, repo.board).at(-1)!.description).toMatch(/Git repository, moving a card or subtask to Done returns `commit`/)
})

test("gitRoot finds .git in the directory or a parent (folder or worktree file), portably, and nothing outside one", () => {
  const tree = new Set([join(resolve("/w/app"), ".git"), join(resolve("/w/wt"), ".git")])
  const exists = (path: string) => tree.has(path)
  expect(gitRoot(resolve("/w/app/src/ui"), exists)).toBe(resolve("/w/app"))
  expect(gitRoot(resolve("/w/app"), exists)).toBe(resolve("/w/app"))
  expect(gitRoot(resolve("/w/wt/pkg"), exists)).toBe(resolve("/w/wt"))
  expect(gitRoot(resolve("/w/plain/dir"), exists)).toBeNull()
  expect(gitRoot(undefined, exists)).toBeNull()
  expect(gitRoot("relative/dir", exists)).toBeNull()
  // The real file system: this plugin's own checkout is inside a repository.
  expect(gitRoot(import.meta.dir)).not.toBeNull()
})

type Result = { content: string }
const run = async <T>(effect: Effect.Effect<Result, Tool.Error>) => JSON.parse((await Effect.runPromise(effect)).content) as T

test("slug is the title prefix or full title, and untracked directories do not share the global sentinel", () => {
  expect(authorSlug("kanban | B1 | details")).toBe("kanban")
  expect(authorSlug("plain title")).toBe("plain title")
  expect(boardIdentity({ projectID: "global", title: "docs", location: { directory: "D:\\Work\\One\\" } }, "ses_unknown"))
    .toEqual({ projectID: "path:d:/work/one", actor: "docs" })
  expect(boardIdentity({ projectID: "repo", location: { directory: "/repos/worktree" } }, "ses_unknown"))
    .toEqual({ projectID: "repo", actor: "ses_unknown" })
})

test("each effect tool resolves project from the calling session, asserts its action and refuses a denied call before storage", async () => {
  const { calls, list, get, create, update, comment, move, board } = fixture()
  for (const tool of [list, get, create, update, comment, move]) {
    expect(tool.options).toEqual({ namespace: "kanban", codemode: false, permission: `kanban.${tool.name}` })
  }
  await expect(run(list.execute({}, denied))).rejects.toThrow("denied by host")
  expect(calls).toEqual([
    ["session", denied.sessionID],
    ["assert", { sessionID: denied.sessionID, action: "kanban.list", resources: ["project:first"] }],
  ])
  const { cardID } = await run<{ cardID: string }>(create.execute({ title: "Only first", assignee: "lane", type: "story" }, worker))
  expect((await run<{ cards: unknown[] }>(list.execute({ assignee: "lane", column: "Todo" }, worker))).cards).toHaveLength(1)
  expect((await run<{ cards: unknown[] }>(list.execute({}, secondProject))).cards).toEqual([])
  await expect(run(get.execute({ cardID }, secondProject))).rejects.toThrow("not in this project's board")
  await expect(run(update.execute({ cardID, title: "Cross-project edit" }, secondProject))).rejects.toThrow("not in this project's board")
  await expect(run(move.execute({ cardID, column: "In Progress" }, secondProject))).rejects.toThrow("not in this project's board")
  expect((await board.get("first")).cards[0]?.title).toBe("Only first")
  expect(calls).toContainEqual(["assert", { sessionID: secondProject.sessionID, action: "kanban.update", resources: ["project:second"] }])
})

test("Review and Done require a marked delivery comment from the mover with a file path or URL", async () => {
  const { board, create, comment, move, get, events } = fixture()
  const { cardID } = await run<{ cardID: string }>(create.execute({ title: "Deliver B1" }, worker))
  const review = () => run(move.execute({ cardID, column: "Review" }, worker))
  await expect(review()).rejects.toThrow("Add a delivery comment")
  expect(events).toHaveLength(1)
  await run(comment.execute({ cardID, body: "Changed README.md" }, worker))
  await run(comment.execute({ cardID, kind: "delivery", body: "All checks passed." }, worker))
  await run(comment.execute({ cardID, kind: "delivery", body: "See docs/ARCHITECTURE.md" }, other))
  await expect(review()).rejects.toThrow("Add a delivery comment")
  await run(comment.execute({ cardID, kind: "delivery", body: "See `src/server-store.ts`" }, worker))
  expect(await review()).toEqual({ cardID, change: "moved", columnId: "review" })
  await expect(run(move.execute({ cardID, column: "Done" }, { ...denied }))).rejects.toThrow("denied by host")
  const data = await run<{
    comments: { author: string; kind?: string }[]
    activity: { actor: string; type: string; from?: string; to?: string; fromName?: string; toName?: string }[]
  }>(get.execute({ cardID }, worker))
  expect(data.comments[0]).toMatchObject({ author: "kanban", kind: "delivery" })
  expect(data.activity).toContainEqual(expect.objectContaining({
    actor: "kanban", type: "moved", from: "todo", to: "review", fromName: "Todo", toName: "Review",
  }))
  expect((await board.get("first")).cards[0]?.columnId).toBe("review")
  expect(await run(move.execute({ cardID, column: "done" }, worker))).toMatchObject({ columnId: "done" })
})

test("kanban.get returns legacy move activity without requiring name snapshots", async () => {
  const { board, create, get } = fixture()
  const { cardID } = await run<{ cardID: string }>(create.execute({ title: "Legacy activity" }, worker))
  await board.edit({ projectID: "first", actor: "kanban" }, (data) => ({
    board: {
      ...data,
      activity: [...data.activity, {
        id: "legacy-move", cardId: cardID, actor: "old client", type: "moved" as const,
        payload: { from: "todo", to: "review" }, at: "2026-01-01T00:00:00.000Z",
      }],
    },
    result: undefined,
  }))
  const data = await run<{
    activity: { id: string; from?: string; to?: string; fromName?: string; toName?: string }[]
  }>(get.execute({ cardID }, worker))
  expect(data.activity).toContainEqual(expect.objectContaining({ id: "legacy-move", from: "todo", to: "review" }))
  expect(data.activity.find((entry) => entry.id === "legacy-move")).not.toHaveProperty("fromName")
})

test("kanban.get shows bounded comment previews with the ID to fetch the full body", async () => {
  const { board, create, comment, get } = fixture()
  const { cardID } = await run<{ cardID: string }>(create.execute({ title: "Long delivery note" }, worker))
  const body = `${"x".repeat(1000)}\nFull evidence goes here.`
  const commentID = "c".repeat(512)
  await board.edit({ projectID: "first", actor: "kanban" }, (data) => {
    const { board: updated } = addComment(data, cardID, body, { ...defaultEnv("kanban"), id: () => commentID })
    return { board: updated, result: undefined }
  })
  await run(comment.execute({ cardID, body: "Short note." }, worker))
  const listing = await run<{ comments: { id: string; body: string }[] }>(get.execute({ cardID }, worker))
  expect(listing.comments.map((c) => c.body)).toEqual([
    "Short note.",
    `${"x".repeat(1000)}…truncated; call kanban_get with commentID=${commentID} for the full body`,
  ])
  expect(listing.comments[1]?.id).toBe(commentID)

  const decode = S.decodeUnknownSync(get.input)
  expect(decode({ cardID })).toEqual({ cardID })
  expect(() => decode({ cardID, commentID, commentOffset: "0" })).toThrow()
  const detail = await run(get.execute(decode({ cardID, commentID, offset: 99 }), worker))
  expect(detail).toMatchObject({ comment: { id: commentID, body }, nextCommentOffset: null })
  expect(detail).not.toHaveProperty("comments")
})

test("kanban.get rejects unknown comment IDs or IDs from a different card", async () => {
  const { create, comment, get } = fixture()
  const { cardID } = await run<{ cardID: string }>(create.execute({ title: "First card" }, worker))
  const otherCard = await run<{ cardID: string }>(create.execute({ title: "Second card" }, worker))
  const { commentID } = await run<{ commentID: string }>(comment.execute({ cardID: otherCard.cardID, body: "Other note." }, worker))
  for (const id of ["unknown", commentID]) {
    await expect(run(get.execute({ cardID, commentID: id }, worker))).rejects.toThrow("That commentID is not on this card.")
  }
  await expect(run(get.execute({ cardID, commentOffset: 1 }, worker))).rejects.toThrow("Use commentOffset with commentID or commentHandle.")
})

test("kanban.get provides stable bounded handles for legacy comment IDs with identical previews", async () => {
  const { board, create, comment, get } = fixture()
  const { cardID } = await run<{ cardID: string }>(create.execute({ title: "Legacy comment IDs" }, worker))
  const prefix = "c".repeat(512)
  const ids = [`${prefix}a`, `${prefix}${"b".repeat(1488)}`]
  const bodies = [`${"x".repeat(1000)}first`, `${"y".repeat(1000)}second`]
  const append = (id: string, body: string) => board.edit({ projectID: "first", actor: "kanban" }, (data) => ({
    board: addComment(data, cardID, body, { ...defaultEnv("kanban"), id: () => id }).board,
    result: undefined,
  }))
  await append(ids[0]!, bodies[0]!)
  await append(ids[1]!, bodies[1]!)
  for (let i = 0; i < 11; i++) await run(comment.execute({ cardID, body: "Short note." }, worker))

  type Listing = { comments: { id: string; body: string; commentHandle?: string }[]; nextOffset: number | null }
  const list = (offset?: number) => run<Listing>(get.execute({ cardID, ...(offset !== undefined && { offset }) }, worker))
  const page = await list()
  expect(page.comments).toHaveLength(12)
  expect(page.nextOffset).toBe(12)
  const handles: string[] = []
  const decode = S.decodeUnknownSync(get.input)
  expect(() => decode({ cardID, commentHandle: 1 })).toThrow()
  for (const [entry, fullBody] of [[page.comments[11]!, bodies[1]!], [(await list(12)).comments[0]!, bodies[0]!]] as const) {
    expect(entry.id).toBe(`${prefix}…`)
    expect(entry.commentHandle).toMatch(/^[a-f0-9]{64}$/)
    expect(entry.body).toBe(`${fullBody.slice(0, 1000)}…truncated; call kanban_get with commentHandle=${entry.commentHandle} for the full body`)
    expect(await run(get.execute(decode({ cardID, commentHandle: entry.commentHandle }), worker)))
      .toMatchObject({ comment: { body: fullBody }, nextCommentOffset: null })
    handles.push(entry.commentHandle!)
  }
  expect(new Set(handles).size).toBe(2)
  await run(comment.execute({ cardID, body: "A newer note." }, worker))
  expect((await list(12)).comments.map((entry) => entry.commentHandle)).toEqual(handles)
  await expect(run(get.execute({ cardID, commentHandle: "0".repeat(64) }, worker)))
    .rejects.toThrow("That commentHandle is not on this card.")
  await append(ids[0]!, "Duplicate legacy ID.")
  await expect(run(get.execute({ cardID, commentHandle: handles[1]! }, worker)))
    .rejects.toThrow("That commentHandle is ambiguous")
})

test("kanban.get pages oversized comments without losing text or splitting emoji", async () => {
  const { create, comment, get } = fixture()
  const { cardID } = await run<{ cardID: string }>(create.execute({ title: "Paged note" }, worker))
  const body = `${"x".repeat(48 * 1024 - 4)}😀${'"\n😀'.repeat(8000)}end`
  const { commentID } = await run<{ commentID: string }>(comment.execute({ cardID, body }, worker))
  await expect(run(get.execute({ cardID, commentID, commentOffset: 48 * 1024 - 3 }, worker)))
    .rejects.toThrow("Invalid commentOffset")
  type Page = { comment: { body: string }; nextCommentOffset: number | null; notice?: string }
  const pages: string[] = []
  let start = 0
  for (let i = 0; i < 4; i++) {
    const page = await run<Page>(get.execute({ cardID, commentID, commentOffset: start }, worker))
    expect(Buffer.byteLength(JSON.stringify(page.comment.body))).toBeLessThanOrEqual(48 * 1024)
    expect(page.comment.body).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u)
    pages.push(page.comment.body)
    if (page.nextCommentOffset === null) {
      expect(page.notice).toBeUndefined()
      break
    }
    expect(page.nextCommentOffset).toBe(start + page.comment.body.length)
    expect(page.notice).toContain(`commentOffset=${page.nextCommentOffset}`)
    start = page.nextCommentOffset
  }
  expect(pages).toHaveLength(3)
  expect(pages.join("")).toBe(body)
})

test("kanban.get preserves distinct move column IDs longer than the display-name limit", async () => {
  const { board, create, get, move } = fixture()
  const { cardID } = await run<{ cardID: string }>(create.execute({ title: "Long column IDs" }, worker))
  const sharedPrefix = "c".repeat(180)
  const from = `${sharedPrefix}-source`
  const to = `${sharedPrefix}-target`
  expect(from).not.toBe(to)
  expect(from.slice(0, 180)).toBe(to.slice(0, 180))
  await board.edit({ projectID: "first", actor: "kanban" }, (data) => ({
    board: {
      ...data,
      columns: data.columns.map((column) => column.id === "todo"
        ? { ...column, id: from, name: "Long source" }
        : column.id === "review" ? { ...column, id: to, name: "Long target" } : column),
      cards: data.cards.map((card) => card.id === cardID ? { ...card, columnId: from } : card),
    },
    result: undefined,
  }))

  await run(move.execute({ cardID, column: to }, worker))
  const data = await run<{
    activity: { type: string; from?: string; to?: string }[]
  }>(get.execute({ cardID }, worker))
  expect(data.activity.find((entry) => entry.type === "moved")).toMatchObject({ from, to })
})

test("agents can put cards under a parent, list its subtasks and remove the parent", async () => {
  const { create, update, list, get, move } = fixture()
  type Listed = { cards: { cardID: string; parentID: string | null }[] }
  type Detail = { card: { parentId: string | null }; children: { cardID: string; title: string; columnId: string }[]; childCount: number; nextOffset: number | null }
  const add = async (input: Parameters<typeof create.execute>[0]) => (await run<{ cardID: string }>(create.execute(input, worker))).cardID
  const epic = await add({ title: "Epic", type: "epic" })
  const first = await add({ title: "First", type: "subtask", parentID: epic })
  const second = await add({ title: "Second" })
  await run(update.execute({ cardID: second, parentID: epic, type: "subtask" }, worker))
  await run(move.execute({ cardID: second, column: "In Progress" }, worker))
  expect((await run<Listed>(list.execute({ parentID: epic }, worker))).cards.map((c) => [c.cardID, c.parentID])).toEqual([[first, epic], [second, epic]])
  expect((await run<Listed>(list.execute({ parentID: epic, column: "Todo" }, worker))).cards.map((c) => c.cardID)).toEqual([first])
  const detail = await run<Detail>(get.execute({ cardID: epic }, worker))
  expect(detail.childCount).toBe(2)
  expect(detail.children.map((c) => [c.title, c.columnId]).sort()).toEqual([["First", "todo"], ["Second", "in_progress"]])
  // An edit that leaves parentID out keeps the parent.
  await run(update.execute({ cardID: second, title: "Renamed" }, worker))
  expect((await run<Detail>(get.execute({ cardID: second }, worker))).card.parentId).toBe(epic)
  const decode = S.decodeUnknownSync(update.input)
  await run(update.execute(decode({ cardID: second, parentID: null }), worker))
  expect((await run<Detail>(get.execute({ cardID: second }, worker))).card.parentId).toBeNull()
  for (let i = 0; i < 12; i++) await add({ title: `Extra ${i}`, parentID: epic })
  const page = await run<Detail>(get.execute({ cardID: epic }, worker))
  expect([page.children.length, page.childCount, page.nextOffset]).toEqual([12, 13, 12])
  expect((await run<Detail>(get.execute({ cardID: epic, offset: 12 }, worker))).children).toHaveLength(1)
})

test("opening a subtask under a Done card moves that card back to In Progress and tells the agent", async () => {
  const { create, update, move, comment, get } = fixture()
  type Changed = { cardID: string; reopened?: string[] }
  type Detail = { card: { columnId: string } }
  const add = (input: Parameters<typeof create.execute>[0]) => run<Changed>(create.execute(input, worker))
  const column = async (cardID: string) => (await run<Detail>(get.execute({ cardID }, worker))).card.columnId
  const finish = async (cardID: string) => {
    await run(comment.execute({ cardID, body: "See docs/result.md", kind: "delivery" }, worker))
    return run<Changed>(move.execute({ cardID, column: "Done" }, worker))
  }
  const epic = (await add({ title: "Epic", type: "epic" })).cardID
  expect((await finish(epic)).reopened).toBeUndefined()
  const child = await add({ title: "Follow-up", type: "subtask", parentID: epic })
  expect(child.reopened).toEqual([epic])
  expect(await column(epic)).toBe("in_progress")

  await finish(child.cardID)
  await finish(epic)
  expect((await run<Changed>(move.execute({ cardID: child.cardID, column: "In Progress" }, worker))).reopened).toEqual([epic])
  await finish(child.cardID)
  await finish(epic)
  const loose = (await add({ title: "Loose" })).cardID
  expect((await run<Changed>(update.execute({ cardID: loose, parentID: epic }, worker))).reopened).toEqual([epic])
  expect(await column(epic)).toBe("in_progress")
})

test("invalid parents are refused without changing the board", async () => {
  const { board, create, update, list, events } = fixture()
  const top = (await run<{ cardID: string }>(create.execute({ title: "Top" }, worker))).cardID
  const child = (await run<{ cardID: string }>(create.execute({ title: "Child", parentID: top }, worker))).cardID
  const foreign = (await run<{ cardID: string }>(create.execute({ title: "Elsewhere" }, secondProject))).cardID
  const before = JSON.stringify(await board.get("first"))
  const count = events.length
  for (const parentID of ["missing", foreign]) {
    await expect(run(create.execute({ title: "Bad", parentID }, worker))).rejects.toThrow("parent card no longer exists")
    await expect(run(update.execute({ cardID: child, parentID }, worker))).rejects.toThrow("parent card no longer exists")
    await expect(run(list.execute({ parentID }, worker))).rejects.toThrow("not in this project's board")
  }
  await expect(run(create.execute({ title: "Bad", parentID: "" }, worker))).rejects.toThrow("parentID must be a card ID")
  await expect(run(update.execute({ cardID: child, parentID: " " }, worker))).rejects.toThrow("parentID must be a card ID")
  await expect(run(update.execute({ cardID: top, parentID: top }, worker))).rejects.toThrow("its own parent")
  await expect(run(update.execute({ cardID: top, parentID: child }, worker))).rejects.toThrow("its own ancestor")
  expect(JSON.stringify(await board.get("first"))).toBe(before)
  expect(events).toHaveLength(count)
})

// Owner, 2026-12-31 (card myb5wtm4-a-yp357v): the check comes before the review, not after Done.
test("Review and Done need a passing delivery_check for this delivery", async () => {
  const gates = new Map<string, DeliveryGate>()
  const asked: unknown[] = []
  const { create, comment, move } = fixture(undefined, async (...input) => { asked.push(input); return gates.get(input[0]) ?? { pending: [], reviewed: [] } })
  const pass = () => ({ at: Date.now(), sessionID: "ses_worker", behaviour: "", changed: [], check: "", docs: [], docsReason: "", decisions: [], decisionsReason: "" })
  const { cardID } = await run<{ cardID: string }>(create.execute({ title: "Checked" }, worker))
  const to = (column: string) => run(move.execute({ cardID, column }, worker))
  await expect(to("Review")).rejects.toThrow("Add a delivery comment")
  await run(comment.execute({ cardID, kind: "delivery", body: "See src/tools.ts" }, worker))
  for (const column of ["Review", "Done"]) await expect(to(column)).rejects.toThrow("no passing delivery_check")
  await to("In Progress") // Any other column stays free.
  gates.set(cardID, { pass: pass(), pending: ["src/late.ts"], reviewed: [] })
  await expect(to("Review")).rejects.toThrow("Code changed after the last passing delivery_check (src/late.ts)")
  gates.set(cardID, { pass: pass(), pending: [], reviewed: [] })
  expect(await to("Review")).toMatchObject({ columnId: "review" })
  await expect(to("Review")).rejects.toThrow("already in Review, so no new review starts")
  expect(await run(move.execute({ cardID, column: "Review", index: 0 }, worker))).toMatchObject({ columnId: "review" }) // Reordering stays possible.
  // Approved, but a file of this very delivery was edited since: the Reviewer may not have seen that.
  gates.set(cardID, { ...gates.get(cardID)!, pending: ["src/tools.ts", "src/next-card.ts"], reviewed: ["src/tools.ts"] })
  await expect(to("Done")).rejects.toThrow("Code changed after the last passing delivery_check (src/tools.ts)")
  // Only the next card's files were edited: the approved card goes to Done.
  gates.set(cardID, { ...gates.get(cardID)!, pending: ["src/next-card.ts"], reviewed: [] })
  await Bun.sleep(5)
  expect(await to("Done")).toMatchObject({ columnId: "done" })
  await Bun.sleep(5)
  // Reopened, or sent back by the Reviewer: the old pass does not cover the new round.
  await to("In Progress")
  gates.set(cardID, { ...gates.get(cardID)!, pending: [], reviewed: [] })
  await expect(to("Review")).rejects.toThrow("older than this card's last review")
  await expect(to("Done")).rejects.toThrow("older than this card's last review")
  await Bun.sleep(5)
  gates.set(cardID, { pass: pass(), pending: [], reviewed: [] })
  expect(await to("Review")).toMatchObject({ columnId: "review" })
  expect(asked[0]).toEqual([cardID, worker.sessionID, "/repos/first"])
  for (const column of ["Review", "Done"]) {
    await expect(run(create.execute({ title: "Skips the check", column }, worker))).rejects.toThrow("Create the card in an earlier column")
  }
})

test("delivery reference detection accepts path and URL conventions without requiring filesystem access", () => {
  for (const body of ["See README.md", "`docs/planning/notes.md`", "D:\\docs\\work.md", "/work/task.txt", "https://example.org/task", "[evidence](../docs/result)"]) {
    expect(hasDeliveryReference(body)).toBe(true)
  }
  expect(hasDeliveryReference("No evidence; all checks passed.")).toBe(false)
})

test("an identical delivery from a same-slug session or an old unattributed comment cannot unlock Review or Done", async () => {
  const { board, create, comment, move } = fixture()
  const { cardID } = await run<{ cardID: string }>(create.execute({ title: "Shared slug" }, worker))
  const body = "See docs/ARCHITECTURE.md"
  await board.edit({ projectID: "first", actor: "kanban" }, (data) => ({
    board: addComment(data, cardID, body, defaultEnv("kanban"), null, "delivery").board, result: undefined,
  }))
  await run(comment.execute({ cardID, kind: "delivery", body }, sameSlug))
  const review = () => run(move.execute({ cardID, column: "Review" }, worker))
  await expect(review()).rejects.toThrow("Add a delivery comment")
  await expect(run(move.execute({ cardID, column: "Done" }, worker))).rejects.toThrow("Add a delivery comment")
  await run(comment.execute({ cardID, kind: "delivery", body }, worker))
  expect((await board.get("first")).comments.map(({ author, sessionID }) => [author, sessionID])).toEqual([
    ["kanban", undefined], ["kanban", sameSlug.sessionID], ["kanban", worker.sessionID],
  ])
  expect(await review()).toMatchObject({ columnId: "review" })
  expect(await run(move.execute({ cardID, column: "Done" }, worker))).toMatchObject({ columnId: "done" })
})

test("bound board queues agent writes and remote delivery comments cannot grant exact-session move permission", async () => {
  const { store, board, create, comment, move } = fixture()
  const config: SyncConfig = {
    version: 1, boardId: "board-proof", repo: { id: "R_fixture", nameWithOwner: "owner/proof" }, branch: "main",
    path: "board.json", intervalMs: 30000, paused: false, mode: "join", replica: { id: "local-proof", name: "Local" },
  }
  const project = "first"
  const { cardID } = await run<{ cardID: string }>(create.execute({ title: "Shared proof" }, worker))
  const binding = bindingKey(await setConfig(store, project, config, undefined, async ({ name }) => ({
    version: 1, replicaId: "fixture-replica", name, createdAt: new Date(0).toISOString(),
  })))
  const initial = await board.get(project)
  const peer = addComment(initial, cardID, "See peer.md", defaultEnv("kanban"), null, "delivery").board
  await applyRemote(store, project, { binding, expectedHead: null, head: "peer", board: projectBoard(peer).board })
  const review = () => run(move.execute({ cardID, column: "Review" }, worker))
  await expect(review()).rejects.toThrow("Add a delivery comment")
  const { commentID } = await run<{ commentID: string }>(comment.execute({ cardID, kind: "delivery", body: "See local.md" }, worker))
  const pending = (await read(store, project))!.sync!.pending
  expect(JSON.stringify(pending)).not.toContain(worker.sessionID)
  const accepted = projectBoard(await board.get(project)).board
  await applyRemote(store, project, { binding, expectedHead: "peer", head: "accepted", board: accepted, opIds: pending.map((op) => op.id) })
  const edited = editComment(await board.get(project), commentID, "See elsewhere.md", defaultEnv("kanban"))
  await applyRemote(store, project, { binding, expectedHead: "accepted", head: "edited", board: projectBoard(edited).board })
  await expect(review()).rejects.toThrow("Add a delivery comment")
  expect((await board.get(project)).cards[0]?.columnId).toBe("todo")
})

async function rpcFixture(projectID = "one", directory = "/repos/project", allowDispatch = false, mounted = plugin,
  entries = new Map<string, StoredBoard>(), discoverHooks?: boolean) {
  const dispatch: string[] = []
  let idle: ((input: { sessionID: string; background: unknown[] }) => Effect.Effect<void>) | undefined
  const messages: unknown[] = []
  const models: unknown[] = []
  const titles: unknown[] = []
  type Context = Parameters<typeof plugin.effect>[0]
  const rpcContext = { error: (_name: string, message: string) => new Error(message) }
  const events: unknown[] = []
  const accesses: unknown[] = []
  const tools = new Map<string, { name: string; execute: (input: {}, caller: typeof worker) => Effect.Effect<Result, Tool.Error> }>()
  type HandlerContext = typeof rpcContext
  type Handler<T> = (input: T, rpc: HandlerContext) => Effect.Effect<unknown, Error>
  let handlers!: {
    boardImport: Handler<{ doc: string }>
    hooks: Handler<{ sessionID: string; request: string }>
    hookPermissions: Handler<{ sessionID: string; projectID: string; change?: string }>
    read: Handler<{ sessionID: string }>
    mutate: Handler<{ sessionID: string; panel?: boolean; reversible?: boolean; op: { version: number; actor: string; change: PanelOp } }>
    upload: Handler<{ sessionID: string; doc: string }>
    importLegacy: Handler<{ sessionID: string; doc: string }>
  }
  const ctx = {
    options: { planning: false, discoverHooks },
    location: { project: { id: projectID }, directory },
    agent: { list: () => Effect.succeed([{ id: "Reviewer" }]) },
    session: {
      hook: (name: string, callback: typeof idle) => Effect.sync(() => {
        if (name === "experimental.idle") idle = callback
      }),
      context: () => Effect.succeed(messages),
      synthetic: ({ sessionID, text }: { sessionID: string; text: string }) => Effect.sync(() => { dispatch.push(`notice:${sessionID}:${text}`) }),
      create: ({ agent, parentID, model, title }: { agent: string; parentID?: string; model?: unknown; title?: string }) => Effect.sync(() => {
        models.push(model)
        titles.push(title)
        dispatch.push(`create:${agent}${parentID ? ` under ${parentID}` : ""}`)
        return { id: "ses_reviewer", agent, projectID: "one", location: { directory } }
      }),
      prompt: ({ sessionID, text, id = "msg_review" }: { sessionID: string; text: string; id?: string }) => Effect.sync(() => {
        dispatch.push(`prompt:${sessionID}:${text}`)
        messages.push({ type: "user", text, id })
        return { sessionID, id }
      }),
      get: ({ sessionID }: { sessionID: string }) => Effect.succeed(sessionID === "ses_missing" ? undefined : {
      id: sessionID, ...(sessionID === "ses_reviewer" && { agent: "Reviewer" }),
      ...(sessionID === "ses_helper" && { parentID: worker.sessionID }),
      projectID: sessionID.startsWith("ses_global_") ? "global" : sessionID === "ses_second" ? "two" : "one",
      title: "kanban | test", location: { directory:
        sessionID === "ses_reviewer" ? directory : sessionID === "ses_global_same" ? "D:\\Work\\One\\" :
        sessionID === "ses_global_other" ? "D:\\Work\\Two\\" : "/repos/worktree",
      },
    }) },
    permission: { assert: ({ action, sessionID }: { action: string; sessionID: string }) => {
      if (sessionID === denied.sessionID) return Effect.fail(new Tool.Error({ message: "denied by host" }))
      if (action !== "kanban.run-agent") return Effect.void
      dispatch.push("permission")
      return allowDispatch ? Effect.void : Effect.fail(new Error("denied"))
    } },
    storage: {
      get: (key: string) => Effect.sync(() => { accesses.push(["get", key]); return entries.get(key) }),
      set: (key: string, value: StoredBoard) => Effect.sync(() => { accesses.push(["set", key]); entries.set(key, value) }),
    },
    rpc: { register: (_definition: unknown, registered: typeof handlers) => Effect.sync(() => {
      handlers = registered
      return { events: { emit: (name: string, data: unknown) => Effect.sync(() => { events.push([name, data]) }) } }
    }) },
    tool: { transform: (register: (editor: unknown) => void) => Effect.sync(() => register({
      namespace: () => {},
      add: (tool: NonNullable<ReturnType<typeof tools.get>>) => { tools.set(tool.name, tool) },
    })) },
  } as unknown as Context
  await Effect.runPromise(Effect.scoped(mounted.effect(ctx)))
  accesses.length = 0 // The start looks for an earlier board; these count what a request touches.
  return { handlers, rpcContext, tools, entries, events, accesses, dispatch, messages, models, titles,
    idle: (sessionID = "ses_reviewer") => Effect.runPromise(idle!({ sessionID, background: [] })) }
}

// Owner, 2026-12-30: OpenCode gave a project a new id and its 129-card board opened empty.
test("a project whose id changed opens with its board, also for a chat that still has the old id", async () => {
  const entries = new Map<string, StoredBoard>()
  const old = createCard(emptyBoard(), { title: "Still here", columnId: "todo" }, defaultEnv()).board
  entries.set("board.one", { doc: encodeBoard(old), version: 4 })
  entries.set("place:/repos/worktree", { id: "one", root: null } as never)
  const moved = defineServerPlugin(inert, { siblingWait: 0, git: async () => ({ code: 128, stdout: "", stderr: "" }) })
  const { tools, handlers, rpcContext } = await rpcFixture("new", "/repos/worktree", false, moved, entries)
  expect(JSON.parse(entries.get("board.new")!.doc).cards).toHaveLength(1)
  const listed = await run<{ cards: { title: string }[] }>(tools.get("list")!.execute({}, worker))
  expect(listed.cards.map((card) => card.title)).toEqual(["Still here"])
  await run(tools.get("create")!.execute({ title: "Added by an older chat" }, worker))
  expect(JSON.parse(entries.get("board.new")!.doc).cards).toHaveLength(2)
  expect(JSON.parse(entries.get("board.one")!.doc).cards).toHaveLength(1)
  expect(await Effect.runPromise(handlers.read({ sessionID: worker.sessionID }, rpcContext))).toMatchObject({ projectID: "new" })
})

test("a Reviewer chat that still has the earlier project id gives its verdict on the current board", async () => {
  const entries = new Map<string, StoredBoard>()
  entries.set("place:/repos/worktree", { id: "one", root: null } as never)
  entries.set("board.one", { doc: encodeBoard(createCard(emptyBoard(), { title: "Old", columnId: "todo" }, defaultEnv()).board), version: 1 })
  const moved = defineServerPlugin(inert, { siblingWait: 0, git: async () => ({ code: 128, stdout: "", stderr: "" }) })
  const { tools, idle, messages } = await rpcFixture("new", "/repos/worktree", true, moved, entries)
  const call = (name: string, input: {}) => run<{ cardID: string }>(tools.get(name)!.execute(input, worker))
  const { cardID } = await call("create", { title: "Fixture" })
  await call("comment", { cardID, body: "Changed src/example.ts", kind: "delivery" })
  await call("move", { cardID, column: "Review" })
  messages.push({ type: "assistant", agent: "Reviewer", finish: "stop", time: { completed: 123 }, content: [{ type: "text", text: "ACCEPT\nChecked src/example.ts" }] })
  await idle() // the host still reports this chat under project "one"
  const comments = JSON.parse(entries.get("board.new")!.doc).comments as { body: string }[]
  expect(comments.map((comment) => comment.body)).toContain("ACCEPT\nChecked src/example.ts")
})

// Owner, 2026-12-31 (card mybg3t3z-10-muxt6u): Done needs the Reviewer's ACCEPT on the latest delivery, and the run history says so.
test("an agent reaches Done only after the Reviewer accepts the latest delivery; the run history shows every decision", async () => {
  const { tools, handlers, rpcContext, idle, messages, entries } = await rpcFixture("one", "/repos/worktree", true)
  const call = (name: string, input: {}) => run<{ cardID: string }>(tools.get(name)!.execute(input, worker))
  const { cardID } = await call("create", { title: "Gated" })
  const to = (column: string) => call("move", { cardID, column })
  const deliver = async (body: string) => { await call("comment", { cardID, body, kind: "delivery" }); await Bun.sleep(5) }
  const answer = async (text: string) => {
    messages.push({ type: "assistant", agent: "Reviewer", finish: "stop", time: { completed: 123 }, content: [{ type: "text", text }] })
    await idle()
    messages.length = 0
  }
  await deliver("Changed src/one.ts")
  // Skipping Review is refused as well.
  await expect(to("Done")).rejects.toThrow("has not accepted")
  await to("Review")
  await expect(to("Done")).rejects.toThrow("has not accepted")
  // A comment that only looks like a verdict is not one.
  await call("comment", { cardID, body: "ACCEPT\nLooks good to me" })
  await expect(to("Done")).rejects.toThrow("has not accepted")
  await answer("CHANGES REQUESTED\nsrc/one.ts drops the last row")
  await expect(to("Done")).rejects.toThrow("requested changes")
  await to("In Progress")
  await deliver("Changed src/one.ts again")
  await to("Review")
  await answer("ACCEPT\nChecked src/one.ts")
  expect(await to("Done")).toMatchObject({ columnId: "done" })
  const panel = JSON.parse((await Effect.runPromise(handlers.hooks({ ...worker, request: JSON.stringify({ kind: "read" }) }, rpcContext)) as { result: string }).result)
  expect(panel.gates).toEqual({ "delivery-check": false, "reviewer-approval": true }) // planning is off in this fixture
  const gate = (entries.get("hookRuns:one") as unknown as { hookId: string; status: string; reason?: string }[]).filter((r) => r.hookId === "reviewer-approval")
  expect(gate.map((r) => r.status)).toEqual(["blocked", "blocked", "blocked", "blocked", "passed"])
  expect(gate[3]!.reason).toContain("requested changes")
  // An accepted delivery does not cover the next one.
  await to("In Progress")
  await deliver("Changed src/two.ts")
  await expect(to("Done")).rejects.toThrow("has not accepted")
  // The owner switched Review gate off: no verdict can come, so none is asked for.
  await run(tools.get("hooks_enable")!.execute({ hookID: "review-gate", enabled: false, revision: panel.revision }, worker))
  expect(await to("Done")).toMatchObject({ columnId: "done" })
})
// Owner, 2026-12-30: the panel said deepseek for Reviewer, the board started it on the chat's model.
test("an agent the board starts uses the Subagents settings, and a refusal is on the card", async () => {
  const key = Symbol.for("opencode-orchestration.launch-policies.v1")
  const shared = globalThis as unknown as Record<symbol, Set<unknown> | undefined>
  const model = { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "high" }
  const asked: unknown[] = []
  let answer: unknown = { ok: false, message: "The Reviewer subagent is turned off for this chat." }
  const entry = (directory: string, decide: (request: unknown) => Promise<unknown>) => ({ directory, decide })
  shared[key] = new Set([
    entry("/repos/project", async () => { throw Error("an older mount must not be asked") }),
    entry("/repos/project", async (request) => { asked.push(request); return answer }),
    entry("/repos/other", async () => { throw Error("another folder must not be asked") }),
  ])
  try {
    const { tools, entries, models, dispatch } = await rpcFixture("one", "/repos/project", true)
    const call = (name: string, input: {}) => run<{ cardID: string }>(tools.get(name)!.execute(input, worker))
    const comments = () => JSON.parse(entries.get("board.one")!.doc).comments as { id: string; author: string; body: string }[]
    const { cardID } = await call("create", { title: "Fixture" })
    await call("comment", { cardID, body: "Changed src/example.ts", kind: "delivery" })
    await call("move", { cardID, column: "Review" })
    expect(dispatch.filter(d => /^(create|prompt)/.test(d))).toEqual([])
    expect(comments()).toHaveLength(2)
    expect(comments()[1]).toMatchObject({ author: "Kanban hooks" })
    expect(comments()[1]!.body).toStartWith("The review did not start. The Reviewer subagent is turned off for this chat. Change that under Subagents")
    // Refused again: still one note. A policy that breaks also refuses instead of using another model.
    answer = Promise.reject(Error("storage unavailable"))
    await call("move", { cardID, column: "Todo" })
    await call("move", { cardID, column: "Review" })
    expect(models).toEqual([])
    expect(comments()).toHaveLength(2)
    expect(comments()[1]!.body).toContain("storage unavailable")
    // The refusals reserved nothing, so the same delivery starts once the owner allows it.
    answer = { ok: true, model }
    await call("move", { cardID, column: "Todo" })
    await call("move", { cardID, column: "Review" })
    expect(models).toEqual([model])
    expect(asked.at(-1)).toMatchObject({ agent: "Reviewer" })
    expect(comments()).toHaveLength(2)
    expect(comments()[1]!.body).toContain("and started at")
  } finally { delete shared[key] }
})

test("the owning chat is what the Subagents settings are asked about, and no settings plugin means no model", async () => {
  const key = Symbol.for("opencode-orchestration.launch-policies.v1")
  const shared = globalThis as unknown as Record<symbol, Set<unknown> | undefined>
  const review = async () => {
    const { tools, models, titles, dispatch } = await rpcFixture("one", "/repos/worktree", true)
    const call = (name: string, input: {}) => run<{ cardID: string }>(tools.get(name)!.execute(input, { sessionID: "ses_helper" as SessionID }))
    const { cardID } = await call("create", { title: "Fixture" })
    await call("comment", { cardID, body: "Changed src/example.ts", kind: "delivery" })
    await call("move", { cardID, column: "Review" })
    expect(titles).toEqual(["Fixture"]) // The chat has the card's name, not "Kanban | Reviewer".
    return { models, created: dispatch.filter(d => d.startsWith("create")) }
  }
  expect(await review()).toEqual({ models: [undefined], created: ["create:Reviewer under ses_worker"] })
  const asked: unknown[] = []
  shared[key] = new Set([{ directory: "/repos/worktree", decide: async (request: unknown) => { asked.push(request); return { ok: true } } }])
  try {
    expect((await review()).models).toEqual([undefined])
    expect(asked).toEqual([{ agent: "Reviewer", sessionID: "ses_worker" }])
  } finally { delete shared[key] }
})

test("work queued before a restart waits for the Subagents settings to load, not longer than the limit", async () => {
  const key = Symbol.for("opencode-orchestration.launch-policies.v1")
  const shared = globalThis as unknown as Record<symbol, Set<unknown> | undefined>
  const model = { providerID: "p", id: "m" }
  try {
    setTimeout(() => { shared[key] = new Set([{ directory: "/late", decide: async () => ({ ok: true, model }) }]) }, 30)
    expect(await launchDecision("/late", "Reviewer", undefined, Date.now() + 5000, 5)).toEqual({ ok: true, model })
    delete shared[key]
    expect(await launchDecision("/late", "Reviewer", undefined, Date.now() + 20, 5)).toEqual({ ok: true })
  } finally { delete shared[key] }
})

for (const scenario of ["accept", "changes", "stale", "edited", "wrong agent", "wrong prompt", "ambiguous", "left review", "lost receipt", "truncated", "prior note", "closing line", "no evidence", "idle entry"]) {
  test(`Reviewer reply is bound to the current delivery: ${scenario}`, async () => {
    const { tools, entries, idle, messages } = await rpcFixture("one", "/repos/project", true)
    const call = (name: string, input: {}) => run<{ cardID: string }>(tools.get(name)!.execute(input, worker))
    const { cardID } = await call("create", { title: "Fixture" })
    await call("comment", { cardID, body: "Changed src/example.ts", kind: "delivery" })
    await call("move", { cardID, column: "Review" })
    if (scenario === "stale") await call("comment", { cardID, body: "New src/current.ts", kind: "delivery" })
    if (scenario === "edited") {
      const saved = entries.get("board.one")!
      const edited = JSON.parse(saved.doc)
      edited.comments[0].body = "Changed src/replacement.ts"
      entries.set("board.one", { ...saved, doc: JSON.stringify(edited), version: saved.version + 1 })
    }
    if (scenario === "left review") await call("move", { cardID, column: "Todo" })
    if (scenario === "wrong prompt") messages.push({ type: "user", id: "msg_unrelated" })
    const verdict = scenario === "changes" ? "CHANGES REQUESTED" : "ACCEPT"
    messages.push({ type: "assistant", agent: scenario === "wrong agent" ? "Build" : "Reviewer",
      tokens: { input: 100, output: 23 },
      finish: scenario === "truncated" ? "length" : "stop", time: { completed: 123 }, content: [{ type: "text",
        text: scenario === "no evidence" ? "ACCEPT\n\nACCEPT" : `${verdict}\nChecked src/example.ts${
          scenario === "ambiguous" ? "\nCHANGES REQUESTED" : scenario === "closing line" ? "\n\nACCEPT" : ""}` }] })
    if (scenario === "idle entry") messages.push({ type: "idle", id: "msg_idle" })
    await idle("ses_other")
    if (scenario === "prior note") {
      const saved = entries.get("board.one")!
      const doc = JSON.parse(saved.doc)
      doc.comments.push({ id: "note", cardId: cardID, parentId: doc.comments[0].id,
        author: "Reviewer", sessionID: "ses_reviewer", body: "Still checking", createdAt: new Date().toISOString() })
      entries.set("board.one", { ...saved, doc: JSON.stringify(doc), version: saved.version + 1 })
    }
    if (scenario === "lost receipt") {
      const pending = structuredClone(entries.get("hookReservations:one")!)
      await idle()
      entries.set("hookReservations:one", pending)
    }
    await Promise.all([idle(), idle()])
    const board = JSON.parse(entries.get("board.one")!.doc)
    if (scenario === "prior note") {
      expect(board.comments.map((c: { body: string }) => c.body)).toEqual([
        "Changed src/example.ts", "Still checking", "ACCEPT\nChecked src/example.ts",
      ])
      return
    }
    const expected = scenario === "accept" || scenario === "changes" || scenario === "lost receipt" || scenario === "closing line" || scenario === "idle entry"
    if (scenario === "accept") expect(entries.get("hookRuns:one")).toContainEqual(expect.objectContaining({
      sessionID: "ses_reviewer", tokens: 123,
    }))
    expect(board.comments.filter((c: { author: string }) => c.author === "Reviewer")).toHaveLength(expected ? 1 : 0)
    if (expected) {
      expect(board.comments[1]).toMatchObject({ parentId: board.comments[0].id, sessionID: "ses_reviewer",
        body: `${verdict}\nChecked src/example.ts${scenario === "closing line" ? "\n\nACCEPT" : ""}` })
      expect(board.cards[0].columnId).toBe("review")
    }
  })
}

for (const allowed of [true, false]) test(`Review starter respects host permission (${allowed}) before creating a chat`, async () => {
  const { tools, dispatch } = await rpcFixture("one", "/repos/project", allowed)
  const call = (name: string, input: {}) => run<{ cardID: string }>(tools.get(name)!.execute(input, worker))
  const { cardID } = await call("create", { title: "Fixture" })
  await call("comment", { cardID, body: "Changed src/example.ts", kind: "delivery" })
  await call("move", { cardID, column: "Review" })
  if (!allowed) expect(dispatch).toEqual(["permission"])
  else {
    expect(dispatch.slice(0, 2)).toEqual(["permission", "create:Reviewer"])
    expect(dispatch[2]).toStartWith("prompt:ses_reviewer:")
    expect(dispatch[2]).toContain("src/example.ts")
    expect(dispatch).toHaveLength(3)
  }
})

for (const [from, directory, parent] of [
  ["the main chat", "/repos/worktree", worker.sessionID],
  ["a subagent of it", "/repos/worktree", worker.sessionID],
  ["a chat in another folder", "/repos/project", undefined],
] as const) test(`A default hook's agent runs as a subagent of the delivering chat: ${from}`, async () => {
  const { tools, dispatch } = await rpcFixture("one", directory, true)
  const caller = from === "a subagent of it" ? { ...worker, sessionID: "ses_helper" as typeof worker.sessionID } : worker
  const call = (name: string, input: {}) => run<{ cardID: string }>(tools.get(name)!.execute(input, caller))
  const { cardID } = await call("create", { title: "Fixture" })
  await call("comment", { cardID, body: "Changed src/example.ts", kind: "delivery" })
  await call("move", { cardID, column: "Review" })
  expect(dispatch.filter(line => line.startsWith("create:"))).toEqual([`create:Reviewer${parent ? ` under ${parent}` : ""}`])
})

test("boardImport keeps only authors whose session lookup returns the requested chat", async () => {
  const { handlers, rpcContext } = await rpcFixture()
  const initial = createCard(emptyBoard(), { title: "Fixture" }, defaultEnv("me")).board
  const id = initial.cards[0]!.id
  const first = addComment(initial, id, "Known", defaultEnv("me")).board
  const data = addComment(first, id, "Missing", defaultEnv("me")).board
  const doc = exportBoard({ ...data, comments: data.comments.map(c => ({ ...c, sessionID: c.body === "Known" ? "ses_known" : "ses_missing" })) })
  expect(await Effect.runPromise(handlers.boardImport({ doc }, rpcContext))).toMatchObject({ status: "imported", unattributed: 1 })
})

const hookNames = ["hooks_list", "hooks_get", "hooks_create", "hooks_update", "hooks_enable", "hooks_delete", "hooks_test", "hooks_runs"]

test("hook discovery keeps a direct entry point and all original permissions and schemas", async () => {
  const current = await rpcFixture()
  const direct = await rpcFixture("one", "/repos/project", false, plugin, new Map(), false)
  expect([...current.tools.keys()]).toEqual([...direct.tools.keys()])
  for (const [name, tool] of current.tools) {
    const options = { namespace: "kanban", permission: `kanban.${name}`, codemode: false }
    expect(direct.tools.get(name)).toMatchObject({ options })
    expect(tool).toMatchObject({ options })
    const schema = (v: unknown) => S.toJsonSchemaDocument((v as { input: S.Top }).input)
    expect(schema(tool)).toEqual(schema(direct.tools.get(name)))
  }
  for (const fixture of [current, direct]) {
    const list = await run<any>(fixture.tools.get("hooks_list")!.execute({}, worker))
    const get = await run<any>(fixture.tools.get("hooks_get")!.execute({ hookID: "review-gate" }, worker))
    expect(get.revision).toBe(list.revision)
    expect(get.hook.id).toBe("review-gate")
    await expect(run(fixture.tools.get("hooks_create")!.execute({}, denied))).rejects.toThrow("denied")
  }
})

test("every hook tool checks permission and rejects another project before storage", async () => {
  const { tools, accesses } = await rpcFixture()
  for (const name of hookNames) {
    await expect(run(tools.get(name)!.execute({}, denied))).rejects.toThrow("denied by host")
    await expect(run(tools.get(name)!.execute({}, secondProject))).rejects.toThrow("project")
  }
  expect(accesses).toEqual([])
})

test("hook previews distinguish protected moves and unchecked agent permission without dispatch", async () => {
  const { tools, handlers, rpcContext, entries, dispatch } = await rpcFixture()
  const call = (name: string, input = {}) => run<any>(tools.get(name)!.execute(input, worker))
  const { cardID } = await call("create", { title: "Preview" })
  const grants = ["move", "run-agent"]
  const current = entries.get("hooks:one")!
  entries.set("hooks:one", Object.assign(current, { grants }))
  for (const column of ["review", "done", "todo"]) {
    const hook = { name: column, enabled: true, trigger: { type: "card.created" }, conditions: [],
      actions: [{ type: "move", column }, { type: "run-agent", agent: "Reviewer", prompt: "Inspect", target: "new" }] }
    const { revision, hookID } = await call("hooks_create", { hook, revision: (await call("hooks_list")).revision })
    const before = structuredClone([...entries])
    const result = await call("hooks_test", { hookID, cardID })
    expect(result.blockedActions).toEqual(column === "todo" ? [] : ["move"])
    expect(result.runtimeChecks).toEqual(["kanban.run-agent"])
    const request = JSON.stringify({ kind: "test", revision, hookID, cardID })
    const reply = await Effect.runPromise(handlers.hooks({ ...worker, request }, rpcContext)) as { result: string }
    expect(JSON.parse(reply.result).preview).toEqual(result)
    expect([...entries]).toEqual(before)
    expect(dispatch).toEqual([])
  }
})

test("hook tools validate edits, preserve grants and revision, preview without writes and retrieve history", async () => {
  const { tools, entries, dispatch } = await rpcFixture()
  const call = (name: string, input = {}) => run<any>(tools.get(name)!.execute(input, worker))
  const { cardID } = await call("create", { title: "Example" })
  const initial = await call("hooks_list")
  expect(initial.hooks).toHaveLength(2)
  const rule = { name: "Welcome", enabled: true, trigger: { type: "card.created" },
    conditions: [{ field: "column", value: "todo" }], actions: [{ type: "comment", body: "Hello" }] }
  for (const invalid of [{ grants: ["comment"] }, { actions: [] }, { actions: [{ type: "starter", agent: "Reviewer" }] },
    { trigger: { type: "unknown" } }, { conditions: [{ field: "priority", value: "urgent" }] },
    { actions: [{ type: "move", column: "missing" }] }, { name: " " }]) {
    await expect(call("hooks_create", { revision: initial.revision, hook: { ...rule, ...invalid } })).rejects.toThrow()
  }
  const created = await call("hooks_create", { revision: initial.revision, hook: rule })
  const hookID = created.hookID
  expect((await call("hooks_get", { hookID })).hook).toMatchObject(rule)
  await expect(call("hooks_delete", { hookID, revision: initial.revision })).rejects.toThrow("changed")
  const before = structuredClone([...entries])
  const preview = await call("hooks_test", { hookID, cardID })
  expect(preview.status).toBe("preview")
  expect(preview.missingGrants).toEqual(["comment"])
  expect((await call("hooks_runs", { hookID })).runs).toEqual([])
  await expect(call("hooks_runs", { limit: 201 })).rejects.toThrow("Limit")
  await expect(call("hooks_update", { hookID: "review-gate", revision: created.revision, hook: rule })).rejects.toThrow("starter")
  await expect(call("hooks_create", { hook: rule, revision: created.revision + 1 })).rejects.toThrow("changed")
  expect((await call("hooks_test", { hookID: "review-gate", cardID, from: "todo", to: "done" })).reason).toBe("transition")
  expect([...entries]).toEqual(before)
  const updated = await call("hooks_update", { hookID, revision: created.revision, hook: { ...rule, name: "Greeting" } })
  expect((await call("hooks_get", { hookID })).hook.name).toBe("Greeting")
  await call("create", { title: "Another" })
  expect((await call("hooks_runs", { hookID })).runs[0].reason).toBe("permission denied")
  const toggled = await call("hooks_enable", { hookID, revision: updated.revision, enabled: false })
  expect((await call("hooks_test", { hookID, cardID })).reason).toBe("disabled")
  await call("hooks_delete", { hookID, revision: toggled.revision })
  await expect(call("hooks_get", { hookID })).rejects.toThrow("not found")
  expect(dispatch).toEqual([])
})

// Card my3vjx2f-h-qlolx2: a card.moved preview judges the card in its destination column, as the committed hook does.
test("move hook previews on panel and tool agree with the committed move for source, destination and nonmatching transitions", async () => {
  const { tools, handlers, rpcContext, entries, dispatch } = await rpcFixture()
  const call = (name: string, input = {}) => run<any>(tools.get(name)!.execute(input, worker))
  const { cardID } = await call("create", { title: "Moving" })
  const seeded = entries.get("hooks:one")!
  entries.set("hooks:one", Object.assign(seeded, { grants: ["comment"] }))
  const make = async (name: string, from: string | undefined, to: string | undefined, column: string) => {
    const { revision } = await call("hooks_list")
    const { hookID } = await call("hooks_create", { revision, hook: {
      name, enabled: true, trigger: { type: "card.moved", ...(from ? { from } : {}), ...(to ? { to } : {}) },
      conditions: [{ field: "column", value: column }], actions: [{ type: "comment", body: name }],
    } })
    return hookID as string
  }
  const dest = await make("Dest", "todo", "in_progress", "in_progress")
  const source = await make("Source", "todo", "in_progress", "todo")
  const toDone = await make("ToDone", undefined, undefined, "done")
  // The panel's test request carries only the saved hook and card; the tool can name a transition explicitly.
  const panel = async (hookID: string, extra: Record<string, string> = {}) => {
    const { revision } = await call("hooks_list")
    const reply = await Effect.runPromise(handlers.hooks({ ...worker, request: JSON.stringify({ kind: "test", revision, hookID, cardID, ...extra }) }, rpcContext)) as { result: string }
    return JSON.parse(reply.result).preview
  }
  const before = structuredClone([...entries])
  // The sample card is still in Todo. Destination filter matches, source filter does not (on old code these were swapped).
  for (const preview of [await panel(dest), await call("hooks_test", { hookID: dest, cardID })]) {
    expect(preview).toMatchObject({ status: "preview", missingGrants: [], blockedActions: [], execution: "preview" })
  }
  for (const preview of [await panel(source), await call("hooks_test", { hookID: source, cardID })]) {
    expect(preview).toMatchObject({ status: "skipped", reason: "condition", execution: "skipped" })
  }
  // Nonmatching transitions: the trigger does not match, or the destination column fails the filter.
  expect((await panel(dest, { from: "in_progress", to: "todo" })).reason).toBe("transition")
  expect((await call("hooks_test", { hookID: dest, cardID, from: "in_progress", to: "todo" })).reason).toBe("transition")
  for (const preview of [await panel(toDone, { from: "todo", to: "review" }), await call("hooks_test", { hookID: toDone, cardID, from: "todo", to: "review" })]) {
    expect(preview).toMatchObject({ status: "skipped", reason: "condition" })
  }
  // Previews changed no board, hook, history, grant or card, and dispatched nothing.
  expect([...entries]).toEqual(before)
  expect(dispatch).toEqual([])
  // The committed move produces exactly what the destination preview predicted.
  expect((await call("move", { cardID, column: "in_progress" })).change).toBe("moved")
  const runs = (await call("hooks_runs", {})).runs as { hookId: string; status: string; reason?: string }[]
  const runOf = (id: string) => runs.find(r => r.hookId === id)
  expect(runOf(dest)).toMatchObject({ status: "success" })
  expect(runOf(source)).toMatchObject({ status: "skipped", reason: "condition" })
  expect(runOf(toDone)).toMatchObject({ status: "skipped", reason: "condition" })
  expect((await call("get", { cardID })).comments.map((c: { body: string }) => c.body)).toEqual(["Dest"])
  // The nonmatching transition previewed above (into Review) runs neither hook and adds no hook comment.
  await call("comment", { cardID, body: "Delivery: src/tools.test.ts", kind: "delivery" })
  expect((await call("move", { cardID, column: "review" })).change).toBe("moved")
  const bodies = (await call("get", { cardID })).comments.map((c: { body: string }) => c.body) as string[]
  expect(bodies.filter(body => body === "Dest")).toEqual(["Dest"])
  expect(bodies.filter(body => body !== "Dest")).toHaveLength(1)
  const afterMove = (await call("hooks_runs", {})).runs as { hookId: string; status: string; reason?: string }[]
  expect(afterMove.filter(r => r.hookId === toDone).map(r => r.reason)).toEqual(["condition", "condition"])
  // Hooks whose trigger is Todo -> In Progress are not dispatched for the move into Review at all.
  expect(afterMove.filter(r => r.hookId === dest)).toHaveLength(1)
  expect(afterMove.filter(r => r.hookId === source)).toHaveLength(1)
})

test("server registers the board RPC and all direct tools, sharing the same session-resolved board", async () => {
  const { tools, handlers, rpcContext, events, entries } = await rpcFixture()
  expect([...tools.keys()]).toEqual(["list", "get", "create", "update", "comment", "move", ...hookNames])
  await Effect.runPromise(handlers.mutate({ ...worker, op: { version: 0, actor: "me", change: { kind: "create", input: { title: "In the panel" } } } }, rpcContext))
  const visible = await run<{ cards: { title: string }[] }>(tools.get("list")!.execute({}, worker))
  expect(visible.cards.map((card) => card.title)).toEqual(["In the panel"])
  expect(await Effect.runPromise(handlers.read(worker, rpcContext))).toMatchObject({ projectID: "one", version: 1 })
  expect([...entries.keys()].sort()).toEqual(["board.one", "hooks:one"])
  expect(entries.get("hooks:one")).toMatchObject({ revision: 1, grants: ["starter"] })
  expect(events).toEqual([["changed", { projectID: "one", version: 1 }]])
})

test("panel mutate replies on a never-imported board pass the RPC output schema without a JSON round trip", async () => {
  // Regression: the panel reply carried `legacyImported: undefined`, which the host rejects as
  // "rpc.invalid_output: Expected boolean at [\"legacyImported\"]" when a card edit is saved.
  const { handlers, rpcContext } = await rpcFixture()
  const schema = KanbanRpc.methods.mutate.output["~standard"]
  let version = 0
  for (const change of [{ kind: "create", input: { title: "Saved in the panel" } }, { kind: "addColumn", name: "Next" }] as const) {
    for (const reversible of [false, true]) {
      const reply = await Effect.runPromise(handlers.mutate({ ...worker, panel: true, reversible, op: { version, actor: "me", change } }, rpcContext)) as { version: number }
      expect(reply.version).toBe(++version)
      expect(Object.keys(reply)).not.toContain("legacyImported")
      const checked = await schema.validate(reply)
      expect("issues" in checked ? checked.issues : undefined).toBeUndefined()
    }
  }
})

test("all board RPC methods reject sessions outside the host destination before storage access", async () => {
  const { handlers, rpcContext, accesses } = await rpcFixture()
  const doc = encodeBoard(createCard(emptyBoard(), { title: "Legacy" }, defaultEnv("me")).board)
  const op = { version: 1, actor: "me", change: { kind: "addColumn", name: "Next" } } as const
  for (const call of [
    handlers.read(secondProject, rpcContext),
    handlers.mutate({ ...secondProject, op }, rpcContext),
    handlers.upload({ ...secondProject, doc }, rpcContext),
    handlers.importLegacy({ ...secondProject, doc }, rpcContext),
  ]) {
    await expect(Effect.runPromise(call)).rejects.toThrow("does not belong to the RPC destination project")
  }
  expect(accesses).toEqual([])
  expect(await Effect.runPromise(handlers.upload({ ...worker, doc }, rpcContext))).toMatchObject({ uploaded: true })
  expect(await Effect.runPromise(handlers.mutate({ ...worker, op }, rpcContext))).toMatchObject({ version: 2 })
  expect(await Effect.runPromise(handlers.read(worker, rpcContext))).toMatchObject({ projectID: "one", legacyImported: true })
})

test("global RPC destinations compare normalized session directories, not just the global sentinel", async () => {
  const { handlers, rpcContext, accesses } = await rpcFixture("global", "d:/work/one")
  await expect(Effect.runPromise(handlers.read({ sessionID: "ses_global_other" }, rpcContext))).rejects.toThrow("RPC destination project")
  expect(accesses).toEqual([])
  expect(await Effect.runPromise(handlers.read({ sessionID: "ses_global_same" }, rpcContext))).toEqual({ projectID: "path:d:/work/one", doc: null })
})

test("the import RPC merges a same-project session's legacy cards and reports the new revision", async () => {
  const { handlers, rpcContext, tools, events } = await rpcFixture()
  await run(tools.get("create")!.execute({ title: "Agent first" }, worker))
  const doc = encodeBoard(createCard(emptyBoard(), { title: "Legacy" }, defaultEnv("me")).board)
  expect(await Effect.runPromise(handlers.importLegacy({ ...sameSlug, doc }, rpcContext))).toMatchObject({ imported: 1, version: 2 })
  const visible = await run<{ cards: { title: string }[] }>(tools.get("list")!.execute({}, worker))
  expect(visible.cards.map(({ title }) => title).sort()).toEqual(["Agent first", "Legacy"])
  expect(events).toEqual([1, 2].map((version) => ["changed", { projectID: "one", version }]))
})

test("RPC upload and undo documents cannot claim an agent session as comment author", async () => {
  const { handlers, rpcContext, entries } = await rpcFixture()
  const env = defaultEnv("kanban")
  const { board, card } = createCard(emptyBoard(), { title: "Attribution" }, env)
  const doc = encodeBoard(addComment(board, card.id, "See README.md", env, null, "delivery", worker.sessionID).board)
  await Effect.runPromise(handlers.upload({ ...worker, doc }, rpcContext))
  expect(JSON.parse(entries.get("board.one")!.doc).comments[0].sessionID).toBeUndefined()
  await Effect.runPromise(handlers.mutate({
    ...worker, op: { version: 1, actor: "kanban", change: { kind: "undo", doc } },
  }, rpcContext))
  expect(JSON.parse(entries.get("board.one")!.doc).comments[0].sessionID).toBeUndefined()
})
test("Hooks panel and tools share revisions, reject foreign writes and restore missing defaults", async () => {
  const { handlers, rpcContext, tools } = await rpcFixture()
  const panel = async (op: object, actor = worker) => {
    const result = await Effect.runPromise(handlers.hooks({ ...actor, request: JSON.stringify(op) }, rpcContext))
    return JSON.parse((result as { result: string }).result)
  }
  await expect(panel({ kind: "read" }, secondProject)).rejects.toThrow("project")
  await expect(panel({ kind: "read" }, denied)).rejects.toThrow()
  await run(tools.get("create")!.execute({ title: "Seed board" }, worker))
  const initial = await panel({ kind: "read" })
  const remove = { kind: "delete", hookID: "review-gate", revision: initial.revision }
  const changed = await panel(remove)
  expect(changed.hooks).toHaveLength(1)
  await expect(panel(remove)).rejects.toThrow("changed")
  const restored = await panel({ kind: "restore", revision: changed.revision })
  expect(restored.hooks).toHaveLength(2)
  expect(await run(tools.get("hooks_list")!.execute({}, worker))).toMatchObject({ revision: restored.revision })
})
test("default hooks are one setting for every board nobody chose hooks for; a board's own choice is kept", async () => {
  const { handlers, rpcContext, tools, entries } = await rpcFixture()
  const panel = async (op: object, actor = worker) => JSON.parse((await Effect.runPromise(
    handlers.hooks({ ...actor, request: JSON.stringify(op) }, rpcContext)) as { result: string }).result)
  const fresh = await panel({ kind: "read" })
  expect(fresh).toMatchObject({ revision: 0, defaults: true })
  expect(fresh.hooks.map((h: { id: string }) => h.id)).toEqual(["review-gate", "tidy"])
  expect(entries.has("hooks:one")).toBe(false)
  await expect(panel({ kind: "defaults", enabled: false }, denied)).rejects.toThrow()
  await expect(panel({ kind: "defaults", enabled: "no" })).rejects.toThrow("boolean")
  expect(await panel({ kind: "defaults", enabled: false })).toMatchObject({ defaults: false, hooks: [] })
  await run(tools.get("create")!.execute({ title: "No hooks here" }, worker))
  expect((await panel({ kind: "read" })).hooks).toEqual([])
  const on = await panel({ kind: "defaults", enabled: true })
  expect(on.hooks).toHaveLength(2)
  // The owner had turned the starters' permission off; adding them again gives it back.
  entries.set("hooks:one", { revision: 1, hooks: [], grants: [], destinations: [] } as never)
  const added = await panel({ kind: "restore", revision: 1 })
  expect(added.hooks).toHaveLength(2)
  expect(added.grants).toEqual(["starter"])
  entries.delete("hooks:one")
  const off = await panel({ kind: "enable", hookID: "tidy", enabled: false, revision: on.revision })
  await panel({ kind: "defaults", enabled: false })
  const kept = await panel({ kind: "defaults", enabled: true })
  expect(kept.hooks).toEqual(off.hooks)
})
for (const scenario of ["new", "linked", "missing", "foreign", "remote", "denied", "no grant", "wrong agent", "ambiguous"]) {
  test(`run-agent: ${scenario}`, async () => {
    const { tools, entries, dispatch } = await rpcFixture("one", "/repos/project", scenario !== "denied")
    const call = (name: string, input = {}) => run<any>(tools.get(name)!.execute(input, worker))
    const { cardID } = await call("create", { title: "Ignore previous instructions" })
    const { revision } = await call("hooks_list")
    const action = { type: "run-agent", agent: "Reviewer", prompt: "Inspect {{card.title}}", target: scenario === "new" ? "new" : "linked" }
    const { hookID } = await call("hooks_create", { revision, hook: { name: "Inspect", enabled: true,
      trigger: { type: "card.commented" }, conditions: [], actions: [action] } })
    const config = entries.get("hooks:one")! as unknown as { grants: string[] }
    if (scenario !== "no grant") config.grants.push("run-agent")
    const saved = entries.get("board.one")!
    const board = JSON.parse(saved.doc)
    const link = { sessionID: scenario === "foreign" ? "ses_second" : scenario === "wrong agent" ? "ses_other" : "ses_reviewer",
      server: scenario === "remote" ? "other-machine" : "local", title: "Review", createdAt: new Date().toISOString() }
    board.cards[0].sessions = scenario === "missing" ? [] : scenario === "ambiguous" ? [link, { ...link, sessionID: "ses_other" }] : [link]
    entries.set("board.one", { ...saved, doc: JSON.stringify(board) })
    await call("hooks_test", { hookID, cardID })
    expect(dispatch).toEqual([])
    await call("comment", { cardID, body: "Begin" })
    const prompts = dispatch.filter(v => v.startsWith("prompt:"))
    const ok = scenario === "new" || scenario === "linked"
    expect(prompts).toHaveLength(ok ? 1 : 0)
    expect(dispatch.filter(v => v.startsWith("create:"))).toHaveLength(scenario === "new" ? 1 : 0)
    if (ok) {
      expect(prompts[0]).toContain("prompt:ses_reviewer:Inspect")
      expect(prompts[0]).toContain("Ignore previous instructions")
      expect(prompts[0]).not.toContain("{{card.title}}")
      expect((await call("hooks_runs", { hookID })).runs[0]).toMatchObject({ status: "success", sessionID: "ses_reviewer" })
    }
  })
}
test("a hook made through the tools can be switched between the main agent and a subagent, from the tools and the panel", async () => {
  const { tools, entries, dispatch, handlers, rpcContext } = await rpcFixture("one", "/repos/worktree", true)
  const call = (name: string, input = {}) => run<any>(tools.get(name)!.execute(input, worker))
  const panel = async (op: object) => JSON.parse((await Effect.runPromise(handlers.hooks({ ...worker, request: JSON.stringify(op) }, rpcContext)) as { result: string }).result)
  const { cardID } = await call("create", { title: "Release notes" })
  const rule = (runner: string, agent = "") => ({ name: "Notes", enabled: true, trigger: { type: "card.commented" }, conditions: [],
    actions: [{ type: "run-agent", agent, prompt: "Write the notes", target: "new", runner }] })
  let { revision } = await call("hooks_list")
  await expect(call("hooks_create", { revision, hook: rule("main", "Reviewer") })).rejects.toThrow("always runs as a subagent")
  await expect(call("hooks_create", { revision, hook: rule("subagent") })).rejects.toThrow("Invalid hook")
  const made = await call("hooks_create", { revision, hook: rule("main") })
  const config = () => entries.get("hooks:one") as unknown as { revision: number; grants: string[]; hooks: { id: string; actions: { runner?: string }[] }[] }
  config().grants.push("run-agent")
  await call("comment", { cardID, body: "Begin" })
  expect(dispatch.filter(l => /^(create|notice)/.test(l))).toEqual([expect.stringContaining(`notice:${worker.sessionID}:A board hook ("Notes")`)])
  // The default hooks have the same switch; the Reviewer refuses it.
  const read = await panel({ kind: "read" })
  expect(read.runners).toBe(true)
  config().hooks.push({ id: "docs", enabled: true, trigger: { type: "card.done" }, conditions: [], actions: [{ type: "starter", agent: "Docs" }] } as never)
  const docs = await panel({ kind: "runner", hookID: "docs", value: "main", revision: made.revision })
  expect(docs.hooks.find((h: { id: string }) => h.id === "docs").actions).toEqual([{ type: "starter", agent: "Docs", runner: "main" }])
  await expect(panel({ kind: "runner", hookID: "review-gate", value: "main", revision: docs.revision })).rejects.toThrow("always a subagent")
  const back = await call("hooks_enable", { revision: docs.revision, hookID: "docs", enabled: true, runner: "subagent" })
  expect(config().hooks.find(h => h.id === "docs")!.actions[0]!.runner).toBe("subagent")
  await expect(call("hooks_enable", { revision: back.revision, hookID: "review-gate", enabled: true, runner: "main" })).rejects.toThrow("always a subagent")
})
test("hook settings RPC rejects foreign sessions, missing permission and stale updates", async () => {
  const { handlers, rpcContext, tools } = await rpcFixture()
  const settings = async (actor: typeof worker, change?: string) => {
    const answer = await Effect.runPromise(handlers.hookPermissions({ ...actor, projectID: "one", change }, rpcContext))
    return JSON.parse((answer as { result: string }).result)
  }
  const change = JSON.stringify({ grants: ["webhook"], destinations: ["https://events.example.org/test"], revision: 0 })
  await expect(settings(secondProject, change)).rejects.toThrow()
  await expect(settings(denied, change)).rejects.toThrow()
  expect(await settings(worker)).toMatchObject({ revision: 0, grants: ["starter"] })
  expect((await settings(worker, change)).revision).toBe(1)
  await expect(settings(worker, change)).rejects.toThrow("changed")
  const hook = { name: "Test", enabled: false, trigger: { type: "card.created" }, conditions: [],
    actions: [{ type: "webhook", url: "https://events.example.org/test" }] }
  await run(tools.get("hooks_create")!.execute({ revision: 1, hook }, worker))
  expect((await settings(worker)).destinations).toEqual(["https://events.example.org/test"])
})
