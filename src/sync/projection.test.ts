import { expect, test } from "bun:test"
import { addComment, addFieldDef, createCard, linkSession, moveCard, type Env } from "../board"
import { emptyBoard } from "../model"
import { safeConflict } from "./changes"
import { encodeRemote, validateRemote } from "./github"
import { cleanValue, equal, isCleanJson, projectBoard, safeText, stableStringify } from "./projection"

const env = (): Env => {
  let id = 0
  return { id: () => `entry-${++id}`, actor: "Author", now: () => "2026-11-27T00:00:00.000Z" }
}

test("direct screening agrees with the full clean-and-compare check on parsed JSON", () => {
  const accepts = (check: () => boolean) => {
    try { return check() } catch { return false }
  }
  for (const input of [
    emptyBoard().columns, [null, false, 1, "Résumé 📎", { title: "public" }],
    { nested: [{ "session-id": null }] }, { notifications: [] }, { body: "ses_local123" },
    { "/home/alex/private": 1 }, { body: "https://example.org/?next=%252Fhome%252Falex%252Ffile" },
    { payload: [{ note: `ghp_${"z".repeat(36)}` }] },
  ]) {
    const value = JSON.parse(JSON.stringify(input))
    expect(accepts(() => isCleanJson(value))).toBe(accepts(() => equal(value, cleanValue(value))))
  }
})

test("plain descriptions still screen sessions and scan literal and encoded path suffixes", () => {
  const prose = "Résumé — check results. ".repeat(256)
  expect(safeText(prose)).toBe(prose)
  const literal = "📎 /home/alex/project/a.md and https://example.org/home/alex?q=/home/alex/private#x"
  const expected = "📎 a.md and https://example.org/home/alex?q=[local path omitted]#x"
  expect(safeText(literal, "/home/alex/project")).toBe(expected)
  expect(safeText(literal + " 50%", "/home/alex/project")).toBe(expected + " 50%")
  expect(cleanValue(prose + "ses_local123")).toBe(prose + "[local session omitted]")
  for (const suffix of ["/home/alex/file", "C:\\Users\\alex\\file", "%252Fhome%252Falex%252Ffile"]) {
    expect(safeText(prose + suffix)).toBe(prose + "[local path omitted]")
  }
})

test("projection shares business data and activity, never shared-session, notification or proof fields", () => {
  const clock = env()
  let board = addFieldDef(emptyBoard(), { name: "Build", type: "text" }, clock)
  const field = board.customFieldDefs[0]!.id
  const created = createCard(board, {
    title: "Example", description: "check src/example.ts", assignee: "Assignee", estimateMinutes: 45, customFields: { [field]: "Fixture value" },
  }, clock)
  const id = created.card.id
  board = addComment(created.board, id, "proof.md", clock, null, "delivery", "PROOF_SENTINEL").board
  board = linkSession(board, id, { sessionID: "SESSION_SENTINEL", server: "ROUTE_SENTINEL", title: "TITLE_SENTINEL", createdAt: clock.now() }, clock)
  board.activity[0]!.payload.transcript = "TRANSCRIPT_SENTINEL"
  board.activity[0]!.payload.localDeliveryProof = "AUTH_SENTINEL"
  board.notifications = [{ id: "INBOX_SENTINEL", cardId: id, recipient: "Person", readAt: "READ_SENTINEL", at: clock.now(), kind: "assigned" }]
  Object.assign(board, { preferences: { anything: "PREF_SENTINEL" } })
  const result = projectBoard(board)
  expect(result.board.cards[0]).toMatchObject({
    description: "check src/example.ts", assignee: "Assignee", estimateMinutes: 45, remainingMinutes: 45, customFields: { [field]: "Fixture value" },
  })
  expect(result.board.comments[0]).toMatchObject({ body: "proof.md", author: "Author", kind: "delivery", parentId: null, editedAt: null })
  expect(result.board.activity.map((a) => a.type)).toEqual(["created", "commented"])
  expect(stableStringify(result)).not.toContain("_SENTINEL")
  expect(result.fingerprint).toMatch(/^[a-f0-9]{64}$/)
  expect(projectBoard({ ...board, activity: [...board.activity].reverse() }).fingerprint).toBe(result.fingerprint)
})

