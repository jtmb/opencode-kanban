import { Database } from "bun:sqlite" // Standalone CLI, invoked with npx --yes bun; the plugin does not import this.
import { homedir } from "node:os"
import { join } from "node:path"
import { requireReplica, type StoredBoard } from "../src/server-store"
import { syncIdentifier, targetKey, validateConfig } from "../src/sync/config"
import { createGitHubTransport, GitHubError } from "../src/sync/github"
import { migrateLegacyQueue, type MigrationSnapshot } from "../src/sync/migration"
import { NestedLayoutError } from "../src/sync/nested-layout"
import { configFile } from "../src/sync/paths"
import { fingerprint } from "../src/sync/projection"
import { readConfigFile, SettingsError } from "../src/sync/settings-store"

// Match the host KV namespace. An exact key lookup never scans other projects or chats.
const namespace = "plugin:" + Array.from("opencode-kanban", (c) => c.charCodeAt(0).toString(16).padStart(4, "0")).join("")

export async function withSnapshot<T>(id: string, use: (load: () => Promise<MigrationSnapshot>) => Promise<T>): Promise<T> {
  const dbPath = process.env.OPENCODE_KANBAN_MIGRATION_DB ??
    join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "opencode.db")
  const db = new Database(dbPath, { readonly: true })
  try {
    const row = db.query<{ value: string }, [string]>("SELECT value FROM kv WHERE key = ?")
    const load = async () => {
      const projects = await readConfigFile(configFile())
      const matches = Object.entries(projects).filter(([, config]) => config.boardId === id)
      if (matches.length !== 1) throw new Error()
      const [key, settings] = matches[0]!
      const raw = row.get(`${namespace}:board.${key}`)?.value
      if (!raw) throw new Error()
      const { sync } = JSON.parse(raw) as StoredBoard
      if (!sync?.config || !Array.isArray(sync.pending) || !Array.isArray(sync.quarantined) ||
          sync.quarantined.length || sync.pending.some((op) => sync.pendingAliases?.[op.id]?.length) ||
          targetKey(validateConfig(sync.config)) !== targetKey(settings) ||
          sync.config.repo.nameWithOwner !== settings.repo.nameWithOwner) throw new Error()
      const bound = requireReplica(sync.config)
      return {
        config: { ...settings, replica: { name: settings.replica.name, id: bound.replica.id } },
        receiptHead: sync.receipt.head, pending: sync.pending, priorAccepted: sync.accepted,
        revision: fingerprint([raw, settings]),
      }
    }
    return await use(load)
  } finally { db.close() }
}

async function main([id, name, flag, approval, ...extra]: string[]) {
  if (!syncIdentifier(id) || !name || extra.length ||
      (flag !== undefined && (flag !== "--apply" || !/^[a-f0-9]{64}$/.test(approval ?? "")))) {
    console.error('Usage: npx --yes bun scripts/migrate-legacy-sync.ts <board-id> "<board-name>" [--apply <approval>]')
    return 1
  }
  return withSnapshot(id, async (load) => {
    const transport = createGitHubTransport()
    const { proveAbsent, createBackupBranch } = transport
    if (!proveAbsent || !createBackupBranch) throw new Error()
    const result = await migrateLegacyQueue({ ...transport, proveAbsent, createBackupBranch }, load, name, approval)
    console.log(JSON.stringify(result, null, 2))
    return result.status === "refused" ? 2 : 0
  })
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2))
  } catch (error) {
    // Never print SQLite or GitHub diagnostics: they can include local paths or board text.
    console.error(error instanceof GitHubError || error instanceof SettingsError || error instanceof NestedLayoutError
      ? error.message : "Could not safely read the saved Kanban binding and queue.")
    process.exitCode = 1
  }
}
