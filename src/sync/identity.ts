import { createHash, randomUUID } from "node:crypto"
import * as defaultFs from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { syncIdentifier } from "./config"
import { syncHome } from "./paths"

export type ReplicaIdentity = { version: 1; replicaId: string; name: string; createdAt: string }
export type IdentityStore = (request: {
  legacyId?: string; boundId?: string; name: string; used: ReadonlySet<string>
}) => Promise<ReplicaIdentity>

export type IdentityFileSystem = Pick<typeof defaultFs, "lstat" | "mkdir" | "readFile" | "writeFile" | "rename" | "link" | "rm">

export class IdentityError extends Error {
  constructor() { super("Kanban could not safely read or save this installation's sync identity.") }
}

const LOCK_CODES = new Set(["EPERM", "EBUSY", "EACCES"])
const MAX_ATTEMPTS = 10

export function identityStore(projectKey: string, home = syncHome(), fs: IdentityFileSystem = defaultFs): IdentityStore {
  const file = join(home, `identity-${createHash("sha256").update(projectKey).digest("hex").slice(0, 16)}.json`)
  async function read(): Promise<ReplicaIdentity | undefined> {
    const folder = await fs.lstat(home).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
    })
    if (!folder) return
    if (!folder.isDirectory()) throw new IdentityError()
    const info = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
    })
    if (!info) return
    if (!info.isFile() || info.size > 4096) throw new IdentityError()
    const value = JSON.parse(await fs.readFile(file, "utf8"))
    if (value?.version !== 1 || !syncIdentifier(value.replicaId) || typeof value.name !== "string" ||
        typeof value.createdAt !== "string" || !Number.isFinite(Date.parse(value.createdAt))) throw new IdentityError()
    return value
  }
  return async ({ legacyId, boundId, name, used }) => {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const temp = `${file}.${randomUUID()}.tmp`
      try {
        let existing = await read()
        if (existing && (existing.replicaId === boundId || !used.has(existing.replicaId))) return existing
        let replicaId = !existing && legacyId && !used.has(legacyId) ? legacyId : randomUUID()
        while (used.has(replicaId) || replicaId === existing?.replicaId) replicaId = randomUUID()
        const value: ReplicaIdentity = { version: 1, replicaId, name, createdAt: new Date().toISOString() }
        let result: ReplicaIdentity = value
        await fs.mkdir(home, { recursive: true, mode: 0o700 })
        const folder = await fs.lstat(home)
        if (!folder.isDirectory()) throw new IdentityError()
        await fs.writeFile(temp, JSON.stringify(value), { flag: "wx", mode: 0o600 })
        if (existing) {
          await fs.rename(temp, file)
        } else {
          try {
            await fs.link(temp, file)
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code ?? ""
            if (code !== "EEXIST") throw error
            existing = await read()
            if (!existing || used.has(existing.replicaId) && existing.replicaId !== boundId) throw new IdentityError()
            result = existing
          }
        }
        try { await fs.rm(temp, { force: true }) } catch { /* ignore */ }
        return result
      } catch (error) {
        try { await fs.rm(temp, { force: true }) } catch { /* ignore */ }
        if (error instanceof IdentityError) throw error
        const code = (error as NodeJS.ErrnoException).code ?? ""
        if (!LOCK_CODES.has(code) || attempt === MAX_ATTEMPTS - 1) throw new IdentityError()
        await delay(Math.min(25 * (attempt + 1), 100))
      }
    }
    throw new IdentityError()
  }
}