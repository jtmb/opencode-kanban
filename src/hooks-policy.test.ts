import { expect, test } from "bun:test"
import { starterDecision, type DeliveryContext } from "./hooks-policy"

const input: DeliveryContext = {
  event: { type: "card.done", cardId: "child" }, reviewColumn: "review",
  delivery: "d1", changes: ["behaviour"], now: 4_000_000, indexBytes: 100,
  reservations: [], hourlyLimit: 2, trimThreshold: 6000,
}

test("review only on entry and only once per delivery", () => {
  const move = { ...input, event: { type: "card.moved" as const, cardId: "child", from: "todo", to: "review" } }
  expect(starterDecision("Reviewer", input)).toBe("irrelevant")
  expect(starterDecision("Reviewer", move)).toBe("dispatch")
  expect(starterDecision("Reviewer", { ...move, delivery: undefined })).toBe("missing delivery")
  expect(starterDecision("Reviewer", { ...move, event: { ...move.event, to: "done" } })).toBe("irrelevant")
  const reservations = [{ agent: "Reviewer" as const, delivery: "d1", time: 1 }]
  expect(starterDecision("Reviewer", { ...move, reservations })).toBe("duplicate")
  expect(starterDecision("Reviewer", { ...move, reservations, delivery: "d2" })).toBe("dispatch")
})

test("maintenance skips state-only changes and batches trimming", () => {
  for (const agent of ["Docs", "Memories"] as const) {
    expect(starterDecision(agent, { ...input, changes: [] })).toBe("state only")
    expect(starterDecision(agent, input)).toBe("dispatch")
    expect(starterDecision(agent, { ...input, indexBytes: 6001 })).toBe("consolidate")
    expect(starterDecision(agent, { ...input, event: { type: "epic.childrenDone", cardId: "parent" } })).toBe("consolidate")
  }
})

test("a rolling hourly cap applies across agents, including consolidation", () => {
  const reservations = [
    { agent: "Docs" as const, delivery: "other", time: input.now - 3_599_999 },
    { agent: "Memories" as const, delivery: "another", time: input.now },
  ]
  expect(starterDecision("Docs", { ...input, reservations, indexBytes: 7000 })).toBe("hourly limit")
  expect(starterDecision("Docs", { ...input, reservations, now: input.now + 1 })).toBe("dispatch")
})
