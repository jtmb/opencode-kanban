// The goal text shared by `/kanban_goal` (whole board) and Start session's "Start with goal" (one card). Pure: no imports,
// so the panel and the server half use the same rules. Portable: no paths, no username, no interpreter.
const RULES = [
  "Set up and run a goal under these binding rules. Use the goal's own plan file or",
  "the task text below as the acceptance source.",
]
const FLOW = "*MANDATORY* Track progress states through kanban board todo > in progress > review > done."
const REVIEW = "1. When a card is moved through review a @Reviewer agent must check it. If the @Reviewer finds issues, the task is handed back and the card is moved back to in-progress and worked on. @Reviewer findings are attached as comments to the task."
const TEST = "2. Test the requested behaviour yourself with the tools you are allowed to use. USE THE BRAVE BROWSER IF YOU NEED A PERSISTENT SESSION OR SIGN-IN. Do not hand testing back to the owner."
const CONTINUE = [
  "- While any acceptance check is unmet, take the next concrete step in this turn. A board update, issue lookup or list of next steps is not a substitute for doing the work.",
  "- A failed test, an open upstream issue or no released build is not by itself a blocker. Trace the failure; where authorized, fix the source, build locally and retest the required behaviour. If that route fails, try a different permitted approach. Do not just poll releases or repeat an unchanged check.",
  "- Honor an owner pause or stop immediately. Otherwise, pause unfinished work only when no safe, authorized step remains anywhere in scope. Record on the card the unmet check, what you tried and its result, why alternatives cannot work, and the exact external action or permission needed to resume. Keep the goal open; never bypass permissions, weaken a check or claim missing proof.",
]
const DELIVER = [
  "- Before a card moves to review, run the project's check on the final files, record the evidence, and call `delivery_check`.",
  "- Send each card in review to @Reviewer. Post the verdict as a comment. Only move it to done after reviewer approval and a delivery comment with the file path or URL.",
  "- Verify UI and live behaviour yourself. If sign-in is needed, ask the owner to sign in once; never authenticate for them.",
]

/** The full prompt for one goal request. An empty request asks the session to take the goal from the conversation. */
export function goalPrompt(request: string): string {
  const goal = request.trim()
  const head = goal
    ? [...RULES, "", `Goal request: ${goal}`]
    : [...RULES, "", "Goal request:", "", "If the goal request is empty, take the goal from the current conversation and state it in one sentence before you start."]
  return [
    ...head, "",
    "Binding rules for this goal:", "", FLOW, "", REVIEW, "", TEST, "",
    "3. Add user requests to the board as they come in. The board is your acceptance. The goal is only considered complete when all tasks on the board are genuinely complete.",
    "",
    "How to carry this out:", "",
    "- Create a board card for the goal and for each distinct request before doing the work. Move a card to in progress when its work starts.",
    ...DELIVER,
    ...CONTINUE,
    "- Keep the plan and evidence in the repository's planning directory. Mark the goal complete only after every card on the board is done, then report the card list with evidence.",
    "",
  ].join("\n")
}

/** The host's `/goal` refuses a longer objective (OpenCode CLI 2.4.3). */
export const GOAL_LIMIT = 4000

/** The same rules limited to one card. The card holds the task, so the goal points to it instead of copying it. */
export function cardGoal(card: { id: string; title: string }, extra = ""): string {
  return [
    `Complete Kanban card ${card.id}: ${card.title}`,
    "",
    `Read it first with kanban_get (cardID ${card.id}). Its description, comments and subtasks are the task and the acceptance source. List its subtasks with kanban_list (parentID ${card.id}).`,
    ...(extra.trim() ? ["", "Prompt from the owner:", extra.trim()] : []),
    "",
    "Binding rules for this goal:", "", FLOW, "", REVIEW, "", TEST, "",
    `3. Scope: card ${card.id} and its subtasks only. Do not edit, move or wait for any other card. Add new owner requests for this task as subtasks of card ${card.id}. The goal is only considered complete when this card and all its subtasks are genuinely complete.`,
    "",
    "How to carry this out:", "",
    `- Do not create another card for this goal, except subtasks for new requests. Move card ${card.id}, or the subtask you are on, to in progress when its work starts.`,
    ...DELIVER.map((line) => line.replace("each card in review", "each card in scope that reaches review")),
    ...CONTINUE,
    `- Finish the subtasks before moving card ${card.id} to review. Mark the goal complete only after card ${card.id} is done, then report it and its subtasks with evidence.`,
  ].join("\n")
}
