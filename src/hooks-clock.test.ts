import { expect, test } from "bun:test"
import { startDueScanner } from "./index"
import { createCard, defaultEnv } from "./board"
import { emptyBoard } from "./model"
import { serverHooks } from "./hooks-server"
import { read, write } from "./server-store"

test("a rescheduled card ignores its old queued reminder and receives the new one once", async () => {
  const data = new Map<string, unknown>()
  const store = {
    get: async (key: string) => structuredClone(data.get(key)),
    set: async (key: string, value: unknown) => { data.set(key, structuredClone(value)) },
  }
  const open = () => serverHooks(store, "dates", async () => {})
  const hooks = open()
  await hooks.configure([{ id: "due", enabled: true, conditions: [], trigger: { type: "card.due" },
    actions: [{ type: "notify", text: "Check delivery" }] }], 0, ["notify"])
  const { board } = createCard(emptyBoard(), { title: "Order", dueDate: "2026-12-20" }, defaultEnv())
  await write(store, "dates", board, 0)
  const get = store.get
  store.get = async key => {
    if (key === "hookRuns:dates") throw Error("history offline")
    return get(key)
  }
  const now = Date.parse("2026-12-20T12:00:00Z")
  await expect(hooks.tick(now)).rejects.toThrow("history offline")
  store.get = get
  expect((await read(store, "dates"))?.hookQueue).toHaveLength(1)
  await write(store, "dates", { ...board, cards: board.cards.map(c => ({ ...c, dueDate: "2026-12-21" })) }, 1)
  await open().tick(now)
  expect((await open().runs())[0]?.reason).toBe("due date changed")
  expect((await read(store, "dates"))?.board.notifications).toHaveLength(0)
  await Promise.all([open().tick(now + 86400000), open().tick(now + 86400000)])
  expect((await read(store, "dates"))?.board.notifications).toMatchObject([{ text: "Check delivery" }])
})

test("minute scanner skips overlap and waits for the last write on unload", async () => {
  let fire!: () => void
  let release!: () => void
  let cancelled = false
  let count = 0
  const stop = startDueScanner(async now => {
    expect(Number.isFinite(now)).toBe(true)
    count++
    await new Promise<void>(resolve => { release = resolve })
  }, (scan, ms) => {
    expect(ms).toBe(60000)
    fire = scan
    return () => { cancelled = true }
  })
  fire()
  fire()
  expect(count).toBe(1)
  let finished = false
  const closing = stop().then(() => { finished = true })
  await Promise.resolve()
  expect(cancelled).toBe(true)
  expect(finished).toBe(false)
  release()
  await closing
  fire()
  expect(count).toBe(1)
})
