import { expect, test } from "bun:test"
import { addComment, createCard, defaultEnv } from "./board"
import { openMigratedBoard, type BoardSnapshot } from "./board-client"
import { emptyBoard, encodeBoard } from "./model"
import { serverBoard, type BoardChanged } from "./server-board"
import { BoardConflict, read, write, type StoredBoard } from "./server-store"

const fixture = () => {
  const entries = new Map<string, StoredBoard>()
  const store = {
    get: async (key: string) => entries.get(key),
    set: async (key: string, value: StoredBoard) => { entries.set(key, value) },
  }
  const events: BoardChanged[] = []
  return { entries, store, events, api: serverBoard(store, async (event) => { events.push(event) }) }
}
const sample = (title: string) => createCard(emptyBoard(), { title }, defaultEnv("tester")).board

test("panel summaries omit history, keep counts and undo against the full server document", async () => {
  const { store, api } = fixture()
  const identity = { projectID: "a", actor: "tester" }
  const base = sample("First")
  const id = base.cards[0]!.id
  const board = addComment(base, id, "not in summary", defaultEnv("tester")).board
  await write(store, "a", board, 0)
  const first = await api.read("a", true)
  expect(first).toMatchObject({ commentCounts: JSON.stringify([[id, 1]]) })
  expect(JSON.parse(first.doc!)).toMatchObject({ comments: [], activity: [] })
  expect(await api.read("a", true, 1)).toEqual({ projectID: "a", doc: null })
  expect(JSON.parse((await api.read("a", true, undefined, id)).doc!).comments).toEqual(board.comments)
  expect(JSON.parse((await api.read("a", true, undefined, "other")).doc!).comments).toEqual([])
  const saved = await api.mutate(identity, { kind: "delete", id }, 1, true, true)
  if (!("token" in saved) || !saved.token) throw Error("No undo token")
  const change = { kind: "undo" as const, doc: saved.token }
  await expect(api.mutate({ ...identity, actor: "other" }, change, 2, true)).rejects.toBeInstanceOf(BoardConflict)
  await api.mutate(identity, change, 2, true)
  expect(JSON.parse((await api.read("a")).doc!).comments).toEqual(board.comments)
  await expect(api.mutate(identity, change, 3, true)).rejects.toBeInstanceOf(BoardConflict)
})

test("server storage round-trips independently per project with an optimistic revision", async () => {
  const { store, entries } = fixture()
  const a = sample("First project")
  const b = sample("Second project")
  expect(await read(store, "a")).toBeUndefined()
  expect(await write(store, "a", a, 0)).toEqual({ doc: encodeBoard(a), version: 1 })
  expect(await read(store, "b")).toBeUndefined()
  await write(store, "b", b, 0)
  expect([...entries.keys()]).toEqual(["board.a", "board.b"])
  expect((await read(store, "a"))?.board).toEqual(a)
  expect((await read(store, "b"))?.board).toEqual(b)
  expect((await write(store, "a", a, 1)).version).toBe(2)
  await expect(write(store, "a", b, 1)).rejects.toBeInstanceOf(BoardConflict)
  expect((await read(store, "a"))?.board).toEqual(a)
})

test("ten agent edits at the same moment all land; none is told to try again", async () => {
  const { api } = fixture()
  const identity = { projectID: "a", actor: "tester" }
  const titles = Array.from({ length: 10 }, (_, index) => `Card ${index}`)
  await Promise.all(titles.map((title) => api.edit(identity, (board) => {
    const next = createCard(board, { title }, defaultEnv("tester"))
    return { board: next.board, result: title }
  })))
  expect((await api.get("a")).cards.map((card) => card.title).sort()).toEqual(titles)
})

test("two competing initial writes cannot overwrite each other", async () => {
  const { store } = fixture()
  const results = await Promise.allSettled([write(store, "a", sample("first"), 0), write(store, "a", sample("second"), 0)])
  expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"])
  expect((await read(store, "a"))?.board.cards[0]?.title).toBe("first")
})

test("first panel open uploads the local board once, leaves it untouched and never reopens it on replay", async () => {
  const { api, events } = fixture()
  const localDoc = encodeBoard(sample("Old card"))
  let localReads = 0
  let uploads = 0
  const client = {
    read: ({ sessionID }: { sessionID: string }): Promise<BoardSnapshot> => api.read(sessionID),
    upload: ({ sessionID, doc }: { sessionID: string; doc: string }) => { uploads++; return api.upload(sessionID, doc) },
    importLegacy: () => { throw new Error("unexpected merge") },
  }
  const open = () => openMigratedBoard(client, "a", async () => { localReads++; return localDoc })
  const first = await open()
  expect(first).toEqual({ projectID: "a", doc: localDoc, version: 1, legacyImported: true })
  expect(await open()).toEqual(first)
  expect(localReads).toBe(1)
  expect(uploads).toBe(1)
  expect((await api.get("a")).cards.map((card) => card.title)).toEqual(["Old card"])
  expect(events).toEqual([{ projectID: "a", version: 1 }])
  expect(await api.upload("a", encodeBoard(sample("Late copy")))).toEqual({ uploaded: false, doc: localDoc, version: 1, legacyImported: true })
  await expect(api.importLegacy("a", localDoc)).rejects.toThrow("already been imported")
  expect(events).toHaveLength(1)
})

