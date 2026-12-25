import { randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { ownershipKey, targetKey, validateConfig, type SyncConfig } from "./config"
import { cleanValue } from "./projection"

export type SyncProjects = Record<string, SyncConfig>
export class SettingsError extends Error {
  constructor() { super("Kanban sync settings are unreadable or invalid. Check the owner's settings file.") }
}

const validKey = (key: string) => typeof key === "string" && key.length <= 4096 && !!key.trim() && !/[\x00-\x1f\x7f]/.test(key) &&
  !["__proto__", "prototype", "constructor"].includes(key)
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

/** Return the project map, not the on-disk envelope. Only ENOENT means no settings. */
export async function readConfigFile(file: string): Promise<SyncProjects> {
  try {
    if (!(await lstat(dirname(file))).isDirectory()) throw new SettingsError()
    const entry = await lstat(file)
    if (!entry.isFile() || entry.nlink !== 1 || entry.size > 1024 * 1024) throw new SettingsError()
    const value: unknown = JSON.parse(await readFile(file, "utf8"))
    if (!object(value) || value.version !== 1 || Object.keys(value).length !== 2 || !object(value.projects)) throw new SettingsError()
    return Object.fromEntries(Object.entries(value.projects).map(([key, config]) => {
      if (!validKey(key)) throw new SettingsError()
      const validated = validateConfig(config)
      cleanValue(validated)
      return [key, validated]
    }))
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return {}
    throw new SettingsError()
  }
}

// The settings writer (the server's settings* RPC methods on OpenCode 2.6, or the legacy Desktop main process)
// serves multiple windows. Serialize its read/modify/rename calls in-process; there must be only one owner writer
// process for the file at a time.
const writes = new Map<string, Promise<void>>()
async function edit(file: string, key: string, config?: SyncConfig) {
  if (!validKey(key)) throw new SettingsError()
  file = resolve(file)
  const next = (writes.get(file) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const projects = await readConfigFile(file)
    if (config) {
      const existing = Object.hasOwn(projects, key) ? projects[key] : undefined
      if (existing && (targetKey(existing) !== targetKey(config) ||
          existing.repo.nameWithOwner !== config.repo.nameWithOwner || existing.mode !== config.mode ||
          JSON.stringify(existing.approval) !== JSON.stringify(config.approval))) {
        throw new Error("Disconnect the saved connection before changing its target or setup approval.")
      }
      // A new project may not bind a target another project already owns: two
      // boards on one target converge. This only refuses the settings write; it
      // never rewrites, pauses, reconciles or removes an existing binding (and
      // never touches a board or card). Same-key edits and pre-existing
      // duplicates stay readable and editable.
      if (!existing) {
        // The configured path cannot distinguish two entries that resolve to
        // one registered board, so ownership ignores it.
        const target = ownershipKey(config)
        if (Object.values(projects).some((saved) => ownershipKey(saved) === target)) {
          throw new Error("This GitHub target is already bound to another project. Disconnect that project first.")
        }
      }
      projects[key] = config
    }
    else if (Object.hasOwn(projects, key)) delete projects[key]
    else return
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    const temporary = `${file}.${randomUUID()}.tmp`
    try {
      const text = `${JSON.stringify({ version: 1, projects }, null, 2)}\n`
      if (Buffer.byteLength(text) > 1024 * 1024) throw new SettingsError()
      await writeFile(temporary, text, { mode: 0o600, flag: "wx" })
      await rename(temporary, file)
    } finally {
      await rm(temporary, { force: true })
    }
  })
  writes.set(file, next)
  try { await next } finally { if (writes.get(file) === next) writes.delete(file) }
}

export const writeProject = async (file: string, key: string, input: unknown) => {
  const config = validateConfig(input)
  // Detect known credential formats even in fields which otherwise accept text.
  try { cleanValue(config) } catch { throw new SettingsError() }
  return edit(file, key, config)
}
export const removeProject = (file: string, key: string) => edit(file, key)
export const listProjects = async (file: string) => Object.keys(await readConfigFile(file))

export const MAX_BACKUP_BYTES = 8 * 1024 * 1024
export async function backupBoard(home: string, doc: string, version: number, now = Date.now()) {
  if (typeof doc !== "string" || !Number.isSafeInteger(version) || version < 0 ||
      Buffer.byteLength(doc) > MAX_BACKUP_BYTES) throw new Error("Kanban backup is invalid or too large.")
  await mkdir(home, { recursive: true, mode: 0o700 })
  if (!(await lstat(home)).isDirectory()) throw new SettingsError()
  const dir = join(home, "backups")
  await mkdir(dir, { recursive: true, mode: 0o700 })
  if (!(await lstat(dir)).isDirectory()) throw new SettingsError()
  const name = `${new Date(now).toISOString().replace(/[:.]/g, "-")}-v${version}-${randomUUID()}.json`
  // The exact saved text is the file body. Its revision is in the filename.
  await writeFile(join(dir, name), doc, { flag: "wx", mode: 0o600 })
  return name
}
