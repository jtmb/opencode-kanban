// The GitHub Sync settings ownership check on the server (OpenCode 2.6: no Electron main process).
//
// Security boundary (owner question Q6, default recorded in the 2.6 migration plan, item K2): the server confirms
// the chat exists in its own session store and that `boardProjectKey(session.projectID, session.location.directory)`
// equals the requested project. The directory a write may use is taken only from that record, never from the
// request. The Psychoscript window (plan item K6, gui/lib/sync-page.js) shows owner-only controls and makes writes only
// when the project's server is on this computer (`Servers.Endpoint(server).sameMachine`, else `Server.IsLocal()`), the
// old "same machine" gate, refusing with `not-same-machine`; the legacy GUI keeps `inspectAccess` (gui/main.ts). A direct API caller already holds the server password, so no capability is added.

import { denied, type AccessRecord } from "./access"
import { errorName, scopeRefusal, sessionAnswer, sessionOwnership, type SettingsScope } from "./ownership"

/** Resolves the server's own record for a session; rejects or answers nothing when this server has no such chat. */
export type SessionLookup = (sessionID: string) => Promise<unknown>

export const SERVER_CONFIRMED = "this OpenCode server confirmed this chat and project"

export async function serverAccess(scope: SettingsScope, signal: AbortSignal, lookup: SessionLookup,
  onDirectory?: (directory: string) => void): Promise<AccessRecord> {
  const invalid = scopeRefusal(scope)
  if (invalid) return invalid
  if (signal.aborted) return denied("aborted", "signal", "the page closed before the check")
  let record: unknown
  try {
    record = await lookup(scope.sessionID)
  } catch (error) {
    if (signal.aborted) return denied("aborted", "signal", "the page closed before the check")
    return denied("session-refused", "session.get", `${errorName(error)}: this server has no record of the chat`)
  }
  if (signal.aborted) return denied("aborted", "signal", "the page closed before the check")
  if (record === undefined || record === null) {
    return denied("session-refused", "session.get", "this server has no record of the chat")
  }
  const session = sessionAnswer(record)
  if (!session) return denied("session-unidentified", "session", "the server's answer was not a session")
  return sessionOwnership(scope, session, { requireId: false, confirmed: SERVER_CONFIRMED, onDirectory })
}
