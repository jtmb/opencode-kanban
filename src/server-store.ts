import { assertParent, BoardError, INVERSE_LINK } from "./board"
import { decodeBoard, emptyBoard, encodeBoard, type Board } from "./model"
import { applyOps, changeEntityToken, diffBoards, operationActor, reapplyChange, safeConflict, type Conflict, type PendingOp } from "./sync/changes"
import { bindingKey, syncIdentifier, targetKey, validateConfig, type BoundSyncConfig, type SyncConfig } from "./sync/config"
import { carryBlocked, localBoard, privateBackup } from "./sync/local"
import { equal, projectBoard, type Quarantine, type SharedBoard } from "./sync/projection"
import { identityStore, type IdentityStore } from "./sync/identity"
import { isAccepted, newOpId, operationId, receiptFor, type Accepted } from "./sync/receipts"
import { preservesReceipts } from "./sync/epochs"

export type SyncReceipt = { head: string | null; opIds: string[] }
export type SyncState = {
  pending: PendingOp[]
  conflicts: Conflict[]
  receipt: SyncReceipt
  config?: SyncConfig
  nextSeq: number
  checkout?: string
  /** Base at receipt.head, never the optimistic working copy. */
  remote?: SharedBoard
  accepted?: Accepted
  /** Previous IDs of rekeyed pending edits; local only, in case an old request lands late. */
  pendingAliases?: Record<string, string[]>
  cooldownUntil?: number
  /** Legacy sequencing only; never used as proof of acceptance. */
  checkpoints?: Record<string, number>
  installIdentity?: 1
  captured?: SharedBoard
  recovery: PendingOp[]
  resolvedConflicts: string[]
  quarantined: Quarantine[]
  privateBackups: NonNullable<ReturnType<typeof privateBackup>>[]
  setupBackup?: { doc: string; version: number }
  /** Highest sequence ever handed to the publisher, including uncertain outcomes. */
  sendThrough?: number
  undo?: { doc: string; version: number; actor: string; opIds: string[]; startSeq: number; head: string | null; captured: SharedBoard }
}
export type HookWork = {
  id: string; revision: number; hookId: string; event: import("./hooks-events").BoardEvent
  chain: string[]; cursor: number
}
type DueStamp = { cardId: string; dueDate: string }
export type StoredBoard = { doc: string; version: number; legacyImported?: boolean; sync?: SyncState; hookQueue?: HookWork[]; hookDue?: DueStamp[] }
export type QueueEdit = (existing: readonly HookWork[], before: Board, after: Board) => Promise<HookWork[]>
/** A private backup is a full board copy. Recovery needs the recent originals, not the whole history. */
export const MAX_PRIVATE_BACKUPS = 3
const trimPrivateBackups = (sync: SyncState | undefined) => {
  if (sync && Array.isArray(sync.privateBackups) && sync.privateBackups.length > MAX_PRIVATE_BACKUPS) {
    sync.privateBackups = sync.privateBackups.slice(-MAX_PRIVATE_BACKUPS)
  }
  return sync
}
export interface ServerStore {
  get(key: string): Promise<unknown>
  set(key: string, value: StoredBoard): Promise<void>
}

const keyFor = (projectID: string) => `board.${projectID}`

export class BoardConflict extends BoardError {
  constructor() {
    super("The board changed since it was read. Try again with the latest board.")
  }
}

export class MissingReplicaIdentity extends BoardError {
  constructor() {
    super("This saved sync connection is missing its copy ID. Rebind it in Kanban sync settings before sharing edits.")
  }
}

export class ReplicaReconciliationRequired extends BoardError {
  constructor() {
    super("Kanban could not verify the shared board and its receipts. Queued edits are unchanged; nothing was published.")
  }
}

export function requireReplica(config: SyncConfig): BoundSyncConfig {
  const id = config.replica?.id
  if (!syncIdentifier(id)) throw new MissingReplicaIdentity()
  return { ...config, replica: { id, name: config.replica.name } }
}

function decodeEntry(value: unknown) {
  if (value === undefined) return undefined
  const { doc, version, legacyImported, sync, hookQueue, hookDue } = (value ?? {}) as Partial<StoredBoard>
  if (typeof doc !== "string" || typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
    throw new BoardError("The server's saved board entry is invalid.")
  }
  return { doc, version, legacyImported: legacyImported === true, sync, ...(hookQueue && { hookQueue }), ...(hookDue && { hookDue }), ...decodeBoard(doc) }
}

// A panel never consumes private sync state. Check the revision before parsing the document.
export async function panelEntry(store: ServerStore, projectID: string, known?: number) {
  const raw = await store.get(keyFor(projectID))
  if (known !== undefined && known > 0 && (raw as StoredBoard | undefined)?.version === known) return undefined
  return decodeEntry(raw)
}

