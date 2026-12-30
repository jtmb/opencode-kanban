// The `/kanban_goal` slash command, shipped by this plugin's server half. It hands the request and the board's binding
// rules to the host's own `/goal`, so the chat gets a real goal that continues until it is met. Portable and standalone.
import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { goalPrompt, kanbanGoal } from "./goal-text"

export { goalPrompt }

export const GOAL_COMMAND = "kanban_goal"
export const GOAL_COMMAND_DESCRIPTION = "Run a goal that is tracked end to end on the kanban board"

/** The two host domains this command needs. Typed from the SDK, so a change in the host is a compile error here. */
export type GoalCommandHost = Pick<Plugin.Context, "command" | "session">

/** Registers `/kanban_goal` with the host. The host sends the typed arguments as the prompt text. */
// A host without the command domain disables only this command; the rest of the plugin keeps working.
export function registerGoalCommand(ctx: Partial<GoalCommandHost>) {
  if (typeof ctx.command?.transform !== "function" || typeof ctx.session?.command !== "function") return Effect.void
  const host = ctx as GoalCommandHost
  return host.command.transform((editor) => {
    editor.add({
      name: GOAL_COMMAND,
      description: GOAL_COMMAND_DESCRIPTION,
      execute: ({ sessionID, prompt, delivery }) => Effect.gen(function* () {
        const control = /^(pause|resume|clear)$/i.test(prompt.text.trim())
        const goal = control ? { text: prompt.text.trim(), long: false } : kanbanGoal(prompt.text)
        // `/goal` limits its text. The whole request goes first, without starting a turn; the goal then points at it.
        if (goal.long) yield* host.session.prompt({ sessionID, text: prompt.text, resume: false })
        // A goal that cannot be set fails this command, and the host shows the reason.
        yield* host.session.command({ ...prompt, sessionID, delivery, name: "goal", text: goal.text })
      }).pipe(Effect.asVoid),
    })
  })
}