// OpenCode 2.6 migration, plan item K4: the GUI runs the same board logic as the server.
// gui/lib/core.js is compiled from src/gui-core.ts by scripts/build-gui-core.mjs. This proves that it
// (1) loads in a bare sandbox with no require, process, Buffer or DOM, as the Psychoscript host provides,
// (2) produces byte-identical results to the TypeScript sources for a deterministic board scenario, and
// (3) runs that scenario with the built-ins added after ES2019 deleted (the vendored host stub's stripLibrary),
// because the 2.6 engine's level is unconfirmed until the live probe (M0.1).
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import vm from "node:vm"
import { createRequire } from "node:module"
import * as source from "../src/gui-core"

const { stripLibrary } = createRequire(import.meta.url)("./psychoscript-host.cjs")

const corePath = join(import.meta.dir, "..", "gui", "lib", "core.js")

test("Timeline aligns local Sundays and inclusive bars across both clock changes", () => {
  for (const api of [source, loadInSandbox("es2019").core]) {
    for (const [startDate, dueDate, label] of [
      ["2026-03-08", "2026-03-10", "Mar 8"],
      ["2026-11-01", "2026-11-03", "Nov 1"],
    ] as const) {
      const today = new Date(`${startDate}T12:00:00`)
      today.setDate(today.getDate() - 2)
      const card = { startDate, dueDate } as Parameters<typeof source.timelineBar>[0]
      const range = api.timelineRange([card], today)
      expect(range.days).toBe(12)
      expect(api.timelineBar(card, range)).toEqual({ offset: 2, span: 3 })
      expect(api.dayLabels(range)).toContainEqual({ index: 2, label })
      expect(api.shortDate(startDate)).toBe(label)
    }
  }
})

test("Quick find keeps whole characters at either edge and ignores query padding", () => {
  for (const api of [source, loadInSandbox("es2019").core]) {
    for (const radius of [40, 3]) {
      const side = "x".repeat(radius - 1)
      const text = `before😀${side}Beta${side}😀after`
      const expected = `…😀${side}Beta${side}😀…`
      for (const q of ["beta", " ".repeat(25) + "beta  "]) {
        const found = api.excerpt(text, q, radius === 40 ? undefined : radius)
        expect(found).toBe(expected)
        expect(api.highlight(found, q)).toEqual(api.highlight(expected, "beta"))
        const rows = [{ title: "Other", description: text }, { title: "Beta", description: "" }]
        expect(api.quickFind(rows as any, q)).toEqual([rows[1], rows[0]])
      }
    }
    expect(api.excerpt("abc😀z", "missing", 2)).toBe("abc😀")
    expect(api.excerpt("İ😀Beta!", "Beta", 1)).toBe("…😀Beta!")
  }
})

function loadInSandbox(library?: "es2019") {
  const context = vm.createContext({})
  stripLibrary(context, library)
  const fn = vm.compileFunction(readFileSync(corePath, "utf8"), ["exports", "require", "module"], {
    filename: corePath,
    parsingContext: context,
  })
  const module = { exports: {} as Record<string, any> }
  const denied = (id: string) => { throw new Error(`core.js must not require ${id}`) }
  fn(module.exports, denied, module)
  return { core: module.exports, context }
}

/** A clock and id source that give the same sequence to both copies. */
function env(actor = "Fixture") {
  let tick = 0
  let id = 0
  return {
    now: () => new Date(Date.UTC(2026, 11, 17, 12, 0, tick++)).toISOString(),
    id: () => `id-${(id++).toString(36)}`,
    actor,
  }
}

/** One scenario across creation, moves, comments, links, filters, search, timeline and drag and drop. */
function scenario(lib: any) {
  const e = env()
  let board = lib.emptyBoard()
  const a = lib.createCard(board, { title: "Port the board view", priority: "high", type: "task" }, e)
  board = a.board
  const b = lib.createCard(board, { title: "Port the list view", assignee: "Fixture" }, e)
  board = b.board
  const c = lib.createCard(board, { title: "Write the timeline", due: "2026-12-24", start: "2026-12-18" }, e)
  board = c.board
  const doing = board.columns[1].id
  board = lib.moveCard(board, a.card.id, doing, 0, e)
  board = lib.addComment(board, b.card.id, "Needs @Fixture review", e).board
  const cards = lib.boardCards(board, {}, "none")
  const today = new Date(Date.UTC(2026, 11, 17))
  return {
    encoded: lib.encodeBoard(board),
    decoded: lib.decodeBoard(lib.encodeBoard(board)).board.cards.map((card: any) => card.id),
    column: lib.columnCards(board, doing).map((card: any) => card.title),
    filtered: lib.filterCards(cards, { query: "port" }).map((card: any) => card.id),
    found: lib.quickFind(cards, "timeline").map((card: any) => card.id),
    sorted: lib.sortCards(board, cards, "priority", "desc").map((card: any) => card.id),
    wip: lib.wipState(board, doing),
    range: lib.timelineRange(cards, today),
    rows: lib.timelineRows(board, cards).map((row: any) => JSON.stringify(row).length),
    drop: lib.dropIndex([{ top: 0, height: 20 }, { top: 20, height: 20 }, { top: 40, height: 20 }], 35),
    // Functions that used ES2020+ built-ins before the K4 review (matchAll, .at): createCard and boardCards above too.
    mentions: lib.parseMentions("Ping @Fixture, @other.name and @Fixture again."),
    names: ["C:/work/app/", "/srv/board", "/", ""].map((path) => lib.projectName(path)),
    failure: lib.boardFailureText(new Error("Session s does not belong to the RPC destination project"), "/work/app"),
  }
}

test("gui/lib/core.js loads in a bare sandbox with no require, process, Buffer or DOM", () => {
  const { core, context } = loadInSandbox()
  for (const name of ["require", "process", "Buffer", "document", "window"]) {
    expect(vm.runInContext(`typeof ${name}`, context)).toBe("undefined")
  }
  for (const name of ["emptyBoard", "createCard", "moveCard", "encodeBoard", "decodeBoard", "filterCards", "quickFind", "timelineRows", "resolveDrop"]) {
    expect(typeof core[name]).toBe("function")
  }
})

test("gui/lib/core.js exports exactly what src/gui-core.ts exports", () => {
  const { core } = loadInSandbox()
  expect(Object.keys(core).sort()).toEqual(Object.keys(source).sort())
})

test("the sandboxed core and the TypeScript sources give byte-identical results", () => {
  const { core } = loadInSandbox()
  expect(JSON.stringify(scenario(core))).toBe(JSON.stringify(scenario(source)))
})

test("the core runs the same scenario with only the ES2019 built-ins", () => {
  const { core, context } = loadInSandbox("es2019")
  // The sandbox really lacks the newer built-ins, so a call to one would throw here.
  for (const probe of ["[].at", "''.matchAll", "''.replaceAll", "Object.hasOwn", "[].findLast", "Promise.allSettled"]) {
    expect(vm.runInContext(`typeof ${probe}`, context)).toBe("undefined")
  }
  expect(JSON.stringify(scenario(core))).toBe(JSON.stringify(scenario(source)))
})
