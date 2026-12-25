// Per-project board storage on top of host plugin storage. Host-free so it can be tested with a fake store.
import { Schema } from "effect"
import { type Board, decodeBoard, encodeBoard, type Decoded } from "./model"

/** One stored value per `{ server, directory }`: the board document as JSON text. */
export const BoardStoreSchema = Schema.Struct({ doc: Schema.String })
export const BOARD_STORE_INITIAL = { doc: "" }
export const BOARD_STORE_KEY = "board"

/** Minimal view of the host's `Persisted<T>`. */
export interface PersistedLike<T> {
  readonly value: T | undefined
  update(mutate: (draft: T) => void): void
}

// Project locations and saved preferences are host-free modules that the 2.6 GUI compiles in (gui-core.ts).
export * from "./location"
export * from "./prefs"

export interface BoardHandle {
  /** False until the host has loaded the stored value. */
  ready(): boolean
  /** The decoded board, an error when the stored text cannot be read, and the raw text. */
  read(): Decoded & { raw: string }
  /** Writes a board. Refuses (returns false) while the stored value is unreadable, so it is never overwritten. */
  write(board: Board): boolean
  /** Replaces an unreadable stored value with a fresh board, after the user exported it. */
  reset(board: Board): void
}

export function boardHandle(store: PersistedLike<{ doc: string }>): BoardHandle {
  let cacheRaw: string | undefined
  let cache: Decoded | undefined
  const read = () => {
    const raw = store.value?.doc ?? ""
    if (raw !== cacheRaw || !cache) {
      cacheRaw = raw
      cache = decodeBoard(raw)
    }
    return { ...cache, raw }
  }
  return {
    ready: () => store.value !== undefined,
    read,
    write(board) {
      if (store.value === undefined) return false
      if (read().error) return false
      const doc = encodeBoard(board)
      store.update((draft) => {
        draft.doc = doc
      })
      return true
    },
    reset(board) {
      const doc = encodeBoard(board)
      store.update((draft) => {
        draft.doc = doc
      })
    },
  }
}

/** The global `prefs` store value: the preferences as JSON text (decoded by `decodePrefs` in prefs.ts). */
export const PrefsSchema = Schema.Struct({ json: Schema.String })
