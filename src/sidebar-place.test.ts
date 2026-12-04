import { describe, expect, test } from "bun:test"
import { Window } from "happy-dom"
import { placeSidebarEntry, SIDEBAR_ANCHOR } from "./sidebar-place"

const row = (action: string, cls = "row") => `<button class="${cls}" data-action="${action}"></button>`
const ANCHOR = "vertical-tabs-automations"
const SETTINGS = "vertical-tabs-settings"

function sidebar() {
  const document = new Window().document as unknown as Document
  document.body.innerHTML = `<div id="nav">${row("vertical-tabs-search")}${row(ANCHOR)}${row(SETTINGS)}</div>`
  const entry = (name: string, order: number) => {
    const button = document.createElement("button")
    button.dataset.action = name
    button.dataset.sidebarEntry = String(order)
    return button
  }
  const order = () => [...document.querySelectorAll<HTMLElement>("#nav > button")].map((b) => b.dataset.action)
  return { document, order, board: entry("board", 21), secrets: entry("secrets", 24) }
}

describe("placeSidebarEntry", () => {
  test("goes below Automations and takes its classes", () => {
    const { document, order, board } = sidebar()
    expect(placeSidebarEntry(document, board)).toBe(true)
    expect(order()).toEqual(["vertical-tabs-search", ANCHOR, "board", SETTINGS])
    expect(board.className).toBe("row")
  })

  test("two plugins' entries get the same order whichever loads first", () => {
    for (const first of ["board", "secrets"] as const) {
      const { document, order, ...entries } = sidebar()
      placeSidebarEntry(document, entries[first])
      placeSidebarEntry(document, entries[first === "board" ? "secrets" : "board"])
      expect(order()).toEqual(["vertical-tabs-search", ANCHOR, "board", "secrets", SETTINGS])
    }
  })

  test("repeated calls by both plugins move nothing", async () => {
    const { document, board, secrets } = sidebar()
    placeSidebarEntry(document, secrets)
    placeSidebarEntry(document, board)
    let changes = 0
    const observer = new (document.defaultView as any).MutationObserver((list: unknown[]) => { changes += list.length })
    observer.observe(document.body, { childList: true, subtree: true })
    for (let i = 0; i < 5; i++) for (const entry of [board, secrets]) placeSidebarEntry(document, entry)
    await new Promise((resolve) => setTimeout(resolve, 20))
    observer.disconnect()
    expect(changes).toBe(0)
  })

  test("equal-order entries keep their insertion order without moving on repeat calls", async () => {
    const { document, order, board, secrets } = sidebar()
    secrets.dataset.sidebarEntry = board.dataset.sidebarEntry
    placeSidebarEntry(document, secrets)
    placeSidebarEntry(document, board)
    let changes = 0
    const observer = new (document.defaultView as any).MutationObserver((list: unknown[]) => { changes += list.length })
    observer.observe(document.body, { childList: true, subtree: true })
    for (const entry of [secrets, board, secrets, board]) placeSidebarEntry(document, entry)
    await new Promise((resolve) => setTimeout(resolve, 20))
    observer.disconnect()
    expect(order()).toEqual(["vertical-tabs-search", ANCHOR, "secrets", "board", SETTINGS])
    expect(changes).toBe(0)
  })

  test("repairs placement when Automations moves within the same sidebar", () => {
    const { document, order, board, secrets } = sidebar()
    placeSidebarEntry(document, board)
    placeSidebarEntry(document, secrets)
    const anchor = document.querySelector(SIDEBAR_ANCHOR)!
    const sidebarRows = anchor.parentElement!
    sidebarRows.append(anchor)
    expect(board.parentElement).toBe(sidebarRows)
    expect(secrets.parentElement).toBe(sidebarRows)
    expect(order()).toEqual(["vertical-tabs-search", "board", "secrets", SETTINGS, ANCHOR])

    placeSidebarEntry(document, secrets)
    placeSidebarEntry(document, board)
    expect(order()).toEqual(["vertical-tabs-search", SETTINGS, ANCHOR, "board", "secrets"])
  })

  test("returns after the app rebuilds its sidebar", () => {
    const { document, order, board } = sidebar()
    placeSidebarEntry(document, board)
    document.querySelector("#nav")!.outerHTML = `<div id="nav">${row(ANCHOR, "new")}</div>`
    placeSidebarEntry(document, board)
    expect(order()).toEqual([ANCHOR, "board"])
    expect(board.className).toBe("new")
  })

  test("is removed when there is no Automations row", () => {
    const { document, order, board } = sidebar()
    placeSidebarEntry(document, board)
    document.querySelector(SIDEBAR_ANCHOR)!.remove()
    expect(placeSidebarEntry(document, board)).toBe(false)
    expect(order()).toEqual(["vertical-tabs-search", SETTINGS])
  })
})