export async function read(store: ServerStore, projectID: string) {
  const entry = decodeEntry(await store.get(keyFor(projectID)))
  if (!entry) return undefined
  const { sync, ...board } = entry
  return { ...board, ...(sync && { sync: structuredClone(trimPrivateBackups(sync)) }) }
}

// The store may lend us its own objects. Snapshot only the binding and shape
// evidence before yielding to the identity and settings reads.
export async function readMovedAuthorization(store: ServerStore, projectID: string) {
  const sync = decodeEntry(await store.get(keyFor(projectID)))?.sync
  if (!sync) return undefined
  const base = sync.remote
  return {
    config: structuredClone(sync.config),
    head: typeof sync.receipt?.head === "string" ? sync.receipt.head : null,
    hasOpIds: Array.isArray(sync.receipt?.opIds),
    hasRemoteBoard: !!base &&
      [base.columns, base.cards, base.comments, base.activity, base.links, base.customFieldDefs].every(Array.isArray),
  }
}

// The host provides get/set, not CAS. Serialize the compare-and-set across plugin
// setups in this server process, including competing first writes and uploads.
const writesKey = Symbol.for("opencode-kanban.store.writes.v1")
const host = globalThis as typeof globalThis & { [writesKey]?: Map<string, Promise<unknown>> }
const writes = host[writesKey] ??= new Map<string, Promise<unknown>>()
export async function exclusive<T>(projectID: string, fn: () => Promise<T>): Promise<T> {
  const next = (writes.get(projectID) ?? Promise.resolve()).catch(() => {}).then(fn)
  writes.set(projectID, next)
  try {
    return await next
  } finally {
    if (writes.get(projectID) === next) writes.delete(projectID)
  }
}

type Current = NonNullable<Awaited<ReturnType<typeof read>>>
type Mutation = StoredBoard & { changed: boolean }
const persisted = ({ doc, version, legacyImported, sync, hookQueue, hookDue }: StoredBoard): StoredBoard =>
  ({ doc, version, ...(hookDue?.length && { hookDue }), ...(hookQueue?.length && { hookQueue }), ...(legacyImported && { legacyImported }), ...(sync && { sync: trimPrivateBackups(sync) }) })

export function scheduleDue(store: ServerStore, projectID: string,
  select: (board: Board, previous: DueStamp[]) => { seen: DueStamp[]; jobs: HookWork[] }) {
  return exclusive(projectID, async () => {
    const current = await read(store, projectID)
    if (!current || current.error) return false
    if (current.hookQueue?.length) return true
    const { seen, jobs } = select(current.board, current.hookDue ?? [])
    if (jobs.length || seen.length !== (current.hookDue?.length ?? 0)) {
      await store.set(keyFor(projectID), persisted({ ...current, hookDue: seen, hookQueue: jobs }))
    }
    return jobs.length > 0
  })
}

export function acknowledgeHook(store: ServerStore, projectID: string, id: string) {
  return exclusive(projectID, async () => {
    const current = await read(store, projectID)
    if (!current || current.hookQueue?.[0]?.id !== id) throw new BoardConflict()
    await store.set(keyFor(projectID), persisted({ ...current, hookQueue: current.hookQueue.slice(1) }))
  })
}

// Serialize settings changes with writers that are choosing a hook revision.
export function saveHookSettings(store: ServerStore, projectID: string, save: () => Promise<void>) {
  return exclusive(projectID, async () => {
    if ((await read(store, projectID))?.hookQueue?.length) throw new BoardConflict()
    await save()
  })
}
const record = (current: Current): StoredBoard => persisted(current)
const ownCheckpoint = (checkpoints: Readonly<Record<string, number>> | undefined, id: string) =>
  checkpoints && Object.hasOwn(checkpoints, id) ? checkpoints[id]! : 0

function capture(sync: SyncState, before: Board, after: Board, createdAt: string, panel?: { actor: string; doc: string; version: number }): SyncState {
  const { checkout } = sync
  if (!sync.config) return sync
  const config = requireReplica(sync.config)
  const previous = sync.captured ?? projectBoard(before, checkout).board
  const projected = projectBoard(after, checkout)
  const captured = carryBlocked(projected.board, previous, projected.quarantined)
  const blocked = new Set(projected.quarantined.map((q) => `${q.entity}:${q.id}`))
  // Don't send a cascade delete whose dependent data is hidden, or a move between
  // columns whose local definitions failed publication screening.
  const changes = diffBoards(previous, captured).filter((op) => !blocked.has(changeEntityToken(op)))
  const startSeq = Math.max(sync.nextSeq, ownCheckpoint(sync.checkpoints, config.replica.id) + 1)
  let seq = startSeq
  const pending = changes.map((op): PendingOp => ({
    ...op, id: newOpId(config.replica.id, seq), seq: seq++, actor: operationActor(config.replica.name, checkout), createdAt,
  }))
  return { ...sync, captured, nextSeq: seq, quarantined: projected.quarantined, pending: [...sync.pending, ...pending],
    undo: panel && { ...panel, captured: previous, head: sync.receipt.head, startSeq, opIds: pending.map((op) => op.id) } }
}

