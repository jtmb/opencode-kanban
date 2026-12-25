import { expect, test } from "bun:test"
import { sessionChoices } from "../src/session-start"

test("sessionChoices lists primary agents, enabled models with efforts (never the host's default), the default model and goal", () => {
  const choices = sessionChoices(
    [
      { id: "build", name: "Build", description: "Code", mode: "primary", model: { providerID: "p", id: "m1" } },
      { id: "plan", mode: "primary", hidden: true },
      { id: "sub", mode: "subagent" },
      { id: " ", name: "blank" },
      { modelID: "no-id" },
    ],
    { data: [
      { id: "m1", providerID: "p", name: "One", variants: [{ id: "default" }, { id: "high" }, { id: "max" }] },
      { id: "m2", providerID: "p", enabled: false },
      { id: "m3", modelID: "m3", providerID: "q" },
    ] },
    { data: { providerID: "p", modelID: "m1" } },
    { data: [{ name: "init" }, { name: "goal" }] },
  )
  expect(choices).toEqual({
    agents: [
      { id: "build", name: "Build", description: "Code", model: { providerID: "p", id: "m1" } },
    ],
    models: [
      { providerID: "p", id: "m1", name: "One", variants: ["high", "max"] },
      { providerID: "q", id: "m3", name: "m3", variants: [] },
    ],
    defaultModel: { providerID: "p", id: "m1" },
    goal: true,
  })
})

test("sessionChoices accepts bare lists and a bare default model, and reports no goal without the command", () => {
  const choices = sessionChoices([], [], { providerID: "p", id: "m" }, [{ name: "init" }])
  expect(choices).toEqual({ agents: [], models: [], defaultModel: { providerID: "p", id: "m" }, goal: false })
  expect(sessionChoices(undefined, undefined, null, undefined)).toEqual({ agents: [], models: [], defaultModel: null, goal: false })
})

test("sessionChoices keeps a model named by modelID and ignores rows with a missing provider or id", () => {
  const choices = sessionChoices([], [{ modelID: "only", providerID: "p" }, { id: "no-provider" }, null], null, [{ name: "goal", id: "x" }])
  expect(choices.models).toEqual([{ providerID: "p", id: "only", name: "only", variants: [] }])
  expect(choices.goal).toBe(true)
})