test("projection keeps the legacy shared move shape for mixed-version validators", () => {
  const clock = env()
  const created = createCard(emptyBoard(), { title: "Move history" }, clock)
  const moved = moveCard(created.board, created.card.id, "review", undefined, clock)
  const shared = projectBoard(moved).board
  const move = shared.activity.find((entry) => entry.type === "moved")!
  const sourceWithoutLocalNames = {
    ...moved,
    activity: moved.activity.map((entry) => entry.type === "moved"
      ? { ...entry, payload: { from: entry.payload.from, to: entry.payload.to } } : entry),
  }
  // The previous schema-2 projector allowlisted only these IDs; old validators compare this exact projection.
  expect(move.payload).toEqual({ from: "todo", to: "review" })
  expect(move.payload).not.toHaveProperty("fromName")
  expect(move.payload).not.toHaveProperty("toName")
  expect(shared).toEqual(projectBoard(sourceWithoutLocalNames).board)
  expect(validateRemote(encodeRemote("board-proof", shared, {}, [], clock.now()), { boardId: "board-proof" }))
    .toHaveProperty("value")
})

test("publication scrubs raw and encoded machine paths in URL queries but keeps ordinary text, routes and URLs", () => {
  const untouched = "Review AC/DC and read https://example.invalid/docs/page?search=one%20two&next=/docs/intro#part";
  const urls = "https://example.invalid/?file=/home/alex/private.txt&alt=%2fUsers%2Falex%2Fhidden.txt " +
    "https://example.invalid/?file=Q:/private.txt&alt=Q%3A%5Csecret.txt " +
    "https://example.invalid/?file=//server/share/secret.txt&alt=%2F%2Fserver%2Fshare%2Fsecret.txt " +
    "https://example.invalid/?file=/root/private.txt&alt=/mnt/d/private.txt " +
    "https://example.invalid/?file=%2Fwork%2Fcheckout%2Fspace%20dir%2Fproof.md";
  const omitted = "[local path omitted]"
  const expected = `https://example.invalid/?file=${omitted}&alt=${omitted} `.repeat(4) +
    "https://example.invalid/?file=space%20dir/proof.md"
  const { board } = createCard(emptyBoard(), { title: untouched, description: urls }, env())
  const projected = projectBoard(board, "/work/checkout").board.cards[0]!
  expect(projected.title).toBe(untouched)
  expect(projected.description).toBe(expected)
  expect(safeText(projected.description)).toBe(expected)
  // A public route is not this machine's home directory.
  expect(safeText("https://example.invalid/home/alex/file.txt?ordinary=yes")).toBe("https://example.invalid/home/alex/file.txt?ordinary=yes")
})

test("public routes stay intact while file, query, fragment and prose home paths are still scrubbed", () => {
  const omitted = "[local path omitted]"
  for (const route of ["https://example.com/home/index.html", "https://example.com/home/index.html?tab=board",
    "https://example.com/Users/alice/board#top", "https://example.com/mnt/c/work/index.html"]) {
    expect(safeText(route)).toBe(route)
  }
  const shared = createCard(emptyBoard(), { title: "https://example.com/home/index.html",
    description: "Read https://example.com/home/index.html before the review." }, env()).board
  const result = projectBoard(shared)
  expect(result.board.cards[0]).toMatchObject({ title: "https://example.com/home/index.html",
    description: "Read https://example.com/home/index.html before the review." })
  expect(result.rewrittenTexts).toBe(0)
  // Only file: URLs, query/fragment values and plain prose can hide a machine path.
  expect(safeText("https://example.com/?next=%2Fhome%2Falex%2Fsecret.md")).toBe(`https://example.com/?next=${omitted}`)
  expect(safeText("https://example.com/#file=/home/alex/secret.md")).toBe(`https://example.com/#file=${omitted}`)
  expect(safeText("file:///home/alex/secret.md")).toBe(omitted)
  expect(safeText("file:///home/alex/secret.md", "/home/alex")).toBe("secret.md")
  expect(safeText("Open /home/alex/secret.md now.")).toBe(`Open ${omitted} now.`)
})