type PanelUndo = { actor: string; restore?: string }
export function write(store: ServerStore, projectID: string, board: Board, expectedVersion: number, createdAt?: string, panel?: PanelUndo, enqueue?: QueueEdit): Promise<StoredBoard> {
  return exclusive(projectID, async () => {
    const current = await read(store, projectID)
    if ((current?.version ?? 0) !== expectedVersion) throw new BoardConflict()
    if (current?.sync?.config && current.error) throw new BoardError("Export the saved sync state before repairing an unreadable bound board.")
    if (current?.sync?.config) requireReplica(current.sync.config)
    if (current?.sync?.config && panel?.restore !== undefined) {
      const sync = current.sync, undo = sync.undo
      const supplied = decodeBoard(panel.restore)
      if (!undo || undo.version !== expectedVersion || undo.actor !== panel.actor || supplied.error ||
          !equal(supplied.board, decodeBoard(undo.doc).board)) throw new BoardConflict()
      const refuse = () => { throw new BoardError("This change was already shared; it cannot be undone from here.") }
      if (!undo.opIds) return refuse() // Older undo records did not track the exact captured batch.
      const ids = new Set(undo.opIds)
      const first = sync.pending.length - ids.size
      if (first < 0 || sync.nextSeq !== undo.startSeq + ids.size || sync.pending.slice(first).some((op) =>
        !ids.has(op.id) || sync.receipt.opIds.includes(op.id) || confirmedIds(sync, sync.accepted, op.id).length ||
          op.seq <= (sync.sendThrough ?? 0))) return refuse()
      const pending = sync.pending.slice(0, first)
      if (undo.head !== sync.receipt.head && (!sync.remote ||
          !equal(applyOps(sync.remote, pending, knownReceiptIds(sync)).board, undo.captured))) return refuse()
      sync.pending = pending
      if (sync.pendingAliases) for (const id of ids) delete sync.pendingAliases[id]
      // Reuse only the unsent tail we just removed, with fresh operation IDs.
      sync.nextSeq = undo.startSeq
      sync.captured = undo.captured
      sync.quarantined = projectBoard(board, sync.checkout).quarantined
      delete sync.undo
      const next = { ...record(current), doc: encodeBoard(board), version: expectedVersion + 1 }
      await store.set(keyFor(projectID), next)
      return next
    }
    // Keep the pre-sync write contract for unbound boards.
    if (current?.sync?.config && !current.error && equal(current.board, board)) {
      if (!enqueue || !current.hookQueue?.length) return record(current)
      // An idempotent action on a synced board can advance the queue without
      // changing the board version or creating a sync operation.
      const next = persisted({ ...current, hookQueue: await enqueue(current.hookQueue, current.board, board) })
      await store.set(keyFor(projectID), next)
      return next
    }
    const sync = current?.sync && capture(current.sync, current.board, board, createdAt ?? new Date().toISOString(),
      panel && { doc: current.doc, version: expectedVersion + 1, actor: panel.actor })
    const hookQueue = enqueue ? await enqueue(current?.hookQueue ?? [], current?.board ?? emptyBoard(), board) : current?.hookQueue
    const next = { doc: encodeBoard(board), version: expectedVersion + 1, ...(current?.hookDue && { hookDue: current.hookDue }), ...(hookQueue?.length && { hookQueue }), ...(current?.legacyImported && { legacyImported: true }), ...(sync && { sync }) }
    await store.set(keyFor(projectID), next)
    return next
  })
}

export function uploadIfAbsent(store: ServerStore, projectID: string, doc: string) {
  return exclusive(projectID, async () => {
    const current = await read(store, projectID)
    if (current) return { uploaded: false, doc: current.doc, version: current.version, legacyImported: current.legacyImported }
    const decoded = decodeBoard(doc)
    if (decoded.error) throw new BoardError(decoded.error)
    if (!decoded.board.cards.length) throw new BoardError("The old board has no cards to upload.")
    for (const comment of decoded.board.comments) delete comment.sessionID
    const next = { doc: encodeBoard(decoded.board), version: 1, legacyImported: true }
    await store.set(keyFor(projectID), next)
    return { uploaded: true, ...next }
  })
}

