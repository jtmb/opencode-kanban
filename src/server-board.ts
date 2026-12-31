import { BoardError, defaultEnv } from "./board"
import { applyPanelOp, type PanelOp } from "./board-ops"
import { applyImport, exportBoard, parseBoardFile, remapSessions, type ImportMode, type SessionRemap } from "./board-transfer"
import { decodeBoard, emptyBoard, type Board } from "./model"
import { BoardConflict, importLegacyIntoExisting, read, requireReplica, resolveConflict, write, uploadIfAbsent, type ServerStore } from "./server-store"
import { bindingKey } from "./sync/config"
import { safeConflict } from "./sync/changes"
import { boardProjectKey } from "./project-key"
import { panelEntry } from "./server-store"
import { panelSummary } from "./panel-summary"
import { activityFor } from "./board"
import { deliveryPass, passKey } from "./delivery-pass"
import { randomUUID } from "node:crypto"
export { boardProjectKey } from "./project-key"

export type BoardIdentity = { projectID: string; actor: string }
export type BoardChanged = { projectID: string; version: number }

export function authorSlug(title: string) {
  return title.split(" | ", 1)[0]!.trim()
}

export function boardIdentity(session: { projectID: string; title?: string; location: { directory: string } }, sessionID: string): BoardIdentity {
  return { projectID: boardProjectKey(session.projectID, session.location.directory), actor: authorSlug(session.title ?? "") || sessionID }
}

// A burst of hook writes can beat several tries in a row; the pause lets it pass. At most about two seconds in all.
const EDIT_TRIES = 12
const pause = (attempt: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.random() * 30 * attempt))

