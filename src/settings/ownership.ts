// The identity comparisons behind every GitHub Sync settings write, shared by the server RPC check
// (settings/server-access.ts) and the legacy Desktop main-process check (gui/main.ts). Host-free.
//
// The project directory a write may use comes only from the host's own session record, never from the window:
// `sessionOwnership` hands it to `onDirectory` after every comparison has passed.

import { boardProjectKey } from "../project-key"
import { accessReason, denied, type AccessRecord } from "./access"

export type SettingsScope = { sessionID: string; projectID: string }
export type SessionAnswer = { id?: unknown; projectID?: unknown; location?: { directory?: unknown } }

const SESSION_PATTERN = /^ses[a-zA-Z0-9_-]{1,160}$/
const NOT_A_SESSION = "the session id is not a Desktop session id"

/** A bounded display value: identifiers and paths only, never headers or endpoint credentials. */
export function text(value: unknown, max = 160) {
  const string = (typeof value === "string" ? value : JSON.stringify(value) ?? String(value))
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, "$1[redacted]@")
  return string.length > max ? `${string.slice(0, max)}…` : string
}

export function errorName(error: unknown) {
  const name = (error as { name?: unknown } | undefined)?.name
  return typeof name === "string" && name ? name : "an error"
}

/** The request's own shape: a Desktop session id and a selected project. */
export function scopeRefusal(scope: SettingsScope): AccessRecord | undefined {
  if (typeof scope.sessionID !== "string" || !SESSION_PATTERN.test(scope.sessionID)) {
    return denied("invalid-session", "sessionID", NOT_A_SESSION)
  }
  if (typeof scope.projectID !== "string" || !scope.projectID) return denied("invalid-project", "projectID", "the project id is empty")
  return undefined
}

/**
 * The host's session route answers with the envelope `{ data: <session> }`: the app's own client calls
 * `GET /api/session/:id` and reads `value.data` (`@opencode/client` `session.get`). Reading the envelope's
 * `data` is the contract; a bare session object is accepted too, with the same identity comparisons, for a
 * host that answers without the envelope (the server plugin's own `ctx.session.get` returns the bare record).
 */
export function sessionAnswer(value: unknown): SessionAnswer | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  if (!("data" in value)) return value as SessionAnswer
  const data = (value as { data?: unknown }).data
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined
  return data as SessionAnswer
}

/**
 * Compares the host's session record with the request. `requireId` keeps the HTTP check strict (a proxy or stub
 * answers any path, so a record without an id is not evidence of the same chat); the server's in-process lookup
 * by id is authoritative, so there only a different id is refused. On success the record's directory is handed to
 * `onDirectory` and `confirmed` becomes the owner record's detail.
 */
export function sessionOwnership(scope: SettingsScope, session: SessionAnswer, options: {
  requireId: boolean
  confirmed: string
  onDirectory?: (directory: string) => void
}): AccessRecord {
  if (typeof session.id !== "string" || !session.id) {
    if (options.requireId) return denied("session-unidentified", "session.id", "the host returned no session id")
    // An absent id is the in-process record keyed by the requested id; a present but malformed one is not trusted.
    if (session.id !== undefined && session.id !== null) {
      return denied("session-unidentified", "session.id", `the server returned a malformed session id: ${text(session.id)}`)
    }
  } else if (session.id !== scope.sessionID) {
    return denied("session-mismatch", "session.id", `expected ${text(scope.sessionID)}; got ${text(session.id)}`)
  }
  if (typeof session.projectID !== "string" || !session.projectID) {
    return denied("project-mismatch", "session.projectID", "the session reported no project id")
  }
  const directory = session.location?.directory
  if (typeof directory !== "string" || !directory) {
    return denied("project-mismatch", "session.location.directory", "the session reported no directory")
  }
  const actual = boardProjectKey(session.projectID, directory)
  if (actual !== scope.projectID) {
    return denied("project-mismatch", "projectMatch",
      `expected ${text(scope.projectID)}; got ${text(actual)} for session project ${text(session.projectID)} in ${text(directory)}`)
  }
  options.onDirectory?.(directory)
  return { owner: true, code: "owner", reason: accessReason("owner"), failed: "none", detail: options.confirmed }
}