export function importLegacyIntoExisting(store: ServerStore, projectID: string, doc: string) {
  return exclusive(projectID, async () => {
    const current = await read(store, projectID)
    if (!current) throw new BoardError("No server board exists yet; upload the old board instead.")
    if (current.legacyImported) throw new BoardError("The old board has already been imported.")
    if (current.sync?.config) throw new BoardError("A bound board cannot import a legacy copy.")
    if (current.error) throw new BoardError(current.error)
    const legacy = decodeBoard(doc, { preserveUnknownColumns: true })
    if (legacy.error) throw new BoardError(legacy.error)
    if (!legacy.board.cards.length) throw new BoardError("The old board has no cards to import.")

    const board = current.board
    const ids = new Set(board.cards.map((card) => card.id))
    const byID = new Map(board.columns.map((column) => [column.id, column]))
    const legacyColumns = new Map(legacy.board.columns.map((column) => [column.id, column]))
    const nameKey = (name: string) => name.trim().toLowerCase()
    let imported = 0
    for (const card of legacy.board.cards) {
      if (ids.has(card.id)) continue
      const source = legacyColumns.get(card.columnId)
      let column = byID.get(card.columnId)
      if (!column && source) {
        column = board.columns.find((item) => nameKey(item.name) === nameKey(source.name))
        if (!column) {
          column = source
          board.columns.push(column)
          byID.set(column.id, column)
        }
      }
      column ??= board.columns.find((item) => !item.done)
      if (!column) throw new BoardError("The server board needs a non-done column for unmapped legacy cards.")
      board.cards.push({ ...card, columnId: column.id })
      ids.add(card.id)
      imported++
    }
    const next = { ...record(current), doc: encodeBoard(board), version: current.version + 1, legacyImported: true }
    await store.set(keyFor(projectID), next)
    return { imported, doc: next.doc, version: next.version }
  })
}

type Reconciliation = { expectedHead: string | null; head: string; board: SharedBoard; accepted: Accepted; conflicts: readonly Conflict[] }
type BindingSetup = {
  checkout?: string; checkoutOnClone?: string; expectedVersion?: number
  settingsOnly?: boolean
  seed?: { head: string; board: SharedBoard }
  join?: { head: string; board: SharedBoard; accepted: Accepted;
    opIds?: readonly string[]; conflicts?: readonly Conflict[] }
  reconcile?: Reconciliation
}

/** Internal only: the caller must already have resolved the host project and confirmed Seed or Join. */
export async function setConfig(store: ServerStore, projectID: string, input: unknown, setup?: BindingSetup,
  installation: IdentityStore = identityStore(projectID), enqueue?: QueueEdit) {
  return (await configure(store, projectID, input, setup, installation, enqueue)).config
}

/** Caller has verified the private binding, ancestry, and document at head, without publishing. */
export function reconcileBinding(store: ServerStore, projectID: string, input: SyncConfig, remote: Reconciliation,
  checkoutOnClone?: string, installation: IdentityStore = identityStore(projectID), enqueue?: QueueEdit) {
  return configure(store, projectID, input, { reconcile: remote, checkoutOnClone }, installation, enqueue)
}

