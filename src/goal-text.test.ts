import { expect, test } from "bun:test"
import { cardGoal, cardGoalPreview, GOAL_LIMIT, goalPrompt } from "./goal-text"

const card = { id: "mxcard-1-abcdef", title: "A normal card" }
const overhead = "\n\nPrompt from the owner:\n".length

test("a worst-case card still starts with a goal inside the host limit", () => {
  const worst = { id: card.id, title: "T".repeat(200) }
  const preview = cardGoalPreview(worst, "D".repeat(12_000))
  expect(preview.length).toBe(GOAL_LIMIT)
  expect(preview.raw).toBeGreaterThan(GOAL_LIMIT)
  expect(preview.clipped).toBe(true)
  // Nothing is lost: the goal still says to read the card, and names where the
  // shortened prompt's task lives.
  expect(preview.text).toContain(`kanban_get (cardID ${card.id})`)
  expect(preview.text).toContain("shortened to fit; the card is the task")
  // The description itself is never copied into the goal.
  expect(preview.text).not.toContain("D".repeat(1_000))
  // A description-only change does not change the goal at all.
  expect(cardGoal(card, "")).toBe(cardGoal(card, "  "))
  expect(cardGoal({ id: card.id, title: card.title, description: "D".repeat(12_000) } as never, ""))
    .toBe(cardGoal(card, ""))
})

test("a 200-character title and 12,000-character stored description still fit", () => {
  const preview = cardGoalPreview({ id: card.id, title: "T".repeat(200), description: "D".repeat(12_000) } as never, "")
  expect(preview.length).toBeLessThanOrEqual(GOAL_LIMIT)
  expect(preview.clipped).toBe(false)
  expect(preview.text).not.toContain("D".repeat(1_000))
})

test("the goal meter is exact at limit - 1, limit and limit + 1", () => {
  const fixed = cardGoal(card, "").length
  for (const target of [GOAL_LIMIT - 1, GOAL_LIMIT, GOAL_LIMIT + 1]) {
    const extra = "z".repeat(target - fixed - overhead)
    const preview = cardGoalPreview(card, extra)
    expect(preview.length).toBeLessThanOrEqual(GOAL_LIMIT)
    if (target <= GOAL_LIMIT) expect(preview.length).toBe(target)
    else {
      expect(preview.clipped).toBe(true)
      expect(preview.text).toContain("shortened to fit")
    }
  }
})

test("a normal card keeps every fixed binding rule and reports real room", () => {
  const preview = cardGoalPreview(card, "")
  expect(preview.text).toStartWith(`Complete Kanban card ${card.id}: ${card.title}`)
  expect(preview.text).toContain("todo > in progress > review > done")
  expect(preview.text).toContain("kanban_list (parentID")
  expect(preview.room).toBe(GOAL_LIMIT - preview.length)
  expect(preview.shortened).toBe(0)
  expect(preview.clipped).toBe(false)
})

test("goalPrompt is unchanged and an empty request asks for the conversation goal", () => {
  expect(goalPrompt("Fix the sync")).toContain("Goal request: Fix the sync")
  expect(goalPrompt("")).toContain("take the goal from the current conversation")
})
