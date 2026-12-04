// The goal text shared by `/kanban_goal` (whole board) and Start session's "Start with goal" (one card). Pure: no imports,
// so the panel and the server half use the same rules. Portable: no paths, no username, no interpreter.
// Kept short on purpose: the host's /goal refuses an objective over GOAL_LIMIT characters.
const RULES = [
  "Run this goal under the binding rules below. The goal's plan file or the request is the acceptance source.",
]
const FLOW = "*MANDATORY* Track every card and subtask on the board: todo > in progress > review > done."
const REVIEW = "1. Every card entering review: a @Reviewer agent must check it; comment the verdict. Done needs that approval; a self-review never counts unless the owner explicitly allows it."
const TEST = "2. Test the behaviour yourself. USE THE IN-APP BROWSER BY DEFAULT (Brave only if the operator asks). Never hand testing back to the owner."
const CONTINUE = [
  "- While a check is unmet, take the next concrete step in this turn; a board update or a list of next steps is not progress.",
  "- A failing test, upstream issue or missing release is not a blocker: trace it; where authorized, fix the source, build locally and retest; else try another permitted route. Never repeat an unchanged check.",
  "- Honor an owner pause or stop immediately. Otherwise pause only when no safe, authorized step remains anywhere in scope; record on the card the unmet check, what you tried and its result, why alternatives fail, and the exact external action or permission needed to resume. Keep the goal open; never bypass permissions, weaken a check or claim missing proof.",
]
const DELIVER = [
  "- Before moving a card to review, run the project's check on the final files, call `delivery_check` and post a delivery comment with evidence and the file path or URL.",
  "- Verify UI and live behaviour yourself. When the operator asks for a sign-in, sign in yourself with the credentials the browser already has saved and finish on the signed-in page.",
]
// Board hygiene, review follow-up and the two agent layouts. The layout follows the agent's role, not whether a
// subagent was named: an orchestrator never edits or runs commands; a single agent may delegate but need not.
const SWEEP_ALL = "every card and subtask in scope (all levels)"
const BOARD = [
  `- Never let the board go stale, subtasks included: move each item when its state changes, with an evidence comment. On start, on resume and before ending a turn, page through ${SWEEP_ALL}, read the comments of each one in review, and fix anything stale.`,
  "- Act at once, and only once, on the independent verdict for the current delivery (the newest review after your latest delivery comment; older verdicts are history). Approved: done, then check whether its parent can follow. Changes requested: back to in progress and fix. Never leave a reviewed item waiting in review.",
  "- Orchestrator (you coordinate; you may not edit or run commands): delegate work and checks, run independent items in parallel, check each result as it reports, update its card and dispatch the next step unasked; never give two running subagents the same files. If no subagent can run an item, mark it unresolved on its card and continue; never pause to ask.",
  "- Single agent (you do the work yourself; delegation is optional): work through the items in order. If no @Reviewer can run, post a labelled self-review and leave the card in review as awaiting independent review.",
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
    "3. Add user requests to the board as they come in. The board is the acceptance record: the goal is complete only when all tasks on the board are genuinely complete.",
    "",
    "How to carry this out:", "",
    "- Create a card for the goal and for each distinct request before doing the work. Move a card to in progress when its work starts.",
    ...DELIVER,
    ...BOARD,
    ...CONTINUE,
    "- Keep the plan and evidence in the repository's planning directory. Mark the goal complete only after every card on the board is done, then report the cards with evidence.",
    "",
  ].join("\n")
}

/** The host's `/goal` refuses a longer objective (OpenCode CLI 2.4.3). */
export const GOAL_LIMIT = 4000
/** Room a one-card goal leaves for the owner's own prompt, even with a 200-character title. Start session refuses
 * anything longer with a clear message, so this is a comfort margin, not the hard limit. */
export const PROMPT_ROOM = 400

/** The same rules limited to one card. The card holds the task, so the goal points to it instead of copying it. */
export function cardGoal(card: { id: string; title: string }, extra = ""): string {
  return [
    `Complete Kanban card ${card.id}: ${card.title}`,
    "",
    `Read it first with kanban_get (cardID ${card.id}); its description, comments and subtasks are the task. List subtasks with kanban_list (parentID ${card.id}).`,
    ...(extra.trim() ? ["", "Prompt from the owner:", extra.trim()] : []),
    "",
    "Binding rules for this goal:", "", FLOW, "", REVIEW, "", TEST, "",
    `3. Scope: card ${card.id} and its subtasks only; do not touch or wait for other cards. Add new owner requests as its subtasks. The goal is complete only when this card and all its subtasks are genuinely complete.`,
    "",
    "How to carry this out:", "",
    "- Create no other card except subtasks for new requests. Move this card, or your current subtask, to in progress when work starts.",
    ...DELIVER,
    ...BOARD.map((line) => line.replace(SWEEP_ALL, "this card and its subtasks (all levels)")),
    ...CONTINUE,
    "- Finish the subtasks before this card goes to review. Mark the goal complete only after it is done; report it and its subtasks with evidence.",
  ].join("\n")
}