function configure(store: ServerStore, projectID: string, input: unknown, setup: BindingSetup | undefined,
  installation: IdentityStore, enqueue?: QueueEdit) {
  return exclusive(projectID, async () => {
    const settings = validateConfig(input)
    const current = await read(store, projectID)
    if (current?.error) throw new BoardError("Cannot bind an unreadable board.")
    if ((setup?.seed || setup?.join || setup?.expectedVersion !== undefined) && setup.expectedVersion !== (current?.version ?? 0)) throw new BoardConflict()
    const sync = current?.sync
    if (sync?.config && targetKey(sync.config) !== targetKey(settings)) {
      throw new BoardError("The saved queue belongs to a different binding.")
    }
    if (setup?.settingsOnly) {
      // Paused and scheduling-only reloads have not checked the remote history.
      // Save display/timing settings without establishing the installation ID.
      if (!current || !sync?.config || !sync.installIdentity || !syncIdentifier(sync.config.replica.id)) throw new MissingReplicaIdentity()
      const config: BoundSyncConfig = { ...settings, replica: { ...settings.replica, id: sync.config.replica.id } }
      if (!equal(config, sync.config)) {
        sync.config = config
        await store.set(keyFor(projectID), record(current))
      }
      return { config }
    }
    if ((setup?.join || setup?.seed) && (sync?.config || sync?.pending.length)) throw new BoardError("A bound board cannot be set up again.")
    const initial: SyncState = sync ?? {
      pending: [], conflicts: [], recovery: [], resolvedConflicts: [], nextSeq: 1, receipt: { head: null, opIds: [] },
      privateBackups: [], checkout: setup?.checkout,
      quarantined: setup?.join ? [] : projectBoard(current?.board ?? emptyBoard(), setup?.checkout).quarantined,
      ...(current && { setupBackup: { doc: current.doc, version: current.version } }),
    }
    const priorConfig = sync?.config
    const priorCheckout = sync?.checkout
    const savedId = syncIdentifier(priorConfig?.replica?.id) ? priorConfig.replica.id : undefined
    const reserved = initial.pending.find((op) => op.seq <= (initial.sendThrough ?? 0))
    const recoveredId = !savedId && reserved ? operationId(reserved.id)?.replicaId : undefined
    const pulled = setup?.reconcile
    let reconciled = false
    if (pulled) {
      if (!priorConfig || initial.receipt.head !== pulled.expectedHead) throw new BoardConflict()
      if (!preservesReceipts(initial.accepted, pulled.accepted) ||
          // A legacy locally saved floor cannot prove which exact IDs GitHub accepted.
          Object.values(initial.accepted ?? {}).some((prior) => "floor" in prior && prior.floor !== 0)) {
        throw new ReplicaReconciliationRequired()
      }
      // A conditional read may already have advanced the receipt to this
      // head. An exact read can still correct the board without new receipts.
      if (initial.receipt.head !== pulled.head || !equal(initial.remote, pulled.board) || !equal(initial.accepted, pulled.accepted) ||
          initial.pending.some((op) => confirmedIds(initial, pulled.accepted, op.id).length)) {
        assertSharedBoard(pulled.board)
        withConflicts(initial, pulled.conflicts)
        recordReceipt(initial, [], pulled.head, pulled.accepted, savedId ?? recoveredId)
        initial.remote = structuredClone(pulled.board)
        reconciled = true
      }
    }
    const used = new Set(Object.keys(setup?.join?.accepted ?? pulled?.accepted ?? sync?.accepted ?? {}))
    const established = initial.installIdentity === 1
    const { replicaId: id } = await installation({
      legacyId: established ? undefined : savedId ?? recoveredId, boundId: savedId ?? recoveredId,
      name: settings.replica.name, used,
    })
    let rekeyed = false
    if (id !== savedId || initial.pending.some((op) => operationId(op.id)?.replicaId !== id)) {
      if (priorConfig && !pulled && (id !== (savedId ?? recoveredId) ||
          initial.pending.some((op) => operationId(op.id)?.replicaId !== id))) throw new ReplicaReconciliationRequired()
      const aliases = initial.pendingAliases ?? {}
      const pending = initial.pending.map((op) => {
        if (operationId(op.id)?.replicaId === id) return op
        const replacement = newOpId(id, op.seq)
        aliases[replacement] = [op.id, ...aliases[op.id] ?? []]
        delete aliases[op.id]
        return { ...op, id: replacement }
      })
      if (Object.keys(aliases).length) initial.pendingAliases = aliases
      rekeyed = pending.some((op, index) => op !== initial.pending[index])
      initial.pending = pending
      if (id !== (savedId ?? recoveredId) || rekeyed) {
        initial.nextSeq = pending.reduce((max, op) => Math.max(max, op.seq), 0) + 1
        delete initial.sendThrough
        delete initial.undo
      }
    }
    initial.installIdentity = 1
    if (priorConfig && setup?.checkout !== undefined && setup.checkout !== priorCheckout && id === savedId) {
      throw new BoardError("The saved binding uses a different checkout.")
    }
    if (setup?.checkout !== undefined) initial.checkout = setup.checkout
    else if (savedId && id !== savedId && setup?.checkoutOnClone !== undefined) initial.checkout = setup.checkoutOnClone
    const config: BoundSyncConfig = { ...settings, replica: { id, name: settings.replica.name } }
    const next: StoredBoard = {
      ...(current ? record(current) : { doc: encodeBoard(emptyBoard()), version: 1 }),
      legacyImported: true,
      sync: { ...initial, config },
    }
    const setupRemote = setup?.join ?? (setup?.seed && { ...setup.seed, accepted: {}, opIds: [], conflicts: [] })
    if (setupRemote) {
      const { head, board, accepted, opIds = [], conflicts = [] } = setupRemote
      if (Object.hasOwn(accepted, config.replica.id)) {
        throw new BoardError("This copy needs a new sync ID. That ID is already in the shared board's history.")
      }
      assertSharedBoard(board)
      next.sync!.remote = structuredClone(board)
      recordReceipt(next.sync!, opIds, head, accepted)
      next.sync!.captured = next.sync!.remote
      withConflicts(next.sync!, conflicts)
      // Joining retires the old working copy, including local proof and sessions.
      const joined = localBoard(board, emptyBoard())
      if (setup?.join && (!current || !equal(current.board, joined))) {
        next.doc = encodeBoard(joined)
        next.version = (current?.version ?? 0) + 1
      }
    }
    if (reconciled && current) {
      const board = mergeWorkingCopy(current, next.sync!)
      if (board) {
        next.doc = encodeBoard(board)
        next.version++
      }
    }
    if (reconciled || !priorConfig || !equal(config, priorConfig) || !established || rekeyed ||
        initial.checkout !== priorCheckout) {
      if (enqueue && next.version !== current?.version) {
        next.hookQueue = await enqueue(current?.hookQueue ?? [], current?.board ?? emptyBoard(), decodeBoard(next.doc).board)
      }
      await store.set(keyFor(projectID), persisted(next))
    }
    return { config, changedVersion: reconciled && current && next.version !== current.version ? next.version : undefined }
  })
}

