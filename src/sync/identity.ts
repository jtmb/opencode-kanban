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
/** Plain retries before the old file is moved aside. */
const PLAIN_RETRIES = 2

function identityFile(projectKey: string, home: string, fs: IdentityFileSystem) {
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
  return { file, read }
}

/** A moved binding can only reuse its own ID, including its prior accepted
 * operations. Never enter the normal creation, clone or replacement paths. */
export function existingIdentityStore(projectKey: string, home: string): IdentityStore {
  const { read } = identityFile(projectKey, home, defaultFs)
  return async ({ boundId }) => {
    const existing = await read().catch(() => { throw new IdentityError() })
    if (!existing || existing.replicaId !== boundId) throw new IdentityError()
    return existing
  }
}

/**
 * Installation identity for a moved-layout client.
 *
 * A client that already carries a bound replica ID, or whose store still holds
 * a binding without one, may only reuse that exact saved identity: a missing
 * or different file is an error, never a new ID. Only a brand-new Join (no
 * binding at all) may create a unique identity, and it is checked against
 * every ID the shared board already accepted.
 */
export function movedIdentityStore(projectKey: string, home: string,
  isBound: () => Promise<boolean> = async () => false): IdentityStore {
  const existing = existingIdentityStore(projectKey, home)
  const create = identityStore(projectKey, home)
  return async (request) =>
    (request.boundId !== undefined || await isBound()) ? existing(request) : create(request)
}

export type IdentityTransaction = {
  store: IdentityStore
  /** Remove only an identity this transaction created; never a pre-existing file. */
  rollback: () => Promise<void>
}

/**
 * The fresh-Join identity with a rollback for a failed install.
 *
 * The identity file's exact bytes are snapshotted before the store runs.
 * Rollback removes a file this call created; if the store replaced a
 * pre-existing file (for example because its ID was already in `used`), the
 * prior bytes are restored. An unreadable file is refused by the store and is
 * never touched. A retry after a rolled-back failure starts clean.
 */
export function movedIdentityTransaction(projectKey: string, home: string,
  isBound: () => Promise<boolean> = async () => false): IdentityTransaction {
  const store = movedIdentityStore(projectKey, home, isBound)
  const { file, read } = identityFile(projectKey, home, defaultFs)
  let armed = false
  let created = false
  let replaced = false
  let priorBytes: Buffer | undefined
  const transactional: IdentityStore = async (request) => {
    let readable = true
    priorBytes = undefined
    // Snapshot the exact prior bytes, not just the decoded identity: rollback
    // must restore the file even if the store replaced it with a new ID.
    // An absent file is readable and stays armed: a file created below must be
    // removed if the install fails.
    try {
      const prior = await read()
      if (prior) priorBytes = await defaultFs.readFile(file)
    } catch { readable = false }
    const result = await store(request)
    armed = readable
    created = false
    replaced = false
    if (!readable) return result
    const now = await defaultFs.readFile(file).catch(() => undefined)
    if (priorBytes === undefined) created = now !== undefined
    else replaced = now === undefined || !now.equals(priorBytes)
    return result
  }
  const rollback = async () => {
    if (!armed) return
    armed = false
    if (created) {
      created = false
      await defaultFs.rm(file, { force: true })
      return
    }
    if (replaced && priorBytes !== undefined) {
      const temp = `${file}.${randomUUID()}.rollback`
      try {
        await defaultFs.writeFile(temp, priorBytes, { flag: "wx", mode: 0o600 })
        await defaultFs.rename(temp, file)
      } finally {
        try { await defaultFs.rm(temp, { force: true }) } catch { /* the restore result is primary */ }
      }
    }
    created = false
    replaced = false
  }
  return { store: transactional, rollback }
}

export function identityStore(projectKey: string, home = syncHome(), fs: IdentityFileSystem = defaultFs): IdentityStore {
  const { file, read } = identityFile(projectKey, home, fs)
  /**
   * Put `temp` in place of the saved identity. Under Bun on Windows a file made by the hard link below, once its other
   * name is deleted, sometimes refuses every replacement for good, so waiting cannot help. It can still be renamed:
   * after two plain retries it is moved aside first, and put back if the new file cannot take its place.
   */
  const replace = async (temp: string, attempt: number) => {
    try { return await fs.rename(temp, file) } catch (error) {
      if (attempt < PLAIN_RETRIES || !LOCK_CODES.has((error as NodeJS.ErrnoException).code ?? "")) throw error
    }
    const aside = `${file}.${randomUUID()}.old`
    await fs.rename(file, aside)
    try { await fs.rename(temp, file) } catch (error) {
      await fs.rename(aside, file)
      throw error
    }
    try { await fs.rm(aside, { force: true }) } catch { /* the new identity is saved */ }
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
          await replace(temp, attempt)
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
