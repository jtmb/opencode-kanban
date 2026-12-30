import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { cardGoal, GOAL_LIMIT, kanbanGoal, PROMPT_ROOM } from "./goal-text"
import { GOAL_COMMAND, GOAL_COMMAND_DESCRIPTION, goalPrompt, registerGoalCommand, type GoalCommandHost } from "./goal-command"

type Definition = { name: string; description: string; execute: (input: never) => Effect.Effect<void, unknown> }

describe("/kanban_goal prompt", () => {
  test("carries the request and every binding rule", () => {
    const text = goalPrompt("  ship the export  ")
    expect(text).toStartWith("Goal request: ship the export\n")
    expect(text).toContain("todo > in progress > review > done")
    expect(text).toContain("USE THE IN-APP BROWSER BY DEFAULT")
    expect(text).toContain("Add user requests to the board as they come in")
    expect(text).toContain("`delivery_check`")
    expect(text).toContain("When the operator asks for a sign-in")
    expect(text).toContain("sign in yourself with the credentials the browser already has saved")
    expect(text).toContain("all tasks on the board are genuinely complete")
    expect(text).not.toContain("$ARGUMENTS")
  })

  test("an empty request tells the session to take the goal from the conversation", () => {
    const text = goalPrompt("   ")
    expect(text).toStartWith("Goal request: take the goal from the current conversation")
    expect(text.length).toBeLessThanOrEqual(GOAL_LIMIT)
  })

  test("the text holds no machine path, username or interpreter name", () => {
    expect(goalPrompt("x")).not.toMatch(/[A-Za-z]:\\|\/home\/|\/Users\/|Users\\|owner-name|python3|\bbun\b/)
  })
})

describe("/kanban_goal registration", () => {
  test("a host without the command domain registers nothing and does not throw", async () => {
    await Effect.runPromise(Effect.scoped(registerGoalCommand({})))
    await Effect.runPromise(Effect.scoped(registerGoalCommand({ command: {} } as never)))
  })

  test("registers one command named kanban_goal that sets a real goal through the host's /goal", async () => {
    const added: Definition[] = []
    const sent: Record<string, unknown>[] = []
    let refusal: Error | undefined
    const host = {
      command: {
        transform: (callback: (editor: { add(d: Definition): void }) => void) =>
          Effect.sync(() => { callback({ add: (d) => { added.push(d) } }); return { dispose: Effect.void } }),
      },
      session: {
        prompt: (input: object) => Effect.sync(() => { sent.push({ call: "prompt", ...input }) }),
        command: (input: object) => refusal ? Effect.fail(refusal) : Effect.sync(() => { sent.push({ call: "command", ...input }) }),
      },
    }
    await Effect.runPromise(Effect.scoped(registerGoalCommand(host as unknown as GoalCommandHost)))
    expect(added).toHaveLength(1)
    expect(added[0]!.name).toBe(GOAL_COMMAND)
    expect(GOAL_COMMAND).toBe("kanban_goal")
    expect(added[0]!.description).toBe(GOAL_COMMAND_DESCRIPTION)

    const run = (text: string) => {
      sent.length = 0
      return Effect.runPromise(added[0]!.execute({ sessionID: "ses_1", prompt: { text }, delivery: "steer" } as never))
    }
    await run("close the sprint")
    expect(sent).toEqual([{ call: "command", name: "goal", sessionID: "ses_1", delivery: "steer", text: goalPrompt("close the sprint") }])
    // The host's own control words still reach it.
    await run(" pause ")
    expect(sent).toMatchObject([{ call: "command", name: "goal", text: "pause" }])
    // A request longer than /goal accepts is posted whole, without a turn, before the goal that points at it.
    const long = "Ship every item. ".repeat(400)
    await run(long)
    expect(sent).toMatchObject([{ call: "prompt", text: long, resume: false }, { call: "command", name: "goal", text: kanbanGoal(long).text }])
    expect(kanbanGoal(long).text.length).toBeLessThanOrEqual(GOAL_LIMIT)
    expect(kanbanGoal(long).text).toContain("the full request is the message just before this goal")
    // No silent fallback to a plain prompt: the host shows this failure to the person.
    refusal = new Error("A goal is not available here")
    await expect(run("close the sprint")).rejects.toThrow("A goal is not available here")
    expect(sent).toEqual([])
  })
})