test("conflict actor and reason use the same URL path scrub as board text", () => {
  const conflict = safeConflict({
    id: "conflict:replica-a:1", opId: "replica-a:1", entity: { kind: "card", id: "entry-1" },
    field: "title", kept: "First", attempted: "Second", createdAt: env().now(),
    actor: "Peer https://example.invalid/?file=%25%32%46Users%2FFixture%2Fprivate.txt",
    reason: "See https://example.invalid/?file=%25252Froot%25252Fprivate",
  })
  expect(conflict.actor).toBe("Peer https://example.invalid/?file=[local path omitted]")
  expect(conflict.reason).toBe("See https://example.invalid/?file=[local path omitted]")
})

test("encoded local paths are removed in place or made relative without changing normal encodings", () => {
  const omitted = "[local path omitted]"
  const link = "https://example.invalid/?file="
  for (const path of ["%2Froot%2Fprivate.txt", "%2Fhome%2Ffixture%2Fp.txt", "C%3A%5CUsers%5Cfixture%5Csecret",
    "%252Froot%252Fprivate", "%255C%255Cserver%255Cshare%255Csecret", "%2F%2572oot%2Fprivate%20notes.txt",
    "%252Fmnt%252Fc%252Fprivate.txt", "%2543%253A%255CUsers%255Calex%255Csecret",
    "%255C%255C%2573erver%255Cshare%255Csecret", "%25%32%46Users%2FFixture%2Fprivate",
    "%25252Fhome%25252Ffixture%25252Fprivate", "%2525252Froot%2525252Fprivate"]) {
    expect(safeText(`See ${path}.`)).toBe(`See ${omitted}.`)
    expect(safeText(`${link}${path}&next=/docs/intro`)).toBe(`${link}${omitted}&next=/docs/intro`)
  }
  expect(safeText(`${link}%252Fopt%252Fcheckout%252Fspace%2520dir%252Fproof.md`, "/opt/checkout"))
    .toBe(`${link}space%2520dir/proof.md`)
  const ordinary = "Review AC/DC and AC%2FDC; see https://example.invalid/users/alice and https://example.invalid/docs/AC%2FDC?q=one%2520two&next=/docs/intro#part"
  expect(safeText(ordinary)).toBe(ordinary)
})

test("mixed, double and triple encodings are screened in descriptions, array values and custom fields", () => {
  const clock = env()
  const base = addFieldDef(emptyBoard(), { name: "Fixture", type: "text" }, clock)
  const field = base.customFieldDefs[0]!.id
  const routes = "See https://example.invalid/users/alice and use AC%2FDC."
  const absolute = "%25%32%46home%252Ffixture%2Fcheckout%25252Fsrc%2Fproof.md"
  const edited = createCard(base, { title: routes, description: `Proof: ${absolute}.`,
    customFields: { [field]: "%25252FUsers%25252FFixture%25252Fprivate.md" },
  }, clock).board
  edited.customFieldDefs[0]!.options = [routes, "%252Froot%252Fprivate", absolute]
  const shared = projectBoard(edited, "/home/fixture/checkout").board
  expect(shared.cards[0]).toMatchObject({
    title: routes, description: "Proof: src/proof.md.", customFields: { [field]: "[local path omitted]" },
  })
  expect(shared.customFieldDefs[0]?.options).toEqual([routes, "[local path omitted]", "src/proof.md"])
  expect(cleanValue({ nested: [["%25252Froot%25252Fprivate", routes]] })).toEqual({ nested: [["[local path omitted]", routes]] })
})

test("portable checkout-relative paths, redacted quarantine, stable Windows, UNC and Linux handling", () => {
  const clock = env()
  const clean = createCard(emptyBoard(), {
    title: "Paths",
    description: "See `Q:\\Workspace\\Repo\\space dir\\proof.md` and Q:\\Workspace\\Repository\\foreign.md; " +
      "file:///Q:/Workspace/Repo/a.md https://public.invalid/a/b /mnt/q/Workspace/Repo/readme.md /root/private.txt",
  }, clock)
  // Deliberately fabricated known-format token, never print it.
  const synthetic = "ghp_" + "z".repeat(36)
  const bad = addComment(clean.board, clean.card.id, synthetic, clock)
  const result = projectBoard(bad.board, "q:\\workspace\\repo")
  expect(result.board.cards[0]?.description).toBe("See `space dir/proof.md` and [local path omitted]; " +
    "a.md https://public.invalid/a/b readme.md [local path omitted]")
  expect(result.board.comments).toEqual([])
  expect(result.quarantined.map((q) => q.reason)).toEqual(["excluded dependency", "suspected secret"])
  expect(JSON.stringify(result).includes(synthetic)).toBe(false)
  expect(bad.board.comments[0]?.body === synthetic).toBe(true)
  const descriptor = (description: string, root: string) =>
    projectBoard(createCard(emptyBoard(), { title: "Path", description }, env()).board, root).board.cards[0]?.description
  expect(descriptor("`/home/fixture/src/file.md` `/home/fixture/../elsewhere/file.md`", "/home/fixture")).toBe("`src/file.md` `[local path omitted]`")
  expect(descriptor("`\\\\machine\\share\\checkout\\src\\file.md` `\\\\other\\share\\secret.md`", "\\\\machine\\share\\checkout"))
    .toBe("`src/file.md` `[local path omitted]`")
})

