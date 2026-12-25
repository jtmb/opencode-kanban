import type { AccessRecord } from "../settings/access"
import type { SyncStatus } from "../sync/status"

export type PageState = "no-project" | "checking" | "check-failed" | "read-only" | "not-configured"
  | "preview-needs-selection" | "preview-quarantined" | "preview-seed-unverified" | "preview-ready"
  | "configured-unbound" | "connected" | "paused"

export type PageInput = {
  target: boolean
  busy: boolean
  access?: Pick<AccessRecord, "owner" | "code">
  message?: string
  config?: { paused: boolean }
  bound: boolean
  preview?: { selection?: { required: boolean }; remotePresent: boolean; quarantine: number; writeAccess: string }
  status?: SyncStatus
}

// Setup access, saved configuration, actual binding and worker health are
// separate facts. A worker retry or a stale preview must not hide Resume.
export function pageState({ target, busy, access, config, bound, preview }: PageInput): PageState {
  if (!target) return "no-project"
  if (!access) return busy ? "checking" : "check-failed"
  if (!access.owner) return "read-only"
  if (!config && !preview) return "not-configured"
  if (!bound && preview) {
    if (preview.selection?.required && !preview.remotePresent) return "preview-needs-selection"
    if (preview.quarantine > 0) return "preview-quarantined"
    if (!preview.remotePresent && preview.writeAccess !== "verified") return "preview-seed-unverified"
    return "preview-ready"
  }
  if (!config) return "not-configured" // A contradictory response must not expose bound controls.
  if (!bound) return "configured-unbound"
  return config.paused ? "paused" : "connected"
}
