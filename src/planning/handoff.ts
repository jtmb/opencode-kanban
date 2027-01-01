// The main handoff rule of delivery_check. Pure: no plugin imports, like check.ts.
import path from "node:path"
import type { DeliveryFailure } from "./check.ts"
import { isFileWithin, readText } from "./paths.ts"

export const HANDOFF = "HANDOFF.md"

/** The text under every "Next action", "Next steps", "What's next" or similar heading, up to the next heading of the same or a higher level. */
export function nextActionText(text: string): string {
  const kept: string[] = []
  let level = 0
  for (const line of text.split(/\r?\n/)) {
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading) {
      if (level && heading[1].length <= level) level = 0
      if (!level && /\bnext\s+(actions?|steps?|moves?|work|up|session)\b|\bnext\W*$/i.test(heading[2])) level = heading[1].length
    }
    if (level) kept.push(line)
  }
  return kept.join("\n")
}

/** The IDs that stand in the text as whole words: "abc-1" is not in "abc-12". */
const named = (text: string, ids: readonly string[]) => {
  const words = new Set(text.match(/[\w-]+/g) ?? [])
  return [...new Set(ids)].filter((id) => words.has(id))
}

/**
 * Owner, 2026-12-31 (card mycawaxj-k-2fkx2i): the main handoff named a finished epic as the next action for four days.
 * A delivery for a card is refused while the handoff points at finished work, and when it neither updates the handoff
 * nor says why not. A project without HANDOFF.md, or a check that names no card, is not asked.
 */
export function checkHandoff(root: string, options: {
  cards: readonly string[]; done: readonly string[]; changed: readonly string[]; reasonGiven: boolean
  /** For tests: how the file is read. */
  read?: (file: string) => string | null
}): DeliveryFailure[] {
  const file = path.join(root, HANDOFF)
  if (options.cards.length === 0 || !isFileWithin(file, root)) return []
  const text = (options.read ?? readText)(file)
  if (text === null) return [{ check: "handoff", code: "handoff-unreadable", message: `${HANDOFF} could not be read`, paths: [HANDOFF] }]
  const failures: DeliveryFailure[] = []
  const stale = named(nextActionText(text), [...options.cards, ...options.done])
  if (stale.length > 0) {
    failures.push({ check: "handoff", code: "handoff-stale", paths: [HANDOFF],
      message: `${HANDOFF} still names finished work as the next action: ${stale.slice(0, 5).join(", ")}${stale.length > 5 ? ", …" : ""}. Write what comes next there, move the finished work out of that section, and pass ${HANDOFF} in changed` })
  }
  // Windows paths are not case-stable: an edit recorded as handoff.md still counts.
  if (!options.changed.some((path) => path.toLowerCase() === HANDOFF.toLowerCase()) && !options.reasonGiven) {
    failures.push({ check: "handoff", code: "handoff-undeclared", paths: [HANDOFF],
      message: `${HANDOFF} was not updated by this delivery: bring it up to date and pass it in changed, or say in handoffReason, in a full sentence about this change, why the next session does not need to read about it there` })
  }
  return failures
}