test("Windows device paths are omitted from descriptions, custom fields, arrays and conflicts, and rejected on read", () => {
  const clock = env()
  const base = addFieldDef(emptyBoard(), { name: "Fixture", type: "text" }, clock)
  const field = base.customFieldDefs[0]!.id
  const ordinary = "Review AC/DC and https://example.invalid/users/alice?term=why%3F&next=/docs/intro"
  const omitted = "[local path omitted]"
  const encodeFour = (path: string) => Array.from({ length: 4 }).reduce<string>((s) => encodeURIComponent(s), path)
  const paths = [String.raw`\\?\C:\Users\Alice\work.txt`, String.raw`\\.\C:\Users\Alice\work.txt`,
    String.raw`\\?\UNC\host\share\work.txt`, String.raw`\/?/UNC\host/share\work.txt`,
    String.raw`\/.\pipe\local-only`, "%5c/%3f%5cC%3a/Users/Alice/work.txt"]
  const boardId = "fixture-board"
  for (const path of [...paths, encodeFour(paths[0]!), encodeURIComponent(paths[1]!), encodeFour(paths[2]!)]) {
    expect(safeText(`See ${path}; ${ordinary}`)).toBe(`See ${omitted}; ${ordinary}`)
    expect(safeText(`https://example.invalid/?next=${path}&page=2`)).toBe(`https://example.invalid/?next=${omitted}&page=2`)
    const board = createCard(base, { title: ordinary, description: path, customFields: { [field]: path } }, clock).board
    board.customFieldDefs[0]!.options = [ordinary, path]
    const shared = projectBoard(board).board
    expect(shared.cards[0]).toMatchObject({ title: ordinary, description: omitted, customFields: { [field]: omitted } })
    expect(shared.customFieldDefs[0]?.options).toEqual([ordinary, omitted])
    const conflict = { id: "conflict:replica-a:1", opId: "replica-a:1", entity: { kind: "card" as const, id: "entry-2" },
      field: "title", kept: ordinary, attempted: { nested: [[path]] }, reason: path, actor: path, createdAt: clock.now() }
    expect(safeConflict(conflict)).toMatchObject({ kept: ordinary, attempted: { nested: [[omitted]] }, reason: omitted, actor: omitted })
    const clean = encodeRemote(boardId, shared, {}, [safeConflict(conflict)])
    expect(validateRemote(clean, { boardId })).toHaveProperty("value")
    for (const change of [(doc: any) => { doc.board.cards[0].description = path },
      (doc: any) => { doc.board.cards[0].customFields[field] = path },
      (doc: any) => { doc.board.customFieldDefs[0].options.push(path) },
      (doc: any) => { doc.conflicts[0] = conflict }]) {
      const leaked = JSON.parse(clean)
      change(leaked)
      expect(validateRemote(JSON.stringify(leaked), { boardId })).toEqual({ error: "unsafe" })
    }
  }
  expect(safeText(String.raw`See local\C:\Users\Alice\work.txt and ?Q:\private.txt`))
    .toBe(`See local\\${omitted} and ?${omitted}`)
  expect(safeText(`https://example.invalid/docs/${encodeURIComponent(paths[2]!)}`))
    .toBe(`https://example.invalid/docs/${omitted}`)
  expect(safeText("`" + String.raw`\\?\C:\space dir\work.txt` + "`")).toBe("`" + omitted + "`")
})