test("an agent board merges only new legacy card IDs and maps columns without touching existing cards", async () => {
  const { api, events, entries } = fixture()
  const identity = { projectID: "a", actor: "agent" }
  const agent = sample("Agent card")
  agent.columns.reverse() // Done first: an orphan must still go to a non-done column.
  await api.edit(identity, () => ({ board: agent, result: undefined }))
  const legacy = sample("Legacy card")
  const base = legacy.cards[0]!
  legacy.columns.push(
    { id: "old-review", name: " review ", done: false, wipLimit: null },
    { id: "custom", name: "Legacy lane", done: false, wipLimit: null },
    { id: "unused", name: "Unused lane", done: false, wipLimit: null },
  )
  legacy.columns.find(({ id }) => id === "todo")!.name = "Different title"
  legacy.cards.push(
    { ...agent.cards[0]!, title: "Must not overwrite", columnId: "unused" },
    { ...base, id: "by-name", columnId: "old-review" },
    { ...base, id: "by-append", columnId: "custom" },
    { ...base, id: "by-fallback", columnId: "missing" },
    { ...base, id: "by-name", title: "Duplicate legacy ID", columnId: "unused" },
  )
  const local = encodeBoard(legacy)
  expect((await api.read("a"))).toMatchObject({ legacyImported: false, version: 1 })
  const merged = await api.importLegacy("a", local)
  expect(merged).toEqual({ imported: 4, doc: entries.get("board.a")!.doc, version: 2 })
  const board = await api.get("a")
  expect(board.cards.map(({ id, columnId }) => [id, columnId])).toEqual([
    [agent.cards[0]!.id, "todo"], [base.id, "todo"], ["by-name", "review"], ["by-append", "custom"], ["by-fallback", "review"],
  ])
  expect(board.cards[0]).toEqual(agent.cards[0]!)
  expect(board.columns).toEqual([...agent.columns, legacy.columns.find(({ id }) => id === "custom")!])
  expect(board.activity).toEqual(agent.activity)
  await api.mutate(identity, { kind: "update", id: base.id, patch: { title: "Renamed" } }, 2)
  await expect(api.importLegacy("a", local)).rejects.toThrow("already been imported")
  expect(entries.get("board.a")).toMatchObject({ legacyImported: true, version: 3 })
  expect(events).toEqual([1, 2, 3].map((version) => ({ projectID: "a", version })))
})

test("agent first write racing the initial panel upload still merges on the same open", async () => {
  const { api, events } = fixture()
  const local = encodeBoard(sample("Legacy card"))
  let localReads = 0
  let imports = 0
  const client = {
    read: ({ sessionID }: { sessionID: string }) => api.read(sessionID),
    upload: ({ sessionID, doc }: { sessionID: string; doc: string }) => api.upload(sessionID, doc),
    importLegacy: ({ sessionID, doc }: { sessionID: string; doc: string }) => { imports++; return api.importLegacy(sessionID, doc) },
  }
  const open = () => openMigratedBoard(client, "a", async () => {
    localReads++
    await api.edit({ projectID: "a", actor: "agent" }, () => ({ board: sample("Agent card"), result: undefined }))
    return local
  })
  const first = await open()
  expect(first).toMatchObject({ legacyImported: true, version: 2 })
  expect(await open()).toEqual(first)
  expect(localReads).toBe(1)
  expect(imports).toBe(1)
  expect((await api.get("a")).cards.map(({ title }) => title)).toEqual(["Agent card", "Legacy card"])
  expect(events).toEqual([1, 2].map((version) => ({ projectID: "a", version })))
})

test("panel operations emit a revision event; stale versions are refused without a write or event", async () => {
  const { api, events } = fixture()
  const identity = { projectID: "a", actor: "panel user" }
  const created = await api.mutate(identity, { kind: "create", input: { title: "Panel edit" } }, 0)
  expect(created.version).toBe(1)
  const card = (await api.get("a")).cards[0]!
  await api.mutate(identity, { kind: "update", id: card.id, patch: { title: "Saved" } }, 1)
  await expect(api.mutate(identity, { kind: "delete", id: card.id }, 1)).rejects.toBeInstanceOf(BoardConflict)
  expect((await api.get("a")).cards[0]?.title).toBe("Saved")
  expect(events).toEqual([{ projectID: "a", version: 1 }, { projectID: "a", version: 2 }])
})
