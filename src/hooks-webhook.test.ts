import { expect, test } from "bun:test"
import { sendWebhook } from "./hooks-webhook"
import { serverHooks } from "./hooks-server"
import { serverBoard } from "./server-board"
import { read } from "./server-store"

const url = "https://events.example.org/kanban"
const event = { type: "card.commented" as const, cardId: "demo", commentId: "private" }

test("only an explicitly approved exact HTTPS destination receives a bounded event", async () => {
  const calls: RequestInit[] = []
  const send = async (target: string, init: RequestInit) => {
    expect(target).toBe(url)
    calls.push(init)
    return new Response(null, { status: 204 })
  }
  for (const target of ["http://events.example.org", "https://user:pass@events.example.org/",
    "https://events.example.org/?token=private", "https://events.example.org/#secret", "not a URL"]) {
    expect(await sendWebhook(target, [target], event, "job", send)).toBe("invalid destination")
  }
  expect(await sendWebhook(url, [], event, "job", send)).toBe("not approved")
  expect(await sendWebhook(url, [url + "/other"], event, "job", send)).toBe("not approved")
  expect(await sendWebhook(url, [url], { ...event, cardId: "界".repeat(2000) }, "job", send)).toBe("payload too large")
  expect(calls).toHaveLength(0)
  expect(await sendWebhook(url, [url], event, "job", send)).toBe("sent")
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({ credentials: "omit", method: "POST", redirect: "error" })
  expect(calls[0]?.signal).toBeDefined()
  expect(JSON.parse(String(calls[0]?.body))).toEqual({ event: event.type, cardID: "demo", deliveryID: "job" })
})

test("webhook errors never include response bodies or exception details", async () => {
  for (const status of [301, 403, 500]) {
    expect(await sendWebhook(url, [url], event, "job", async () => new Response("secret", { status }))).toBe("rejected")
  }
  expect(await sendWebhook(url, [url], event, "job", async () => { throw Error("secret") })).toBe("unconfirmed")
})
for (const scenario of ["off", "other", "denied", "sent", "rejected", "lost", "restart"]) {
  test(`webhook queue: ${scenario}`, async () => {
    const db = new Map<string, unknown>()
    let requests = 0
    let interrupted = false
    const store = {
      get: async (key: string) => structuredClone(db.get(key)),
      set: async (key: string, value: unknown) => {
        if (requests && !interrupted && ((scenario === "restart" && key === "board.demo") ||
          (scenario === "lost" && key === "hookRuns:demo"))) {
          interrupted = true
          throw Error("offline")
        }
        db.set(key, structuredClone(value))
      },
    }
    const open = () => serverHooks(store, "demo", async () => {}, undefined, async () => {
      requests++
      if (scenario === "lost") throw Error("private exception")
      return new Response(null, { status: scenario === "rejected" ? 403 : 204 })
    })
    const hooks = open()
    await hooks.configure([{ id: "web", enabled: true, conditions: [], trigger: { type: "card.created" },
      actions: [{ type: "webhook", url }, { type: "comment", body: "sent" }] }], 0, [])
    await expect(hooks.permissions(1, ["webhook"], [url], async () => false)).rejects.toThrow("owner")
    await expect(hooks.permissions(1, ["webhook"], ["http://bad"], async () => true)).rejects.toThrow()
    await hooks.permissions(1, scenario === "denied" ? ["comment"] : ["comment", "webhook"],
      scenario === "off" ? [] : [scenario === "other" ? url + "/other" : url], async () => true)
    const board = serverBoard(store, async () => {}, undefined, hooks)
    await board.mutate({ projectID: "demo", actor: "owner" }, { kind: "create", input: { title: "private title" } }, 0)
    await Promise.all([open().history(), open().history()])
    expect(requests).toBe(["off", "other", "denied"].includes(scenario) ? 0 : 1)
    expect(interrupted).toBe(["lost", "restart"].includes(scenario))
    const success = ["sent", "restart"].includes(scenario)
    expect((await read(store, "demo"))?.board.comments).toHaveLength(success ? 1 : 0)
    const runs = await hooks.runs()
    expect(runs[0]?.status).toBe(success ? "success" : "failed")
    expect(JSON.stringify(runs)).not.toContain("private")
    expect(JSON.stringify(runs)).not.toContain(url)
  })
}
