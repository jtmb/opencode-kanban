import { describe, expect, test } from "bun:test"
import { createCard } from "./board"
import { emptyBoard } from "./model"
import { boardHandle, decodePrefs, DEFAULT_PREFS, locationKey, projectLocation, type PersistedLike } from "./store"
import { testEnv } from "./testkit"

function fakeStore(initial?: { doc: string }): PersistedLike<{ doc: string }> & { writes: number } {
  const store = {
    value: initial,
    writes: 0,
    update(mutate: (draft: { doc: string }) => void) {
      const draft = { ...(store.value ?? { doc: "" }) }
      mutate(draft)
      store.value = draft
      store.writes++
    },
  }
  return store
}

describe("store", () => {
  test("not ready until the host loads the value, and writes wait", () => {
    const store = fakeStore(undefined)
    const handle = boardHandle(store)
    expect(handle.ready()).toBe(false)
    expect(handle.write(emptyBoard())).toBe(false)
    expect(store.writes).toBe(0)
  })
  test("serialize → decode → migrate round-trips a board", () => {
    const store = fakeStore({ doc: "" })
    const handle = boardHandle(store)
    const { board } = createCard(emptyBoard(), { title: "Persist me", priority: "high" }, testEnv())
    expect(handle.write(board)).toBe(true)
    expect(boardHandle(fakeStore({ doc: store.value!.doc })).read().board).toEqual(board)
  })
  test("an unreadable stored value is reported and never overwritten", () => {
    const store = fakeStore({ doc: "{broken" })
    const handle = boardHandle(store)
    expect(handle.read().error).toBeDefined()
    expect(handle.read().raw).toBe("{broken")
    expect(handle.write(emptyBoard())).toBe(false)
    expect(store.value!.doc).toBe("{broken")
    expect(store.writes).toBe(0)
  })
  test("reset replaces an unreadable value on request", () => {
    const store = fakeStore({ doc: "{broken" })
    boardHandle(store).reset(emptyBoard())
    expect(boardHandle(store).read().error).toBeUndefined()
  })
  test("projects are keyed by server and project root, not by worktree", () => {
    const a = projectLocation({ server: { id: "sidecar" }, directory: "C:\\work\\app\\wt1", project: { worktree: "C:\\work\\app\\" } })
    const b = projectLocation({ server: { id: "sidecar" }, directory: "C:/work/app/wt2", project: { worktree: "C:/work/app" } })
    const c = projectLocation({ server: { id: "sidecar" }, directory: "/srv/other" })
    expect(locationKey(a!)).toBe(locationKey(b!))
    expect(locationKey(a!)).not.toBe(locationKey(c!))
    expect(projectLocation({ server: { id: "s" } })).toBeUndefined()
  })
  test("preferences decode with defaults for anything unknown", () => {
    expect(decodePrefs(undefined)).toEqual(DEFAULT_PREFS)
    expect(decodePrefs('{"density":"compact","swimlane":"epic","sortKey":"due","sortDir":"asc"}')).toEqual({
      density: "compact",
      swimlane: "epic",
      sortKey: "due",
      sortDir: "asc",
      subtasks: true,
    })
    expect(decodePrefs('{"subtasks":false}').subtasks).toBe(false)
    expect(decodePrefs("{bad")).toEqual(DEFAULT_PREFS)
  })
})
