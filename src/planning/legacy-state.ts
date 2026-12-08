import fs from "node:fs/promises"
import { createHash } from "node:crypto"
import { isAbsolute } from "node:path"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { expandPath } from "../paths"
import { projectRelative } from "./check"

export const STATE_PREFIX = "delivery-check.state."
const LIMIT = 4 * 1024 * 1024
const ROW_LIMIT = 10_000
type Storage = Plugin.Context["storage"]
type Pending = { paths: string[]; updated: number }
type Row = Pending & { sessionID: string }
export type DeliveryState = Pending & {
  checked: [path: string, at: number][]
  legacyDigest: string | null
}

function pendingState(value: unknown): Pending {
  const data = value as Partial<Pending> | undefined
  return {
    paths: Array.isArray(data?.paths) ? [...new Set(data.paths.filter((path): path is string => typeof path === "string" && path.length > 0))] : [],
    updated: typeof data?.updated === "number" && Number.isFinite(data.updated) ? data.updated : 0,
  }
}

export function deliveryState(value: unknown): DeliveryState {
  const data = value as Partial<DeliveryState> | undefined
  return {
    ...pendingState(value),
    checked: Array.isArray(data?.checked) ? data.checked.filter(entry =>
      Array.isArray(entry) && typeof entry[0] === "string" && Number.isFinite(entry[1]),
    ) : [],
    legacyDigest: typeof data?.legacyDigest === "string" ? data.legacyDigest : null,
  }
}

function snapshotPath(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("A migration file path is required")
  const path = value.trim()
  if (!isAbsolute(path) && !/^~[/\\]/.test(path)) {
    throw new Error("The migration file path must be absolute or home-relative")
  }
  return expandPath(path)
}

function decodeSnapshot(text: string): Row[] {
  const value = JSON.parse(text)
  if (value?.version !== 1 || !Array.isArray(value.rows) || value.rows.length > ROW_LIMIT) {
    throw new Error("Invalid migration snapshot")
  }
  const ids = new Set<string>()
  return value.rows.map((row: any) => {
    if (typeof row?.sessionID !== "string" || !/^ses_[A-Za-z0-9]{1,128}$/.test(row.sessionID)
      || ids.has(row.sessionID) || !Number.isFinite(row.updated) || row.updated < 0
      || !Array.isArray(row.paths) || !row.paths.length
      || row.paths.some((path: unknown) => typeof path !== "string" || !path)) {
      throw new Error("Invalid migration row")
    }
    ids.add(row.sessionID)
    return { sessionID: row.sessionID, ...pendingState(row) }
  })
}

/** Run only under the legacy plugin ID. The original rows are never modified. */
export const exportLegacyState = (storage: Storage, file: unknown) => Effect.gen(function* () {
  const path = snapshotPath(file)
  const rows: Row[] = []
  let after: string | undefined
  let pages = 0
  do {
    if (++pages > ROW_LIMIT) throw new Error("Legacy storage scan exceeded its page limit")
    const page = yield* storage.scan({ prefix: STATE_PREFIX, after, limit: 100 })
    for (const { key, value } of page.entries) {
      const pending = pendingState(value)
      if (!key.startsWith(STATE_PREFIX) || !pending.paths.length) continue
      rows.push({ sessionID: key.slice(STATE_PREFIX.length), ...pending })
      if (rows.length > ROW_LIMIT) throw new Error("Legacy storage exceeded its row limit")
    }
    if (page.next && page.next === after) throw new Error("Legacy storage scan cursor did not advance")
    after = page.next
  } while (after)
  const text = JSON.stringify({ version: 1, rows })
  if (Buffer.byteLength(text) > LIMIT) throw new Error("Legacy migration file is too large")
  decodeSnapshot(text)
  // Exclusive creation prevents a repeat reload from replacing the reviewed transfer.
  yield* Effect.tryPromise(() => fs.writeFile(path, text, { flag: "wx", mode: 0o600 }))
  return rows.length
})

/** Run before registration at the target location, with only the migration bridge active as exporter. */
export const importLegacyState = (
  storage: Storage,
  file: unknown,
  sessionDirectory: (sessionID: string) => Effect.Effect<string>,
  syncReminder: (sessionID: string, count: number) => Effect.Effect<void>,
) => Effect.gen(function* () {
  const path = snapshotPath(file)
  const data = yield* Effect.tryPromise(async () => {
    const handle = await fs.open(path, "r")
    try {
      const buff = Buffer.alloc(LIMIT + 1)
      let bytes = 0
      while (bytes < buff.length) {
        const read = await handle.read(buff, bytes, buff.length - bytes, bytes)
        if (!read.bytesRead) break
        bytes += read.bytesRead
      }
      if (bytes > LIMIT) throw new Error("Legacy migration file is too large")
      return buff.subarray(0, bytes)
    } finally {
      await handle.close()
    }
  })
  const digest = createHash("sha256").update(data).digest("hex")
  const rows = decodeSnapshot(data.toString("utf8"))
  let imported = 0
  for (const { sessionID, paths, updated } of rows) {
    const key = STATE_PREFIX + sessionID
    const state = deliveryState(yield* storage.get(key))
    if (state.legacyDigest !== digest) {
      // Old session-wide clear times don't tell us which paths were checked.
      const checked = new Map(state.checked)
      const root = checked.size > 0 ? yield* sessionDirectory(sessionID) : undefined
      const pending = root === undefined ? paths : paths.filter(path =>
        (checked.get(projectRelative(root, path)) ?? -1) < updated,
      )
      state.paths = [...new Set([...state.paths, ...pending])]
      state.updated = Math.max(state.updated, updated)
      state.legacyDigest = digest
      // Commit the merge and its replay marker in one write. A later check
      // clears paths in this same row while retaining the marker.
      yield* storage.set(key, state)
      imported += 1
    }
    // Also retry reminder updates on replay, using the current pending count.
    yield* syncReminder(sessionID, state.paths.length)
  }
  return imported
})
