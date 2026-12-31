// K8: real Psychoscript window, RPC schemas and board service. Only Desktop,
// transport, session lookup and persistent storage are replaced.
import { expect, test } from "bun:test"
import { join } from "node:path"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { addComment, createCard, defaultEnv } from "../src/board"
import { emptyBoard } from "../src/model"
import { KanbanRpc } from "../src/rpc"
import { serverBoard, type BoardChanged } from "../src/server-board"
import type { StoredBoard } from "../src/server-store"

const { createHost, findByKey, fire, textOf } = createRequire(import.meta.url)("./psychoscript-host.cjs")
const root = join(import.meta.dir, "..")
const settle = async () => {
  for (let i = 0; i < 12; i++) await new Promise<void>(resolve => setImmediate(resolve))
}

test("Desktop panel moves and undoes through the board service without losing unloaded comments", async () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  expect(pkg.exports["./gui-experimental"]).toBe("./gui/plugin.toml")
  const records = new Map<string, StoredBoard>()
  const changed: number[] = []
  const listeners = new Set<(event: { data: BoardChanged }) => void>()
  const api = serverBoard({
    get: async key => records.get(key),
    set: async (key, value) => { records.set(key, value) },
  }, async event => {
    changed.push(event.version)
    for (const listener of listeners) listener({ data: event })
  })
  const projectID = "fixture"
  const env = defaultEnv("tester")
  const { board, card } = createCard(emptyBoard(), { title: "Check the invoice" }, env)
  const seeded = addComment(board, card.id, "Confirm the total", env).board
  await api.upload(projectID, JSON.stringify(seeded))
  const requests: unknown[] = []
  const errors: unknown[] = []
  const server = {
    OnEvent(name: string) {
      if (name !== `rpc.${KanbanRpc.id}.changed`) return undefined
      return {
        Connect(listener: (event: { data: BoardChanged }) => void) {
          listeners.add(listener)
          return { Disconnect: () => listeners.delete(listener) }
        },
      }
    },
    async RpcAsync(id: string, method: string, payload: unknown) {
      if (id !== KanbanRpc.id || (method !== "read" && method !== "mutate")) return { ok: false, status: 404 }
      try {
        const schema = KanbanRpc.methods[method]
        const input = await schema.input["~standard"].validate(JSON.parse(JSON.stringify(payload)))
        if (input.issues) throw new Error(JSON.stringify(input.issues))
        const request = input.value
        if (request.sessionID !== "ses_fixture" || !request.panel) throw new Error("Wrong session or full read")
        requests.push(request)
        const reply = "op" in request
          ? await api.mutate({ projectID, actor: request.op.actor }, request.op.change, request.op.version, request.panel, request.reversible)
          : await api.read(projectID, request.panel, request.known, request.history)
        const result = await schema.output["~standard"].validate(JSON.parse(JSON.stringify(reply)))
        if (result.issues) throw new Error(JSON.stringify(result.issues))
        return { ok: true, status: 200, json: { output: result.value } }
      } catch (error) {
        errors.push(error)
        throw error
      }
    },
  }
  const host = createHost({ root: join(root, "gui"), library: "es2019", options: { user: "tester" }, services: { Server: server } })
  try {
    await host.startWindow()
    const panel = host.find("AddPanel", "main")
    const render = (width = 900) => host.render(panel, {
      sessionId: "ses_fixture", directory: "/work/app", active: true, placement: "side", width, height: 800,
    })
    render()
    await settle()
    expect(errors).toEqual([])
    expect(textOf(render())).toContain(card.title)
    await fire(findByKey(render(), "column:all:review"), "onDrop", { data: card.id, placement: "inside" })
    await settle()
    expect(errors).toEqual([])
    expect((await api.get(projectID)).cards[0]?.columnId).toBe("review")
    host.toasts.at(-1).actions[0].run()
    await settle()
    expect(errors).toEqual([])
    expect(changed).toEqual([1, 2, 3])
    expect(requests.at(-1)).toMatchObject({ op: { change: { kind: "undo" }, version: 2 } })
    expect(JSON.stringify(requests)).not.toContain("Confirm the total")
    expect(await api.get(projectID)).toMatchObject({ cards: seeded.cards, comments: seeded.comments })
    await fire(findByKey(render(), `card:${card.id}`), "onPress")
    await settle()
    expect(errors).toEqual([])
    expect(requests.at(-1)).toMatchObject({ history: card.id })
    expect(textOf(findByKey(render(), "records"))).toContain("Not checked yet.")
    expect(findByKey(render(), "body").props.source).toBe("Confirm the total")
    const detail = render()
    expect(findByKey(detail, "detail-sections").props.maxW).toBe(868)
    expect(findByKey(render(320), "detail-sections").props.maxW).toBe(288)
    for (const key of ["title", "assignee", "estimate", "spent", "remaining", "comment"]) {
      expect(findByKey(detail, `${key}-field`).props.w).toBe("full")
    }
    await fire(findByKey(render(), "back"), "onPress")
    await api.mutate({ projectID, actor: "second viewer" },
      { kind: "update", id: card.id, patch: { title: "Invoice checked" } }, 3)
    await settle()
    expect(errors).toEqual([])
    expect(requests.at(-1)).toMatchObject({ known: 3, panel: true })
    expect(textOf(render())).toContain("Invoice checked")
  } finally {
    host.dispose()
  }
})