export async function readConfig(store: ServerStore, projectID: string) {
  const config = (await read(store, projectID))?.sync?.config
  return config && requireReplica(config)
}

function bound(current: Current | undefined, binding: string): current is Current & { sync: SyncState } {
  return !!current?.sync?.config && bindingKey(requireReplica(current.sync.config)) === binding
}

function withConflicts(sync: SyncState, conflicts: readonly Conflict[], localOps: readonly PendingOp[] = sync.pending) {
  const ids = new Set([...sync.conflicts.map((c) => c.id), ...sync.resolvedConflicts])
  for (const input of conflicts) {
    const conflict = safeConflict(input, sync.checkout)
    if (ids.has(conflict.id)) continue
    ids.add(conflict.id)
    sync.conflicts.push(conflict)
    const op = localOps.find((o) => o.id === conflict.opId || sync.pendingAliases?.[o.id]?.includes(conflict.opId))
    if (op) sync.recovery.push({ ...op, id: conflict.opId })
  }
}

const confirmedIds = (sync: SyncState, accepted: Accepted | undefined, id: string,
  has = (candidate: string) => isAccepted(accepted, candidate)) =>
  [id, ...sync.pendingAliases?.[id] ?? []].filter(has)

function* knownReceiptIds(sync: SyncState) {
  yield* sync.receipt.opIds
  for (const receipt of Object.values(sync.accepted ?? {})) yield* receipt.ids
}

function recordReceipt(sync: SyncState, ids: readonly string[], head: string, accepted?: Accepted,
  self = sync.config?.replica.id) {
  if (accepted) sync.accepted = structuredClone(accepted)
  const receipt = self ? receiptFor(accepted, self) : undefined
  let highest = 0
  for (const id of [...ids, ...receipt?.ids ?? []]) {
    const parsed = operationId(id)
    if (parsed && parsed.replicaId === self) highest = Math.max(highest, parsed.seq)
  }
  sync.nextSeq = Math.max(sync.nextSeq, highest + 1)
  const confirmed = new Set([...sync.receipt.opIds, ...ids])
  const byReplica = new Map<string, Set<string>>()
  const has = (candidate: string) => {
    const replica = operationId(candidate)?.replicaId
    if (!replica) return false
    let set = byReplica.get(replica)
    if (!set) byReplica.set(replica, set = new Set(receiptFor(accepted, replica)?.ids))
    return set.has(candidate)
  }
  sync.pending = sync.pending.filter((op) => {
    const matched = confirmedIds(sync, accepted, op.id, has)
    if (!matched.length && !confirmed.has(op.id)) return true
    for (const id of matched) confirmed.add(id)
    if (sync.pendingAliases) delete sync.pendingAliases[op.id]
    return false
  })
  sync.receipt = { head, opIds: [...confirmed] }
}

function mergeWorkingCopy(current: Current, sync: SyncState) {
  const working = applyOps(sync.remote!, sync.pending, knownReceiptIds(sync)).board
  const board = localBoard(working, current.board, sync.checkout)
  sync.captured = working
  if (equal(current.board, board)) return
  const savedDoc = privateBackup(current.board, sync.checkout)
  if (savedDoc && !sync.privateBackups.some((backup) => backup.doc === savedDoc.doc)) sync.privateBackups.push(savedDoc)
  sync.quarantined = projectBoard(board, sync.checkout).quarantined
  delete sync.undo
  return board
}

