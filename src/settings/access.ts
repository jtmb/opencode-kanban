// Shared vocabulary for the GitHub Sync settings ownership check.
//
// A window learns whether it may write settings from one structured record instead of a thrown error, so a
// non-owner profile and a refused host call read differently and neither is an opaque DOMException. Host-free:
// the server RPC (settings/server-access.ts), the legacy Desktop main entry and the settings renderer import it.

export const ACCESS_CODES = [
  "owner",
  "not-desktop",
  "not-sidecar",
  "invalid-session",
  "invalid-project",
  "aborted",
  "no-endpoint",
  "not-same-machine",
  "endpoint-id",
  "session-refused",
  "session-unreachable",
  "session-mismatch",
  "session-unidentified",
  "project-mismatch",
  "host-unavailable",
] as const

export type AccessCode = (typeof ACCESS_CODES)[number]

export type AccessRecord = {
  owner: boolean
  code: AccessCode
  reason: string
  failed?: string
  detail?: string
}

const PROFILE = "This Desktop profile cannot change this project's sync settings:"
const REFUSED = "The desktop host refused the ownership check:"
const STILL = "The board, sync status and conflict review still work here."

/** One sentence: which situation this is, and what the reader can still do. */
export function accessReason(code: AccessCode): string {
  switch (code) {
    case "owner":
      return "This Desktop profile owns this project and can change its sync settings."
    case "not-desktop":
      return `${PROFILE} this window is not running inside OpenCode Desktop. ${STILL}`
    case "not-sidecar":
      return `${PROFILE} this project is served by a remote OpenCode server, so only the computer that runs it can change sync settings. ${STILL}`
    case "invalid-session":
      return `${PROFILE} Desktop could not identify this chat. ${STILL}`
    case "invalid-project":
      return `${PROFILE} no project is selected for this chat. ${STILL}`
    case "aborted":
      return "The ownership check was cancelled because the page closed. Reopen Kanban GitHub Sync to try again."
    case "no-endpoint":
      return `${PROFILE} Desktop has not registered this computer's own server yet. Wait a moment, then use Check again. ${STILL}`
    case "not-same-machine":
      return `${PROFILE} this project's server runs on another computer, so only that computer can change sync settings. ${STILL}`
    case "endpoint-id":
      return `${PROFILE} Desktop resolved a different server for this window. ${STILL}`
    case "session-refused":
      return `${REFUSED} Desktop's own server did not confirm this chat, so writes are disabled rather than failing later. ${STILL}`
    case "session-unreachable":
      return `${REFUSED} Desktop could not ask its own server about this chat, so writes are disabled rather than failing later. ${STILL}`
    case "session-mismatch":
      return `${REFUSED} Desktop's server returned a different chat for this session. ${STILL}`
    case "session-unidentified":
      return `${REFUSED} Desktop's server answered for this chat but did not say which chat it is, so writes are disabled rather than failing later. ${STILL}`
    case "project-mismatch":
      return `${PROFILE} this chat belongs to a different project than the selected board. ${STILL}`
    case "host-unavailable":
      return `${REFUSED} Desktop's main process did not answer. ${STILL}`
  }
}

/** A denial with the failing check and the values compared; never a credential. */
export function denied(code: Exclude<AccessCode, "owner">, failed: string, detail: string): AccessRecord {
  return { owner: false, code, reason: accessReason(code), failed, detail }
}
