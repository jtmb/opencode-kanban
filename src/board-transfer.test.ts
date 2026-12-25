// Card 31: board export and import. Synthetic boards only.
import { expect, test } from "bun:test"
import { addColumn, addComment, addFieldDef, addLink, createCard } from "./board"
import { applyImport, BOARD_FILE_FORMAT, BOARD_FILE_MAX_BYTES, exportBoard, exportFileName, parseBoardFile, previewImport, previewText, remapSessions, utf8ByteLength } from "./board-transfer"
import { type Board, emptyBoard, encodeBoard } from "./model"
import { serverBoard } from "./server-board"
import type { StoredBoard } from "./server-store"
import { testEnv } from "./testkit"

function richBoard(): Board {
  const env = testEnv("alex")
  let board = addColumn(emptyBoard(), "Blocked", 2)
  board = addFieldDef(board, { name: "Release", type: "date" }, env)
  const epic = createCard(board, { title: "Epic", issueType: "epic", priority: "high", description: "Long **markdown**" }, env)
  const child = createCard(epic.board, { title: "Subtask", issueType: "subtask", parentId: epic.card.id, assignee: "sam" }, env)
  board = addComment(child.board, epic.card.id, "A delivery note", env).board
  board = addLink(board, epic.card.id, child.card.id, "blocks", env)
  return board
}
const now = new Date("2026-12-17T12:00:00Z")

test("export then import into an empty board is lossless", () => {
  const board = richBoard()
  const parsed = parseBoardFile(exportBoard(board, { label: "Veyra Opencode", now }))
  expect(parsed.ok).toBe(true)
  if (!parsed.ok) return
  expect(parsed.label).toBe("Veyra Opencode")
  expect(parsed.exportedAt).toBe(now.toISOString())
  expect(parsed.board).toEqual(board)
  expect(applyImport(emptyBoard(), parsed.board, "replace")).toEqual(board)
  // Merging into an empty board brings every card, comment, link and activity entry as well.
  const merged = applyImport(emptyBoard(), parsed.board, "merge")
  expect(merged.cards).toEqual(board.cards)
  expect(merged.comments).toEqual(board.comments)
  expect(merged.links).toEqual(board.links)
  expect(merged.activity).toEqual(board.activity)
  expect(merged.customFieldDefs).toEqual(board.customFieldDefs)
  expect(merged.columns.map((c) => c.id)).toEqual(board.columns.map((c) => c.id))
})

test("the file names the format and version, and a safe file name", () => {
  const file = JSON.parse(exportBoard(emptyBoard(), { now }))
  expect(file.format).toBe(BOARD_FILE_FORMAT)
  expect(file.version).toBe(1)
  expect(exportFileName("DESKTOP-owner-name · Veyra Opencode", now)).toBe("kanban-desktop-owner-name-veyra-opencode-2026-12-17.json")
  expect(exportFileName(undefined, now)).toBe("kanban-board-2026-12-17.json")
  expect(exportFileName("../../etc/passwd", now)).toBe("kanban-etc-passwd-2026-12-17.json")
})

test("untrusted files are refused with a plain reason, never thrown", () => {
  const bad = (text: string) => { const r = parseBoardFile(text); return r.ok ? "ok" : r.error }
  expect(bad("")).toMatch(/empty/)
  expect(bad("{nope")).toMatch(/not valid JSON/)
  expect(bad("[]")).toMatch(/not a Kanban board export/)
  expect(bad(JSON.stringify({ format: "something-else", version: 1, board: {} }))).toMatch(/format is not veyra-kanban-board/)
  expect(bad(JSON.stringify({ format: BOARD_FILE_FORMAT, version: 2, board: {} }))).toMatch(/newer Kanban/)
  expect(bad(JSON.stringify({ format: BOARD_FILE_FORMAT, version: 1 }))).toMatch(/no board/)
  expect(bad(JSON.stringify({ format: BOARD_FILE_FORMAT, version: 1, board: { version: 99 } }))).toMatch(/newer Kanban/)
  expect(bad(" ".repeat(BOARD_FILE_MAX_BYTES + 1) + "{}")).toMatch(/larger than/)
})

