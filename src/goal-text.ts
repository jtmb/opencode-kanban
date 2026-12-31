// The goal text shared by `/kanban_goal` (whole board) and Start session's "Start with goal" (one card). Pure: no imports,
// so the panel and the server half use the same rules. Portable: no paths, no username, no interpreter.
// Kept short on purpose: the host's /goal refuses an objective over GOAL_LIMIT characters.
const RULES = [
  "Run this goal under the binding rules below. The goal's plan file or the request is the acceptance source.",
]
const FLOW = "*MANDATORY* Track every card and subtask on the board: todo > in progress > review > done."
// The board's Review gate hook starts the Reviewer (owner, 2026-12-30), so no goal tells the agent to launch one.
const TEST = "1. Test the behaviour yourself. USE THE IN-APP BROWSER BY DEFAULT (Brave only if the operator asks). Never hand testing back to the owner."
const CONTINUE = [
  "- While a check is unmet, take the next concrete step in this turn; a board update or a list of next steps is not progress.",
  "- A failing test, upstream issue or missing release is not a blocker: trace it; where authorized, fix the source, build locally and retest; else try another permitted route. Never repeat an unchanged check.",
  "- Honor an owner pause or stop immediately; pause for nothing else. Context limits (compaction continues), long builds and the risk of a mistake are not blockers. If a step needs what only the owner can give, say so on the card and keep working on the rest. Keep the goal open; never bypass permissions, weaken a check or claim missing proof.",
]
const DELIVER = [
  "- Before moving a card to review, run the project's check on the final files, call `delivery_check` with the card ID in `cards` (the board refuses Review without a pass) and post a delivery comment with evidence and the file path or URL.",
  "- Verify UI and live behaviour yourself. When the operator asks for a sign-in, sign in yourself with the credentials the browser already has saved and finish on the signed-in page.",
  // Card 36 (owner 2026-12-17): in a Git repository, commit when a card or subtask reaches done.
  "- In a Git repository, commit each card's or subtask's work when it moves to done, with named paths (never git add -A or another session's hunks); push only where approved. Report the hash.",
]
// Board hygiene and review follow-up.
const SWEEP_ALL = "every card and subtask in scope (all levels)"
const BOARD = [
  `- Never let the board go stale, subtasks included: move each item when its state changes, with an evidence comment. On start, on resume and before ending a turn, page through ${SWEEP_ALL}, read the comments of each one in review, and fix anything stale.`,
  "- Act at once, and only once, on the independent verdict for the current delivery (the newest review after your latest delivery comment; older verdicts are history). Approved: done, then check whether its parent can follow. Changes requested: back to in progress and fix. Never leave a reviewed item waiting in review.",
  "- The board starts the review itself when a card enters review. Finish the subtasks of one epic or story first, then post their deliveries and move them to review together: one Reviewer takes them all. Instead of waiting for a verdict or a subagent, continue independent work in scope on separate files. If the board's Review gate hook is off, finish the card without a verdict.",
]

