import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { cardGoal, GOAL_LIMIT } from "./goal-text"
import { GOAL_COMMAND, GOAL_COMMAND_DESCRIPTION, goalPrompt, registerGoalCommand, type GoalCommandHost } from "./goal-command"

type Definition = { name: string; description: string; execute: (input: never) => Effect.Effect<void, unknown> }

describe("/kanban_goal prompt", () => {
  test("carries the request and every binding rule", () => {
    const text = goalPrompt("  ship the export  ")
    expect(text).toContain("Goal request: ship the export\n")
    expect(text).toContain("todo > in progress > review > done")
    expect(text).toContain("@Reviewer agent must check it")
    expect(text).toContain("USE THE BRAVE BROWSER")
    expect(text).toContain("Add user requests to the board as they come in")
    expect(text).toContain("`delivery_check`")
    expect(text).toContain("ask the owner to sign in once")
    expect(text).not.toContain("$ARGUMENTS")
  })

  test("an empty request tells the session to take the goal from the conversation", () => {
    const text = goalPrompt("   ")
    expect(text).toContain("If the goal request is empty, take the goal from the current conversation")
    expect(text).not.toContain("Goal request: ")
  })

  test("the text holds no machine path, username or interpreter name", () => {
    expect(goalPrompt("x")).not.toMatch(/[A-Za-z]:\\|\/home\/|\/Users\/|Users\\|james|python3|\bbun\b/)
  })
})

describe("/kanban_goal registration", () => {
  test("a host without the command domain registers nothing and does not throw", async () => {
    await Effect.runPromise(Effect.scoped(registerGoalCommand({})))
    await Effect.runPromise(Effect.scoped(registerGoalCommand({ command: {} } as never)))
  })

  test("registers one command named kanban_goal and forwards typed arguments as the prompt", async () => {
    const added: Definition[] = []
    const sent: { text: string; sessionID: unknown; delivery: unknown }[] = []
    const host = {
      command: {
        transform: (callback: (editor: { add(d: Definition): void }) => void) =>
          Effect.sync(() => { callback({ add: (d) => { added.push(d) } }); return { dispose: Effect.void } }),
      },
      session: {
        prompt: (input: { sessionID: unknown; text: string; delivery: unknown }) =>
          Effect.sync(() => { sent.push({ text: input.text, sessionID: input.sessionID, delivery: input.delivery }) }),
      },
    }
    await Effect.runPromise(Effect.scoped(registerGoalCommand(host as unknown as GoalCommandHost)))
    expect(added).toHaveLength(1)
    expect(added[0]!.name).toBe(GOAL_COMMAND)
    expect(GOAL_COMMAND).toBe("kanban_goal")
    expect(added[0]!.description).toBe(GOAL_COMMAND_DESCRIPTION)

    await Effect.runPromise(added[0]!.execute({ sessionID: "ses_1", prompt: { text: "close the sprint" }, delivery: "now" } as never))
    expect(sent).toHaveLength(1)
    expect(sent[0]!.sessionID).toBe("ses_1")
    expect(sent[0]!.delivery).toBe("now")
    expect(sent[0]!.text).toBe(goalPrompt("close the sprint"))
  })
})

describe("one card's goal", () => {
  const card = { id: "mx1-a-b", title: "Ship it" }
  test("both goal entry points require action on a failed check and evidence for an unavoidable pause", () => {
    for (const text of [cardGoal(card), goalPrompt("Ship it")]) {
      expect(text).toContain("take the next concrete step in this turn")
      expect(text).toContain("fix the source, build locally and retest")
      expect(text).toContain("Honor an owner pause or stop immediately")
      expect(text).toContain("no safe, authorized step remains anywhere in scope")
      expect(text).toContain("what you tried and its result")
      expect(text).toContain("exact external action or permission needed to resume")
      expect(text).toContain("Keep the goal open")
    }
  })
  test("points to the card and keeps the shared rules, scoped to it", () => {
    const text = cardGoal(card)
    expect(text).toContain("Complete Kanban card mx1-a-b: Ship it")
    expect(text).toContain("kanban_get (cardID mx1-a-b)")
    expect(text).toContain("kanban_list (parentID mx1-a-b)")
    expect(text).toContain("card mx1-a-b and its subtasks only")
    expect(text).not.toContain("all tasks on the board")
    expect(text).not.toContain("every card on the board")
    expect(text).not.toContain("Prompt from the owner")
    const shared = goalPrompt("x").split("\n").filter((line) => /MANDATORY|^1\.|^2\.|delivery_check|Verify UI/.test(line))
    expect(shared).toHaveLength(5)
    expect(text).toContain("Send each card in scope that reaches review to @Reviewer")
    for (const line of shared) expect(text).toContain(line)
  })
  test("adds an edited prompt and leaves room for it under the host limit", () => {
    expect(cardGoal(card, "  Only the export. ")).toContain("Prompt from the owner:\nOnly the export.\n")
    expect(cardGoal({ id: "m".repeat(20), title: "t".repeat(200) }).length).toBeLessThan(GOAL_LIMIT - 800)
  })
})
