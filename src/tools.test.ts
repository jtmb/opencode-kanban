import { Buffer } from "node:buffer"
import { expect, test } from "bun:test"
import { Tool } from "@opencode/plugin/effect"
import { Effect, Schema as S } from "effect"
import { addComment, createCard, defaultEnv, editComment } from "./board"
import plugin from "./index"
import type { PanelOp } from "./board-ops"
import { emptyBoard, encodeBoard } from "./model"
import { boardIdentity, authorSlug, serverBoard, type BoardChanged } from "./server-board"
import { applyRemote, read, setConfig, type ServerStore, type StoredBoard } from "./server-store"
import { bindingKey, type SyncConfig } from "./sync/config"
import { projectBoard } from "./sync/projection"
import { boardTools, hasDeliveryReference, type SessionID } from "./tools"

const worker = { sessionID: "ses_worker" as SessionID }
const other = { sessionID: "ses_other" as SessionID }
const sameSlug = { sessionID: "ses_same_slug" as SessionID }
const secondProject = { sessionID: "ses_second" as SessionID }
const denied = { sessionID: "ses_denied" as SessionID }

function fixture() {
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
  }
  const [list, get, create, update, comment, move] = boardTools(host, board)
  return { store, board, events, calls, list, get, create, update, comment, move }
}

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

async function rpcFixture(projectID = "one", directory = "/repos/project") {
  type Context = Parameters<typeof plugin.effect>[0]
  const entries = new Map<string, StoredBoard>()
  const rpcContext = { error: (_name: string, message: string) => new Error(message) }
  const events: unknown[] = []
  const accesses: unknown[] = []
  const tools = new Map<string, { name: string; execute: (input: {}, caller: typeof worker) => Effect.Effect<Result, Tool.Error> }>()
  type HandlerContext = typeof rpcContext
  type Handler<T> = (input: T, rpc: HandlerContext) => Effect.Effect<unknown, Error>
  let handlers!: {
    read: Handler<{ sessionID: string }>
    mutate: Handler<{ sessionID: string; op: { version: number; actor: string; change: PanelOp } }>
    upload: Handler<{ sessionID: string; doc: string }>
    importLegacy: Handler<{ sessionID: string; doc: string }>
  }
  const ctx = {
    options: { planning: false },
    location: { project: { id: projectID }, directory },
    session: { get: ({ sessionID }: { sessionID: string }) => Effect.succeed({
      projectID: sessionID.startsWith("ses_global_") ? "global" : sessionID === "ses_second" ? "two" : "one",
      title: "kanban | test", location: { directory:
        sessionID === "ses_global_same" ? "D:\\Work\\One\\" :
        sessionID === "ses_global_other" ? "D:\\Work\\Two\\" : "/repos/worktree",
      },
    }) },
    permission: { assert: () => Effect.void },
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
  await Effect.runPromise(Effect.scoped(plugin.effect(ctx)))
  return { handlers, rpcContext, tools, entries, events, accesses }
}

test("server registers the board RPC and all six direct tools, sharing the same session-resolved board", async () => {
  const { tools, handlers, rpcContext, events, entries } = await rpcFixture()
  expect([...tools.keys()]).toEqual(["list", "get", "create", "update", "comment", "move"])
  await Effect.runPromise(handlers.mutate({ ...worker, op: { version: 0, actor: "me", change: { kind: "create", input: { title: "In the panel" } } } }, rpcContext))
  const visible = await run<{ cards: { title: string }[] }>(tools.get("list")!.execute({}, worker))
  expect(visible.cards.map((card) => card.title)).toEqual(["In the panel"])
  expect(await Effect.runPromise(handlers.read(worker, rpcContext))).toMatchObject({ projectID: "one", version: 1 })
  expect([...entries.keys()]).toEqual(["board.one"])
  expect(events).toEqual([["changed", { projectID: "one", version: 1 }]])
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
