import { expect, test } from "bun:test"
import { discoverHooks } from "./hook-discovery"

const tools = Object.fromEntries(["delivery_check", "kanban_list", ...["list", "get", "create", "update", "enable", "delete", "test", "runs"]
  .map(s => "kanban_hooks_" + s)].map(name => [name, { description: name, input: {} }]))

test("fresh Build catalog is smaller, other agents and partial grants keep their exact set", () => {
  const input = { tools, agent: "build", messages: [] }
  discoverHooks(input)
  expect(Object.keys(input.tools)).toEqual(["delivery_check", "kanban_list", "kanban_hooks_list"])
  expect(input.tools.kanban_hooks_list.description).toContain("reveal")
  expect(Object.keys(tools)).toHaveLength(10)
  expect(tools.kanban_hooks_list.description).toBe("kanban_hooks_list")
  const { kanban_hooks_get, ...partial } = tools
  for (const other of [{ tools, agent: "Reviewer" }, { tools: partial, agent: "build" }]) {
    const original = other.tools
    discoverHooks(Object.assign(other, { messages: [] }))
    expect(other.tools).toBe(original)
  }
})

test("previous calls restore the catalog, including errors, namespace forms and a retained result", () => {
  for (const part of [
    { type: "tool-call", name: "kanban_hooks_list" },
    { type: "tool-result", name: "kanban.hooks_get" },
    { type: "tool-result", name: "hooks_list", namespace: "kanban" },
  ]) {
    const request = { tools, agent: "build", messages: [{ role: part.type === "tool-call" ? "assistant" : "tool", content: [part] }] }
    discoverHooks(request)
    expect(request.tools).toBe(tools)
  }
})
