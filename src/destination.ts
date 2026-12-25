// RPC destination decisions, kept host-free so the panel and the tests use the same rule.
import { projectName } from "./location"

/**
 * The directories to try for one session, in order: the session's own directory first (the scope the host resolves
 * to its project), then the project scope only when it is a different directory. The second entry is one fallback
 * for a stale session object, never a loop.
 */
export function destinationPlan(directory: string | undefined, fallback: string | undefined): string[] {
  const first = directory || fallback
  if (!first) return []
  return fallback && fallback !== first ? [first, fallback] : [first]
}

function detailOf(error: unknown) {
  if (error instanceof Error) return error.message
  const detail = error as { message?: unknown } | undefined
  return typeof detail?.message === "string" ? detail.message : String(error)
}

/**
 * Actionable load text. The server's identity refusal now carries its own guidance (package entries, the target
 * `opencode.jsonc` and the reload), so it is shown verbatim. Only an older server that still sends the bare sentence
 * is rewritten, and the rewrite is no longer circular: it names the file to edit instead of telling the user to
 * reopen the chat.
 */
export function boardFailureText(error: unknown, directory: string) {
  const detail = detailOf(error)
  if (!/does not belong to the RPC destination project/i.test(detail)) return detail
  if (/opencode\.jsonc/i.test(detail)) return detail
  return `the board server refused this chat's project "${projectName(directory)}" (${directory}). ` +
    `Add the Kanban and Orchestration plugin entries to that project's opencode.jsonc and reload OpenCode. (${detail})`
}