export function saveCooldown(store: ServerStore, projectID: string, target: string, until: number) {
  return exclusive(projectID, async () => {
    const current = await read(store, projectID)
    const sync = current?.sync
    if (!sync?.config || targetKey(sync.config) !== target || (sync.cooldownUntil ?? 0) >= until) return
    sync.cooldownUntil = until
    await store.set(keyFor(projectID), record(current!))
  })
}

/** Reserve the queue before a worker can send it. An uncertain reply must not free IDs for Undo. */
export function preparePublish(store: ServerStore, projectID: string, binding: string, expectedHead: string | null) {
  return exclusive(projectID, async () => {
    const current = await read(store, projectID)
    if (!bound(current, binding) || current.sync.config!.paused) return []
    const sync = current.sync
    if (sync.receipt.head !== expectedHead) throw new BoardConflict()
    const through = sync.pending.at(-1)?.seq ?? 0
    if (through > (sync.sendThrough ?? 0)) {
      sync.sendThrough = through
      await store.set(keyFor(projectID), record(current))
    }
    return sync.pending
  })
}

/** Network work must happen before this lock. A stale request or changed binding cannot modify the board. */
export type RemoteUpdate = {
  binding: string
  expectedHead: string | null
  head: string
  opIds?: readonly string[]
  accepted?: Accepted
  conflicts?: readonly Conflict[]
} & ({ board: SharedBoard; ops?: never } | { ops: readonly PendingOp[]; board?: never })

export function applyRemote(store: ServerStore, projectID: string, request: RemoteUpdate, enqueue?: QueueEdit): Promise<Mutation | undefined> {
  return exclusive(projectID, async () => {
    const current = await read(store, projectID)
    if (!bound(current, request.binding)) return undefined
    if (current.error) throw new BoardError("Cannot merge into an unreadable board.")
    const sync = current.sync
    if (sync.receipt.head === request.head && sync.remote && !sync.pending.some((op) =>
      request.opIds?.includes(op.id) || confirmedIds(sync, request.accepted, op.id).length)) return { ...record(current), changed: false }
    if (sync.receipt.head !== request.expectedHead) throw new BoardConflict()
    if (!request.board && !sync.remote) throw new BoardError("A remote snapshot is required before applying operations.")
    if (request.accepted && !preservesReceipts(sync.accepted, request.accepted)) throw new ReplicaReconciliationRequired()
    const accepted = request.ops && applyOps(sync.remote!, request.ops, knownReceiptIds(sync))
    const remote = request.board ? structuredClone(request.board) : accepted!.board
    assertSharedBoard(remote)
    withConflicts(sync, [...request.conflicts ?? [], ...accepted?.conflicts ?? []])
    recordReceipt(sync, [...request.opIds ?? [], ...accepted?.applied ?? [], ...accepted?.conflicts.map((c) => c.opId) ?? []],
      request.head, request.accepted)
    sync.remote = remote
    const board = mergeWorkingCopy(current, sync)
    const changed = !!board
    const next = { ...record(current), sync, doc: board ? encodeBoard(board) : current.doc, version: current.version + Number(changed) }
    if (board && enqueue) next.hookQueue = await enqueue(current.hookQueue ?? [], current.board, board)
    await store.set(keyFor(projectID), next)
    return { ...next, changed }
  })
}

/** Receipt-only acknowledgment; use applyRemote to acknowledge and install a snapshot in one write. */
export function acknowledge(store: ServerStore, projectID: string, opIds: readonly string[],
  receipt: { binding: string; expectedHead: string | null; head: string; conflicts?: readonly Conflict[] }) {
  return exclusive(projectID, async () => {
    const current = await read(store, projectID)
    if (!bound(current, receipt.binding)) return false
    const sync = current.sync
    if (sync.receipt.head === receipt.head && opIds.every((id) =>
      sync.receipt.opIds.includes(id) || confirmedIds(sync, sync.accepted, id).length)) return true
    if (sync.receipt.head !== receipt.expectedHead) throw new BoardConflict()
    withConflicts(sync, receipt.conflicts ?? [])
    if (sync.receipt.head !== receipt.head) delete sync.remote
    recordReceipt(sync, opIds, receipt.head)
    await store.set(keyFor(projectID), record(current))
    return true
  })
}

export function addConflicts(store: ServerStore, projectID: string, binding: string, conflicts: readonly Conflict[]) {
  return exclusive(projectID, async () => {
    const current = await read(store, projectID)
    if (!bound(current, binding)) return false
    const count = current.sync.conflicts.length
    withConflicts(current.sync, conflicts)
    if (count !== current.sync.conflicts.length) await store.set(keyFor(projectID), record(current))
    return true
  })
}