test("prototype keys in a file are dropped and never reach an object's prototype", () => {
  const board = richBoard()
  const text = exportBoard(board, { now }).replace('"customFields": {}', '"customFields": {"__proto__": {"polluted": true}, "constructor": {"x": 1}, "ok": 1}')
  const parsed = parseBoardFile(text)
  expect(parsed.ok).toBe(true)
  if (!parsed.ok) return
  const fields = parsed.board.cards[0]!.customFields
  expect(Object.keys(fields)).toEqual(["ok"])
  expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  expect(Object.getPrototypeOf(fields)).toBe(Object.prototype)
})

test("merge keeps what is already here, adds the rest, and re-homes cards whose column or parent is missing", () => {
  const env = testEnv("here")
  const here = createCard(emptyBoard(), { title: "Mine" }, env)
  const incoming = richBoard()
  // A card in the file with the same ID as one here is kept as it is here.
  const clash = { ...incoming.cards[0]!, id: here.card.id, title: "From the file" }
  const orphan = { ...incoming.cards[1]!, id: "orphan", columnId: "gone", parentId: "missing-parent" }
  const file: Board = { ...incoming, columns: incoming.columns.filter((c) => c.id !== "gone"), cards: [...incoming.cards, clash, orphan] }
  const preview = previewImport(here.board, file)
  expect(preview.cards).toEqual({ add: 3, existing: 1 })
  expect(preview.replaceRemoves).toBe(0)
  const merged = applyImport(here.board, file, "merge")
  expect(merged.cards.find((c) => c.id === here.card.id)!.title).toBe("Mine")
  const placed = merged.cards.find((c) => c.id === "orphan")!
  expect(placed.columnId).toBe(merged.columns[0]!.id)
  expect(placed.parentId).toBeNull()
  expect(merged.columns.some((c) => c.name === "Blocked")).toBe(true)
  expect(previewText(preview, "merge")).toMatch(/Cards: 3 new, 1 already here/)
})

test("merge drops comments and links that point at cards which do not exist; replace counts removals", () => {
  const incoming = richBoard()
  const file: Board = {
    ...incoming,
    comments: [...incoming.comments, { ...incoming.comments[0]!, id: "c-orphan", cardId: "nowhere" }],
    links: [...incoming.links, { ...incoming.links[0]!, id: "l-orphan", linkedId: "nowhere" }],
  }
  const merged = applyImport(emptyBoard(), file, "merge")
  expect(merged.comments.map((c) => c.id)).not.toContain("c-orphan")
  expect(merged.links.map((l) => l.id)).not.toContain("l-orphan")
  const here = createCard(emptyBoard(), { title: "Only here" }, testEnv("x")).board
  const preview = previewImport(here, incoming)
  expect(preview.replaceRemoves).toBe(1)
  expect(previewText(preview, "replace")).toMatch(/1 card on this board is not in the file and will be removed/)
})

test("the server applies an import as one ordinary edit, and the merged board is what it stores", async () => {
  const entries = new Map<string, StoredBoard>()
  const store = { get: async (key: string) => entries.get(key), set: async (key: string, value: StoredBoard) => { entries.set(key, value) } }
  const events: unknown[] = []
  const api = serverBoard(store, async (event) => { events.push(event) })
  const identity = { projectID: "p", actor: "alex" }
  const first = await api.mutate(identity, { kind: "create", input: { title: "Existing" } }, 0)
  const next = applyImport((await api.get("p")), richBoard(), "merge")
  const saved = await api.mutate(identity, { kind: "import", doc: encodeBoard(next) }, first.version)
  expect(saved.version).toBe(first.version + 1)
  const board = await api.get("p")
  expect(board.cards.map((c) => c.title).sort()).toEqual(["Epic", "Existing", "Subtask"])
  expect(events.length).toBe(2)
  // A stale version is refused, so an import never overwrites a newer edit.
  await expect(api.mutate(identity, { kind: "import", doc: encodeBoard(next) }, first.version)).rejects.toThrow()
})

test("utf8ByteLength matches TextEncoder without needing it (the 2.6 GUI sandbox has none)", () => {
  for (const text of ["", "plain ascii", "café ü", "中文 board", "emoji 🎉 pair", "lone \ud800 high", "lone \udc00 low", "end \ud83d"]) {
    expect(utf8ByteLength(text)).toBe(new TextEncoder().encode(text).length)
  }
})

