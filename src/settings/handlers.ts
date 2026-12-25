// GitHub Sync settings methods, host-free: the server RPC (index.ts, `settings*` methods) and the legacy Desktop
// main process (gui/main.ts, the `opencode-kanban.settings` IPC) both run these behind their own ownership check.
// The check supplies the project directory; the caller never does.

import { configFile, syncHome } from "../sync/paths"
import { backupBoard, MAX_BACKUP_BYTES, readConfigFile, removeProject, writeProject } from "../sync/settings-store"
import { validateConfig } from "../sync/config"
import { accessReason, type AccessCode, type AccessRecord } from "./access"
import { checkoutApproval } from "./checkout-approval"

/** `server` is the legacy IPC's literal "sidecar"; the server RPC sends none. */
export type Scope = { sessionID: string; projectID: string; server?: string }
export type Caller = { signal: AbortSignal }
/** Resolves ownership to a record; it never throws for a non-owner so the caller can explain the refusal. */
export type AccessCheck = (scope: Scope, signal: AbortSignal, onDirectory?: (directory: string) => void) => Promise<AccessRecord>
export type SettingsPaths = { file: string; home: string }
export type CheckoutPreview = {
  checkout: string
  id: string
  nameWithOwner: string
  preparation?: { projectID: string; defaultBranch: string; exclude: boolean; createBranch: boolean }
}
export type CheckoutInput = Scope & { repository: string; expected?: CheckoutPreview; prepare?: boolean }
export type Approve = typeof checkoutApproval

/** An ownership refusal: the message is the record's stated reason, and `code` says which check failed. */
export class SettingsRefusal extends Error {
  constructor(readonly code: Exclude<AccessCode, "owner">, message: string) {
    super(message)
    this.name = "SettingsRefusal"
  }
}

export const CHECKOUT_UNVERIFIED = "Desktop could not verify this project's checkout."

export function settingsHandlers(check: AccessCheck, paths: SettingsPaths = { file: configFile(), home: syncHome() },
  approve: Approve = checkoutApproval) {
  const requireOwner = async (scope: Scope, signal: AbortSignal) => {
    if (signal.aborted) throw new SettingsRefusal("aborted", accessReason("aborted"))
    const access = await check(scope, signal)
    if (!access.owner) throw new SettingsRefusal(access.code as Exclude<AccessCode, "owner">, access.reason)
  }
  return {
    async access(scope: Scope, caller: Caller) {
      return check(scope, caller.signal)
    },
    async checkout(input: CheckoutInput, caller: Caller): Promise<CheckoutPreview> {
      const { repository, expected, prepare, ...scope } = input
      // The host, never the renderer, supplies the directory on both calls.
      let directory: string | undefined
      const access = await check(scope, caller.signal, value => { directory = value })
      if (!access.owner) throw new SettingsRefusal(access.code as Exclude<AccessCode, "owner">, access.reason)
      if (!directory) throw new Error(CHECKOUT_UNVERIFIED)
      return approve({ ...paths, projectID: scope.projectID, directory, repository,
        ...(expected && { expected }), prepare, signal: caller.signal })
    },
    async read(scope: Scope, caller: Caller) {
      await requireOwner(scope, caller.signal)
      const projects = await readConfigFile(paths.file)
      // Only the selected project; no configuration or server-local replica ID.
      return Object.hasOwn(projects, scope.projectID)
        ? [{ projectID: scope.projectID, name: projects[scope.projectID]!.replica.name }] : []
    },
    async writeProject(input: Scope & { config: unknown }, caller: Caller) {
      const { config, ...scope } = input
      await requireOwner(scope, caller.signal)
      if (!config || typeof config !== "object" || !("mode" in config) ||
          ("replica" in config && config.replica && typeof config.replica === "object" && Object.hasOwn(config.replica, "id"))) {
        throw new Error("Choose Seed or Join without supplying a replica ID.")
      }
      const checked = validateConfig(config)
      if (!/^[1-9]\d*$/.test(checked.repo.id)) throw new Error("Test the repository connection to verify its ID.")
      await writeProject(paths.file, scope.projectID, checked)
      return true
    },
    async removeProject(scope: Scope, caller: Caller) {
      await requireOwner(scope, caller.signal)
      await removeProject(paths.file, scope.projectID)
      return true
    },
    async backup(input: Scope & { doc: string; version: number }, caller: Caller) {
      const { doc, version, ...scope } = input
      await requireOwner(scope, caller.signal)
      if (typeof doc !== "string" || Buffer.byteLength(doc) > MAX_BACKUP_BYTES) throw new Error("Kanban backup is invalid or too large.")
      try {
        const board = JSON.parse(doc)
        if (!board || !(Array.isArray(board.cards) || Array.isArray(board.tasks))) throw new Error()
      } catch { throw new Error("The backup must contain a Kanban board document.") }
      return backupBoard(paths.home, doc, version)
    },
  }
}

export type SettingsHandlers = ReturnType<typeof settingsHandlers>