describe("one card's goal", () => {
  const card = { id: "mx1-a-b", title: "Ship it" }
  test("both goal entry points require action on a failed check and allow no self-made pause", () => {
    for (const text of [cardGoal(card), goalPrompt("Ship it")]) {
      expect(text).toContain("take the next concrete step in this turn")
      expect(text).toContain("fix the source, build locally and retest")
      expect(text).toContain("Honor an owner pause or stop immediately")
      expect(text).toContain("pause for nothing else")
      expect(text).toContain("Context limits (compaction continues), long builds and the risk of a mistake are not blockers")
      expect(text).toContain("If a step needs what only the owner can give, say so on the card and keep working on the rest")
      expect(text).toContain("Keep the goal open")
      // The 2026-12-02 escape hatch is gone: no wording that lets the agent decide it may pause.
      expect(text).not.toContain("pause only when")
      expect(text).not.toContain("no safe, authorized step remains")
    }
  })
  test("both goal entry points keep the board fresh, act on reviews, and leave starting the review to the board", () => {
    for (const text of [cardGoal(card), goalPrompt("Ship it")]) {
      // Board freshness: a full sweep that also reads review comments, on start, resume and turn end.
      expect(text).toContain("Never let the board go stale, subtasks included")
      expect(text).toContain("On start, on resume and before ending a turn, page through")
      expect(text).toContain("(all levels), read the comments of each one in review, and fix anything stale")
      // Review follow-up, and a delivery comment before the move to review.
      expect(text).toContain("Act at once, and only once, on the independent verdict for the current delivery")
      expect(text).toContain("(the newest review after your latest delivery comment; older verdicts are history)")
      expect(text).toContain("check whether its parent can follow")
      expect(text).toContain("Never leave a reviewed item waiting in review")
      expect(text).toContain("Before moving a card to review, run the project's check on the final files, call `delivery_check` and post a delivery comment")
      // The Review gate hook starts the Reviewer; the goal has no launch instruction and no agent layouts (owner, 2026-12-30).
      expect(text).toContain("The board starts the review itself when a card enters review")
      expect(text).toContain("continue independent work in scope on separate files")
      expect(text).toContain("If the board's Review gate hook is off, finish the card without a verdict")
      expect(text).not.toMatch(/@Reviewer|orchestrator|single agent|self-review/i)
      // The numbered rules have no gap.
      expect(text.match(/^\d(?=\. )/gm)).toEqual(["1", "2"])
      expect(text).not.toContain("work through the items in order")
      // Safeguards kept through the shortening.
      expect(text).toContain("a board update or a list of next steps is not progress")
      expect(text).toContain("Never repeat an unchanged check")
      expect(text).toContain("finish on the signed-in page")
      expect(text).toContain("claim missing proof")
    }
    expect(goalPrompt("x")).toContain("page through every card and subtask in scope (all levels)")
    expect(cardGoal(card)).toContain("page through this card and its subtasks (all levels)")
    expect(cardGoal(card)).not.toContain("every card and subtask in scope")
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
    const shared = goalPrompt("x").split("\n").filter((line) => /MANDATORY|^1\.|delivery_check|Verify UI/.test(line))
    expect(shared).toHaveLength(4)
    for (const line of shared) expect(text).toContain(line)
  })
  test("adds an edited prompt and leaves room for it under the host limit", () => {
    expect(cardGoal(card, "  Only the export. ")).toContain("Prompt from the owner:\nOnly the export.")
    expect(cardGoal({ id: "m".repeat(20), title: "t".repeat(200) }).length).toBeLessThan(GOAL_LIMIT - PROMPT_ROOM)
  })
})