// Swarm card 06.5: a project move exports the board on one server and imports it on another.
function linkedBoard(): Board {
  const board = richBoard()
  board.cards[0]!.sessions = [
    { sessionID: "ses_moved", server: "laptop", title: "Plan the sale", createdAt: "2026-12-18T00:00:00Z" },
    { sessionID: "ses_other", server: "laptop", title: "Another project's chat", createdAt: "2026-12-18T00:00:00Z" },
  ]
  board.comments[0]!.sessionID = "ses_moved"
  return board
}
const memoryStore = () => {
  const entries = new Map<string, StoredBoard>()
  return { entries, store: { get: async (key: string) => entries.get(key), set: async (key: string, value: StoredBoard) => { entries.set(key, value) } } }
}

test("06.5: remapSessions rewrites moved chats' links (ID and server) and comment authors, and nothing else", () => {
  const board = linkedBoard()
  const { board: next, links, comments } = remapSessions(board, { sessionMap: { ses_moved: "ses_new" }, server: "studio" })
  expect(next.cards[0]!.sessions.map((s) => [s.sessionID, s.server])).toEqual([["ses_new", "studio"], ["ses_other", "laptop"]])
  expect(next.comments[0]!.sessionID).toBe("ses_new")
  expect([links, comments]).toEqual([1, 1])
  expect(board.cards[0]!.sessions[0]!.sessionID).toBe("ses_moved") // the input is not changed
})

test("06.5: export then import into an empty board round-trips, with the map applied and authors kept only for chats that exist", async () => {
  const source = memoryStore(), target = memoryStore()
  const from = serverBoard(source.store, async () => {}), to = serverBoard(target.store, async () => {})
  const board = linkedBoard()
  // Seed the source with its chat references intact (an ordinary import edit drops comment authors on purpose).
  const seeded = await from.moveImport("src", { doc: exportBoard(board, { now }), actor: "alex", exists: async () => true })
  expect(seeded.status === "imported" && seeded.version).toBe(1)
  expect(await from.get("src")).toEqual(board)
  const out = await from.moveExport("src", "acme-web")
  expect(out.cards).toBe(board.cards.length)
  const exists = async (id: string) => id === "ses_new"
  const result = await to.moveImport("dst", { doc: out.doc, remap: { sessionMap: { ses_moved: "ses_new" }, server: "studio" }, actor: "project move", exists })
  expect(result.status).toBe("imported")
  const after = await to.get("dst")
  // Equal to the source board except the remapped references.
  const expected = remapSessions((await from.get("src")), { sessionMap: { ses_moved: "ses_new" }, server: "studio" }).board
  expect(after).toEqual(expected)
  if (result.status !== "imported") return
  expect([result.remappedLinks, result.remappedComments, result.unattributed]).toEqual([1, 1, 0])
  // A comment author whose session is not on this server is not kept.
  const other = memoryStore()
  const lone = await serverBoard(other.store, async () => {}).moveImport("dst", { doc: out.doc, actor: "project move", exists: async () => false })
  expect(lone.status === "imported" && lone.unattributed).toBe(1)
})

test("06.5: a board with cards is never replaced without a choice; a choice applies; a stale version is refused", async () => {
  const target = memoryStore()
  const to = serverBoard(target.store, async () => {})
  const mine = await to.mutate({ projectID: "dst", actor: "sam" }, { kind: "create", input: { title: "Already here" } }, 0)
  const doc = exportBoard(richBoard(), { now })
  const asked = await to.moveImport("dst", { doc, actor: "project move", exists: async () => true })
  expect(asked).toEqual({ status: "choose", projectID: "dst", version: mine.version, existingCards: 1 })
  expect((await to.get("dst")).cards.map((c) => c.title)).toEqual(["Already here"]) // nothing written
  await expect(to.moveImport("dst", { doc, mode: "merge", expectedVersion: mine.version + 5, actor: "project move", exists: async () => true })).rejects.toThrow()
  const merged = await to.moveImport("dst", { doc, mode: "merge", expectedVersion: mine.version, actor: "project move", exists: async () => true })
  expect(merged.status === "imported" && merged.cards).toBe(3)
  await expect(to.moveImport("dst", { doc, mode: "replace", actor: "project move", exists: async () => true })).rejects.toThrow()
  if (merged.status !== "imported") throw new Error("Expected a successful merge")
  const replaced = await to.moveImport("dst", { doc, mode: "replace", expectedVersion: merged.version, actor: "project move", exists: async () => true })
  expect(replaced.status === "imported" && replaced.cards).toBe(2)
  await expect(to.moveImport("dst", { doc: "{nope", mode: "replace", actor: "x", exists: async () => true })).rejects.toThrow(/not valid JSON/)
})