export function serverBoard(store: ServerStore, changed: (event: BoardChanged) => Promise<void>, wake: (projectID: string) => void = () => {},
  hooks?: { committed(id: string): Promise<boolean>; enqueue(id: string): import("./server-store").QueueEdit | undefined }) {
  async function dispatch(id: string) {
    if (!hooks) return
    try { return await hooks.committed(id) }
    catch {
      console.warn("[kanban] hook dispatch failed after board commit; original edit retained")
      return true // earlier actions may have committed before a later failure
    }
  }
  // Only the last reversible panel edit per project. Never send a whole undo document to Desktop.
  const undo = new Map<string, { token: string; version: number; actor: string; doc: string }>()
  async function emit(projectID: string, version: number) {
    wake(projectID)
    try {
      await changed({ projectID, version })
    } catch (error) {
      // A notification failure must not look like a failed durable write.
      console.warn("[kanban] board change notification unavailable", error)
    }
  }
  return {
    async syncConflicts(projectID: string) {
      const current = await read(store, projectID)
      const sync = current?.sync
      const recoverable = new Set(sync?.recovery.map((op) => op.id))
      return { projectID, version: current?.version ?? 0, conflicts: (sync?.conflicts ?? []).slice(-50).reverse().map((input) => {
        const { id, entity, field, kept, attempted, reason, actor, createdAt } = safeConflict(input, sync?.checkout)
        return { id, entity, field, kept, attempted, reason, actor, createdAt, canReapply: recoverable.has(input.opId) }
      }) }
    },
    async read(projectID: string, panel?: boolean, known?: number, history?: string) {
      if (hooks) await dispatch(projectID)
      if (panel) {
        const entry = await panelEntry(store, projectID, history === undefined ? known : undefined)
        if (!entry) return { projectID, doc: null }
        const meta = { projectID, version: entry.version, legacyImported: entry.legacyImported }
        if (entry.error) return { ...meta, doc: entry.doc }
        // The card's last passing delivery_check, so its window can show what was done about docs and memory.
        const pass = history === undefined ? undefined : deliveryPass(await store.get(passKey(history)))
        if (history !== undefined) return { ...meta, doc: JSON.stringify({
          check: pass ? { at: pass.at, behaviour: pass.behaviour, docs: pass.docs, docsReason: pass.docsReason,
            decisions: pass.decisions, decisionsReason: pass.decisionsReason } : null,
          comments: entry.board.comments.filter(c => c.cardId === history),
          activity: activityFor(entry.board, history).slice(0, 50),
        }) }
        return { ...meta, ...panelSummary(entry.board) }
      }
      const current = await read(store, projectID)
      return current ? { projectID, doc: current.doc, version: current.version, legacyImported: current.legacyImported } : { projectID, doc: null }
    },
    async get(projectID: string) {
      const current = await read(store, projectID)
      if (current?.error) throw new BoardError(current.error)
      return current?.board ?? emptyBoard()
    },
    async upload(projectID: string, doc: string) {
      const result = await uploadIfAbsent(store, projectID, doc)
      if (result.uploaded) await emit(projectID, result.version)
      return result
    },
    async importLegacy(projectID: string, doc: string) {
      const result = await importLegacyIntoExisting(store, projectID, doc)
      await emit(projectID, result.version)
      return result
    },
    async mutate({ projectID, actor }: BoardIdentity, op: PanelOp, expectedVersion: number, panel?: boolean, reversible?: boolean) {
      const current = await read(store, projectID)
      if ((current?.version ?? 0) !== expectedVersion) throw new BoardConflict()
      if (panel && op.kind === "undo") {
        const slot = undo.get(projectID)
        if (!slot || slot.actor !== actor || slot.version !== expectedVersion || slot.token !== op.doc) throw new BoardConflict()
        op = { kind: "undo", doc: slot.doc }
      }
      if (op.kind === "resolveSyncConflict") {
        const config = current?.sync?.config
        if (!config) throw new BoardError("This board has no saved sync connection.")
        let result = await resolveConflict(store, projectID, { binding: bindingKey(requireReplica(config)), id: op.id, action: op.action, expectedVersion }, hooks?.enqueue(projectID))
        if (!result) throw new BoardConflict()
        if (result.changed) {
          await emit(projectID, result.version)
          if (result.hookQueue?.length && await dispatch(projectID)) {
            const latest = await read(store, projectID).catch(() => undefined)
            if (latest && !latest.error && latest.version > result.version) result = { ...latest, changed: true }
          }
        }
        else wake(projectID)
        return { ...(panel ? panelSummary(decodeBoard(result.doc).board) : { doc: result.doc }), version: result.version, ...(result.legacyImported && { legacyImported: true }) }
      }
      let next: Board
      if (op.kind === "reset") {
        if (!current?.error) throw new BoardError("Only an unreadable board can be reset.")
        next = emptyBoard()
      } else {
        if (current?.error) throw new BoardError(current.error)
        if (op.kind === "undo" || op.kind === "import") {
          const decoded = decodeBoard(op.doc)
          if (decoded.error) throw new BoardError(decoded.error)
          next = decoded.board
          // An RPC document is not a source of session identity. Keep attribution
          // only for comments whose authored content still matches the server copy.
          const comments = new Map(current?.board.comments.map((comment) => [comment.id, comment]))
          for (const comment of next.comments) {
            const saved = comments.get(comment.id)
            delete comment.sessionID
            if (saved?.sessionID && saved.cardId === comment.cardId && saved.kind === comment.kind && saved.body === comment.body &&
                saved.author === comment.author && saved.createdAt === comment.createdAt && saved.editedAt === comment.editedAt &&
                saved.parentId === comment.parentId) {
              comment.sessionID = saved.sessionID
            }
          }
        } else {
          next = applyPanelOp(current?.board ?? emptyBoard(), op, defaultEnv(actor))
        }
      }
      const result = await write(store, projectID, next, expectedVersion, undefined, {
        actor, ...(op.kind === "undo" && { restore: op.doc }),
      }, op.kind === "import" || op.kind === "reset" || op.kind === "undo" ? undefined : hooks?.enqueue(projectID))
      const token = panel && reversible && result.version !== expectedVersion ? randomUUID() : undefined
      if (result.version !== expectedVersion) {
        undo.delete(projectID)
        if (token) {
          if (undo.size >= 4) undo.delete(undo.keys().next().value!)
          undo.set(projectID, { token, actor, version: result.version, doc: current?.doc ?? JSON.stringify(emptyBoard()) })
        }
        await emit(projectID, result.version)
        if (op.kind !== "import" && op.kind !== "reset" && op.kind !== "undo") {
          if (result.hookQueue?.length && await dispatch(projectID)) {
            const latest = await read(store, projectID).catch(() => undefined)
            if (latest && !latest.error && latest.version > result.version) {
              if (undo.get(projectID)?.token === token) undo.delete(projectID)
              return { ...(panel ? panelSummary(latest.board) : { doc: latest.doc }),
                version: latest.version, ...(latest.legacyImported && { legacyImported: true }) }
            }
          }
        }
      }
      // The RPC output schema makes legacyImported an optional key: present must be a boolean, so an undefined value
      // fails host validation ("Expected boolean at legacyImported") even though the write succeeded. Omit it instead.
      if (panel) return { ...panelSummary(next), version: result.version, ...(result.legacyImported && { legacyImported: true }), ...(token && { token }) }
      return { doc: result.doc, version: result.version, ...(result.legacyImported && { legacyImported: true }) }
    },
    /** Swarm card 06.5: this project's board as a board file, for a project move. */
    async moveExport(projectID: string, label: string | null) {
      const current = await read(store, projectID)
      if (current?.error) throw new BoardError(current.error)
      const board = current?.board ?? emptyBoard()
      return { projectID, doc: exportBoard(board, { label }), version: current?.version ?? 0, cards: board.cards.length }
    },
    /**
     * Swarm card 06.5: a moved project's board file into this project, as one version-checked write. Chat references
     * follow the move's ID map; a comment keeps its author session only when that session exists on this server (a
     * board file is not a source of session identity). A board with cards is never replaced without a choice: without
     * `mode`, a non-empty board answers `choose` and nothing is written.
     */
    async moveImport(projectID: string, input: {
      doc: string; mode?: ImportMode; remap?: SessionRemap; expectedVersion?: number; actor: string
      exists: (sessionID: string) => Promise<boolean>
    }) {
      const parsed = parseBoardFile(input.doc)
      if (!parsed.ok) throw new BoardError(parsed.error)
      const current = await read(store, projectID)
      if (current?.error) throw new BoardError(current.error)
      const version = current?.version ?? 0
      if (input.expectedVersion !== undefined && input.expectedVersion !== version) throw new BoardConflict()
      const here = current?.board ?? emptyBoard()
      if (here.cards.length && !input.mode) return { status: "choose" as const, projectID, version, existingCards: here.cards.length }
      if (here.cards.length && input.expectedVersion === undefined) throw new BoardConflict()
      const remapped = input.remap ? remapSessions(parsed.board, input.remap) : { board: parsed.board, links: 0, comments: 0 }
      let unattributed = 0
      const known = new Map<string, boolean>()
      for (const comment of remapped.board.comments) {
        if (comment.sessionID === undefined) continue
        if (!known.has(comment.sessionID)) known.set(comment.sessionID, await input.exists(comment.sessionID).catch(() => false))
        if (!known.get(comment.sessionID)) { delete comment.sessionID; unattributed++ }
      }
      const next = applyImport(here, remapped.board, input.mode ?? "replace")
      const result = await write(store, projectID, next, version, undefined, { actor: input.actor })
      if (result.version !== version) await emit(projectID, result.version)
      return {
        status: "imported" as const, projectID, version: result.version, mode: input.mode ?? "replace",
        cards: next.cards.length, columns: next.columns.length, comments: next.comments.length, links: next.links.length,
        remappedLinks: remapped.links, remappedComments: remapped.comments, unattributed,
      }
    },
    async edit<T>({ projectID }: BoardIdentity, apply: (board: Board) => { board: Board; result: T }) {
      for (let attempt = 0; ; attempt++) {
        const current = await read(store, projectID)
        if (current?.error) throw new BoardError(current.error)
        const next = apply(current?.board ?? emptyBoard())
        try {
          const expectedVersion = current?.version ?? 0
          const saved = await write(store, projectID, next.board, expectedVersion, undefined, undefined, hooks?.enqueue(projectID))
          if (saved.version !== expectedVersion) {
            await emit(projectID, saved.version)
            if (saved.hookQueue?.length) await dispatch(projectID)
          }
          return next.result
        } catch (error) {
          if (!(error instanceof BoardConflict) || attempt >= EDIT_TRIES - 1) throw error
          await pause(attempt)
        }
      }
    },
  }
}

export type ServerBoard = ReturnType<typeof serverBoard>
