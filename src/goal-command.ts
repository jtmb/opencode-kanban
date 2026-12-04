// The `/kanban_goal` slash command, shipped by this plugin's server half. It sends the goal under the board's binding
// rules as a prompt to the current session. Portable: no paths, no username, no interpreter; standalone, no sibling plugin.
import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { goalPrompt } from "./goal-text"

export { goalPrompt }

export const GOAL_COMMAND = "kanban_goal"
export const GOAL_COMMAND_DESCRIPTION = "Run a goal that is tracked end to end on the kanban board"

/** The two host domains this command needs. Typed from the SDK, so a change in the host is a compile error here. */
export type GoalCommandHost = Pick<Plugin.Context, "command" | "session">

/** Registers `/kanban_goal` with the host. The host sends the typed arguments as the prompt text. */
// A host without the command domain disables only this command; the rest of the plugin keeps working.
export function registerGoalCommand(ctx: Partial<GoalCommandHost>) {
  if (typeof ctx.command?.transform !== "function" || typeof ctx.session?.prompt !== "function") return Effect.void
  const host = ctx as GoalCommandHost
  return host.command.transform((editor) => {
    editor.add({
      name: GOAL_COMMAND,
      description: GOAL_COMMAND_DESCRIPTION,
      execute: ({ sessionID, prompt, delivery }) => Effect.asVoid(host.session.prompt({
        ...prompt,
        sessionID,
        delivery,
        text: goalPrompt(prompt.text),
      })),
    })
  })
}
