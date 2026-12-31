// A board is stored under its project's id, and OpenCode can give the same folder a new id: the first commit becomes
// the repository address once a remote is added, a changed remote changes it, and OpenCode 2.7.0 began to write that
// address in lowercase (2026-12-30: a 129-card board opened empty). This brings the board along. The old copy stays.
import { createHash } from "node:crypto"
import { applyImport } from "./board-transfer"
import { encodeBoard } from "./model"
import { pathKey } from "./project-rows"
import { exclusive, read, type StoredBoard } from "./server-store"
import type { GitRunner } from "./sync/repo-local"

type ServerStore = { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> }
/** Everything besides the board that belongs to a project id. */
const HOOK_KEYS = ["hooks", "hookRuns", "hookReservations", "hookWaiting", "hookWebhook"]
/**
 * The last project id a folder had, and the repository's first commit then (null outside a repository). `waiting` holds
 * earlier ids whose board could not be taken yet; each start tries them again.
 */
type Place = { id: string; root: string | null; waiting?: string[] }

/** The ids OpenCode makes from a repository address: 2.7.0 and later in lowercase, earlier as it is written. */
export function addressIds(remote: string): string[] {
  let host: string, path: string
  const value = remote.trim()
  try {
    const url = new URL(value)
    if (url.protocol === "file:") return []
    host = url.hostname
    path = url.pathname
  } catch {
    const scp = value.match(/^(?:[^@/:]+@)?([^/:]+):(.+)$/)
    if (!scp) return []
    host = scp[1]!
    path = scp[2]!
  }
  path = path.replace(/^\/+/, "").replace(/\.git\/?$/, "").replace(/\/+$/, "")
  if (!host || !path) return []
  const id = (name: string) => createHash("sha1").update(`git-remote:${host.toLowerCase()}/${name}`).digest("hex")
  return [...new Set([id(path), id(path.toLowerCase())])]
}

const carriedKey = (projectID: string) => `carried:${projectID}`
const carried = async (store: ServerStore, projectID: string) => {
  const saved = await store.get(carriedKey(projectID))
  return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === "string") : []
}

/**
 * Returns false when nothing could be taken: an unreadable board, or a target connected to GitHub Sync.
 *
 * Brings the board saved under `from` to `to`. An empty or absent board takes it whole; a board that already has other
 * cards gets the missing ones, once. `last` says `from` was this folder's id until now, so after a switch back and
 * forth the board used last wins. A board connected to GitHub Sync is never changed. `sure` says `from` can only be
 * this project, so its chats belong here even when it had no board.
 */
export async function carryBoard(store: ServerStore, from: string, to: string, last: boolean, sure = true) {
  // One lock for the board and its hook settings: another window of this project can save either meanwhile.
  return exclusive(to, async () => {
    if (!await takeBoard()) return false
    for (const key of HOOK_KEYS) {
      const saved = await store.get(`${key}:${from}`)
      if (saved != null && await store.get(`${key}:${to}`) == null) await store.set(`${key}:${to}`, saved)
    }
    return true
  })

  async function takeBoard() {
    const [old, current, before] = [await read(store, from), await read(store, to), await carried(store, to)]
    const related = last && (before.includes(from) || (await carried(store, from)).includes(to))
    if (old?.error || current?.error || current?.sync?.config) return false
    // Taken at an earlier start: only what belongs to the hooks can still be missing.
    if (!last && before.includes(from)) return true
    if (!old || (current && !old.board.cards.length)) {
      if ((old || sure) && !before.includes(from)) await store.set(carriedKey(to), [...before, from])
      return true
    }
    // Carrying raises the version, so an older one here means an earlier start already did it.
    if (related && current && old.version <= current.version) return true
    const have = new Set(current?.board.cards.map((card) => card.id))
    const whole = related || !have.size
    if (whole || old.board.cards.some((card) => !have.has(card.id))) {
      const hooksHere = await store.get(`hooks:${to}`) != null
      const next: StoredBoard = {
        doc: whole ? old.doc : encodeBoard(applyImport(current!.board, old.board, "merge")),
        version: Math.max(current?.version ?? 0, old.version) + 1,
        ...((whole ? old : current!).legacyImported && { legacyImported: true }),
        ...(whole ? old.hookDue && { hookDue: old.hookDue } : current!.hookDue && { hookDue: current!.hookDue }),
        // A queued job names a revision of the hook settings, so it only comes with them.
        ...(whole ? !hooksHere && old.hookQueue && { hookQueue: old.hookQueue } : current!.hookQueue && { hookQueue: current!.hookQueue }),
      }
      await store.set(`board.${to}`, next)
      console.warn(`[kanban] this project's id changed; ${old.board.cards.length} cards came along from its earlier id`)
    }
    if (!before.includes(from)) await store.set(carriedKey(to), [...before, from])
    return true
  }
}

/** Run once when a folder's board starts. Returns the earlier ids whose chats now belong to this board. */
export async function bringBoard(store: ServerStore, projectID: string, directory: string, git: GitRunner): Promise<string[]> {
  try {
    const ask = async (...args: string[]) => {
      const answer = await git(args, directory)
      return answer.code === 0 ? answer.stdout.trim() : ""
    }
    const root = (await ask("rev-list", "--max-parents=0", "HEAD")).split(/\s+/)[0] || null
    const placeKey = `place:${pathKey(directory)}`
    const place = await store.get(placeKey) as Place | undefined
    // Another repository put in the same folder is another project.
    const same = place && (place.root === null || place.root === root) ? place : undefined
    const last = same && same.id !== projectID ? same.id : undefined
    const tried = new Map<string, boolean>()
    if (last) tried.set(last, await carryBoard(store, last, projectID, true))
    for (const id of same?.waiting ?? []) {
      if (id !== projectID && !tried.has(id)) tried.set(id, await carryBoard(store, id, projectID, false))
    }
    for (const id of addressIds(await ask("remote", "get-url", "origin"))) {
      if (id !== projectID && !tried.has(id)) await carryBoard(store, id, projectID, false)
    }
    // Before the repository had a remote, its id was the first commit. A copy of the repository has the same one, so
    // the first project that uses or takes that board keeps it.
    if (root) {
      await exclusive(`firstCommit:${root}`, async () => {
        if (await store.get(`firstCommit:${root}`) != null) return
        if (root === projectID || (tried.get(root) ?? await carryBoard(store, root, projectID, false, false))) {
          await store.set(`firstCommit:${root}`, projectID)
        }
      })
    }
    const waiting = [...tried].filter(([, taken]) => !taken).map(([id]) => id)
    if (place?.id !== projectID || place.root !== root || (place.waiting ?? []).join() !== waiting.join()) {
      await store.set(placeKey, { id: projectID, root, ...(waiting.length && { waiting }) })
    }
  } catch {
    // No Git, or a folder that is gone: the board opens as before, and the next start tries again.
  }
  return carried(store, projectID).catch(() => [])
}