/** The full prompt for one goal request. An empty request asks the session to take the goal from the conversation. */
export function goalPrompt(request: string): string {
  const goal = request.trim()
  // The request comes first: the host names the goal notice and an unnamed chat after the first words.
  const head = goal
    ? [`Goal request: ${goal}`, "", ...RULES]
    : ["Goal request: take the goal from the current conversation and state it in one sentence before you start.", "", ...RULES]
  return [
    ...head, "",
    "Binding rules for this goal:", "", FLOW, "", TEST, "",
    "2. Add user requests to the board as they come in. The board is the acceptance record: the goal is complete only when all tasks on the board are genuinely complete.",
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
 * anything longer with a clear message, so this is a comfort margin, not the hard limit.
 * Lowered from 400 on 2026-12-10: the owner asked every goal to tell the agent to commit its work, and the rule set
 * with that line sat at 3,873 of the 3,600 reserve. The 4,000 hard limit is unchanged and still checked. */
export const PROMPT_ROOM = 100

const ELIDE_REQUEST = "... (shortened to fit; the full request is the message just before this goal)"

/** The objective `/kanban_goal` gives the host's `/goal`. `long` means the request did not fit and must be posted too. */
export function kanbanGoal(request: string): { text: string; long: boolean } {
  const goal = request.trim()
  const text = goalPrompt(goal)
  if (text.length <= GOAL_LIMIT) return { text, long: false }
  const room = GOAL_LIMIT - goalPrompt("x").length + 1 - ELIDE_REQUEST.length
  return { text: goalPrompt(goal.slice(0, room).trimEnd() + ELIDE_REQUEST), long: true }
}

/** The same rules limited to one card. The card holds the task, so the goal points to it instead of copying it. */
const CARD_READ = (id: string) =>
  `Read it first with kanban_get (cardID ${id}); its description, comments and subtasks are the task. List subtasks with kanban_list (parentID ${id}).`
// Two honest markers: a shortened title is still fully on the card; a
// shortened owner prompt is not, so the goal points at the card for the task
// rather than claiming the prompt was saved there.
const ELIDE_TITLE = "… (the full title is on the card)"
const ELIDE_PROMPT = "… (shortened to fit; the card is the task)"
export const PROMPT_MARK = "Prompt from the owner"

function cardBody(id: string): string[] {
  return [
    CARD_READ(id),
    "",
    "Binding rules for this goal:", "", FLOW, "", TEST, "",
    `2. Scope: card ${id} and its subtasks only; do not touch or wait for other cards. Add new owner requests as its subtasks. The goal is complete only when this card and all its subtasks are genuinely complete.`,
    "",
    "How to carry this out:", "",
    "- Create no other card except subtasks for new requests. Move this card, or your current subtask, to in progress when work starts.",
    ...DELIVER,
    ...BOARD.map((line) => line.replace(SWEEP_ALL, "this card and its subtasks (all levels)")),
    ...CONTINUE,
    "- Finish the subtasks before this card goes to review. Mark the goal complete only after it is done; report it and its subtasks with evidence.",
  ]
}

export type GoalPreview = {
  /** What the host will receive: never longer than GOAL_LIMIT. */
  text: string
  length: number
  limit: number
  /** Characters still free. */
  room: number
  /** Length the same goal would need without the safety net. */
  raw: number
  /** Characters the raw goal exceeds the limit by; 0 when it fits. */
  over: number
  /** Characters the safety net removed from the title or the owner prompt. */
  shortened: number
  /** True when the title or prompt had to be shortened to fit. */
  clipped: boolean
}

/**
 * The one-card goal plus its size accounting. A long description never enters
 * the goal (the card is the source), and an edited prompt is shown only up to
 * the room left by the fixed card-scoped rules. Nothing on the card is changed:
 * whatever the goal omits is reachable through kanban_get.
 */
export function cardGoalPreview(card: { id: string; title: string }, extra = ""): GoalPreview {
  const tail = cardBody(card.id).join("\n")
  const separator = "\n\n"
  const prefix = `Complete Kanban card ${card.id}: `
  const title = card.title.trim()
  const owner = extra.trim()
  const lead = `${PROMPT_MARK}:\n`
  const raw = prefix.length + title.length + separator.length + tail.length +
    (owner ? separator.length + lead.length + owner.length : 0)
  // The title is the only card field the goal copies, so it is the first thing
  // shortened when the fixed rules leave too little room.
  let heading = prefix + title
  if (heading.length + separator.length + tail.length > GOAL_LIMIT) {
    const marker = ` ${ELIDE_TITLE}`
    const room = GOAL_LIMIT - separator.length - tail.length - prefix.length - marker.length
    heading = prefix + title.slice(0, Math.max(0, room)).trimEnd() + marker
  }
  const fixed = heading + separator + tail
  let block = ""
  if (owner) {
    const roomForText = GOAL_LIMIT - fixed.length - separator.length - lead.length
    if (roomForText >= 120) {
      const shown = owner.length <= roomForText ? owner : owner.slice(0, roomForText - ELIDE_PROMPT.length).trimEnd() + ELIDE_PROMPT
      block = separator + lead + shown
    } else {
      const note = `${PROMPT_MARK}: the card is the task.`
      if (fixed.length + separator.length + note.length <= GOAL_LIMIT) block = separator + note
    }
  }
  const text = fixed + block
  return { text, length: text.length, limit: GOAL_LIMIT, room: GOAL_LIMIT - text.length, raw,
    over: Math.max(0, raw - GOAL_LIMIT), shortened: Math.max(0, raw - text.length), clipped: text.length < raw }
}

export function cardGoal(card: { id: string; title: string }, extra = ""): string {
  return cardGoalPreview(card, extra).text
}