export function resolveConflict(store: ServerStore, projectID: string, request: {
  binding: string; id: string; expectedVersion: number; action: "keep" | "reapply"; createdAt?: string
}, enqueue?: QueueEdit): Promise<Mutation | undefined> {
  return exclusive(projectID, async () => {
    const current = await read(store, projectID)
    if (!bound(current, request.binding)) return undefined
    if (request.expectedVersion !== current.version) throw new BoardConflict()
    const sync = current.sync
    const conflict = sync.conflicts.find((c) => c.id === request.id)
    if (!conflict) throw new BoardConflict()
    let board = current.board
    let nextSync = sync
    if (request.action === "reapply") {
      const op = sync.recovery.find((o) => o.id === conflict.opId)
      if (!op || current.error) throw new BoardError("This conflict cannot be reapplied automatically.")
      const projected = projectBoard(board, sync.checkout)
      if (projected.quarantined.length) throw new BoardError("Review quarantined data before reapplying a conflict.")
      const outcome = reapplyChange(projected.board, op)
      if (outcome.conflicts.length) throw new BoardError(outcome.conflicts[0]!.reason)
      if (!equal(projected.board, outcome.board)) {
        board = localBoard(outcome.board, board, sync.checkout)
        nextSync = capture(sync, current.board, board, request.createdAt ?? new Date().toISOString())
      }
    }
    nextSync.conflicts = sync.conflicts.filter((c) => c.id !== request.id)
    nextSync.recovery = sync.recovery.filter((o) => o.id !== conflict.opId)
    nextSync.resolvedConflicts = [...sync.resolvedConflicts, conflict.id]
    const changed = board !== current.board
    if (changed) delete nextSync.undo
    const next = { ...record(current), sync: trimPrivateBackups(nextSync), doc: changed ? encodeBoard(board) : current.doc, version: current.version + Number(changed) }
    if (changed && enqueue) next.hookQueue = await enqueue(current.hookQueue ?? [], current.board, board)
    await store.set(keyFor(projectID), next)
    return { ...next, changed }
  })
}

function assertSharedBoard(board: SharedBoard) {
  // Strict transport/document decoding belongs to G3. Reject local fields, path
  // rewrites and quarantined data here as a second barrier before persistence.
  const projected = projectBoard(board)
  const decoded = decodeBoard(encodeBoard({ ...board, cards: board.cards.map((c) => ({ ...c, sessions: [] })), notifications: [] }),
    { preserveUnknownColumns: true })
  const unique = [board.columns, board.cards, board.comments, board.activity, board.links, board.customFieldDefs]
    .every((entries) => new Set(entries.map(({ id }) => id)).size === entries.length)
  const cardIds = new Set(board.cards.map(({ id }) => id))
  const columnIds = new Set(board.columns.map(({ id }) => id))
  const fieldIds = new Set(board.customFieldDefs.map(({ id }) => id))
  const comments = new Map(board.comments.map((c) => [c.id, c]))
  const pairs = new Map<string, SharedBoard["links"]>()
  for (const link of board.links) pairs.set(link.pair, [...pairs.get(link.pair) ?? [], link])
  const validLinks = [...pairs.values()].every(([a, b, ...rest]) => a && b && !rest.length && a.cardId !== a.linkedId &&
    cardIds.has(a.cardId) && cardIds.has(a.linkedId) && a.cardId === b.linkedId && a.linkedId === b.cardId && INVERSE_LINK[a.type] === b.type)
  if (!board.columns.length || !unique || !validLinks || decoded.error ||
      projected.quarantined.length || !equal(board, projected.board) || !equal(board, projectBoard(decoded.board).board) ||
      board.cards.some((c) => !columnIds.has(c.columnId) || Object.keys(c.customFields).some((id) => !fieldIds.has(id))) ||
      board.comments.some((c) => !cardIds.has(c.cardId) || c.parentId &&
        (comments.get(c.parentId)?.cardId !== c.cardId || comments.get(c.parentId)?.parentId !== null))) {
    throw new BoardError("The remote document is not a safe shared board.")
  }
  for (const card of board.cards) if (card.parentId) assertParent(decoded.board, card.id, card.parentId)
}
export function advanceAgent(store: ServerStore, projectID: string, work: HookWork) {
  return exclusive(projectID, async () => {
    const current = await read(store, projectID)
    const queue = current?.hookQueue
    const head = queue?.[0]
    if (!current || !queue || !head || head.id !== work.id || head.cursor !== work.cursor) throw new BoardConflict()
    await store.set(keyFor(projectID), persisted({ ...current, hookQueue: [{ ...head, cursor: head.cursor + 1 }, ...queue.slice(1)] }))
  })
}
