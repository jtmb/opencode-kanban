import { createHash } from "node:crypto"
import { stableStringify, fingerprint } from "./projection"
import { MAX_ACCEPTED_IDS, operationId, receiptFor, type Accepted } from "./receipts"

export const MAX_BOARD_EPOCHS = 128
export const MAX_INDEX_EPOCHS = 2048
export const MAX_EPOCH_BYTES = 600_000
export type EpochRef = { boardId: string; epoch: number; sha256: string }
export type EpochBatch = { replica: string; ids: readonly string[] }

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
const hash = (text: string) => createHash("sha256").update(text).digest("hex")
export const epochPath = (boardId: string, epoch: number) => `receipts/${fingerprint(boardId)}/epoch-${epoch}.json`
const invalid = (): never => { throw new Error("Kanban receipt epochs are invalid or exceed their limits.") }

/** The index orders epochs by append time. Each board's sequence must be complete. */
export function validEpochIndex(value: unknown, boards: ReadonlySet<string>): value is EpochRef[] {
  if (!Array.isArray(value) || !value.length || value.length > MAX_INDEX_EPOCHS) return false
  const counts = new Map<string, number>()
  return value.every((ref) => {
    if (!object(ref) || Object.keys(ref).length !== 3 || typeof ref.boardId !== "string" || !boards.has(ref.boardId) ||
        typeof ref.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(ref.sha256)) return false
    const next = (counts.get(ref.boardId) ?? 0) + 1
    if (ref.epoch !== next || next > MAX_BOARD_EPOCHS) return false
    counts.set(ref.boardId, next)
    return true
  })
}

/** Keep the newest window active. Seal full oldest windows rather than creating one tiny file per sync. */
export function splitAccepted(active: Accepted, replica: string, ids: readonly string[]) {
  const exact = [...new Set([...(receiptFor(active, replica)?.ids ?? []), ...ids])]
  if (!exact.every((id) => operationId(id)?.replicaId === replica)) return invalid()
  const batches: EpochBatch[] = []
  let start = 0
  while (exact.length - start > MAX_ACCEPTED_IDS) {
    if (batches.length >= MAX_BOARD_EPOCHS) return invalid()
    batches.push({ replica, ids: exact.slice(start, start + MAX_ACCEPTED_IDS) })
    start += MAX_ACCEPTED_IDS
  }
  return { active: { ...active, [replica]: { ids: exact.slice(start) } }, batches }
}

const validBatch = ({ replica, ids }: EpochBatch) => typeof replica === "string" && !["constructor", "prototype"].includes(replica) &&
  Array.isArray(ids) && ids.length === MAX_ACCEPTED_IDS && new Set(ids).size === ids.length &&
  ids.every((id) => typeof id === "string" && operationId(id)?.replicaId === replica)

export function appendEpochs(existing: readonly EpochRef[], boardId: string, batches: readonly EpochBatch[]) {
  let epoch = existing.filter((ref) => ref.boardId === boardId).length
  if (existing.length + batches.length > MAX_INDEX_EPOCHS || epoch + batches.length > MAX_BOARD_EPOCHS) return invalid()
  const refs = [...existing]
  const files = batches.map((batch) => {
    if (!validBatch(batch)) return invalid()
    const text = stableStringify({ schema: 1, boardId, epoch: ++epoch, ...batch })
    if (Buffer.byteLength(text) > MAX_EPOCH_BYTES) return invalid()
    refs.push({ boardId, epoch, sha256: hash(text) })
    return { path: epochPath(boardId, epoch), text }
  })
  return { refs, files, epochCount: epoch }
}

type ReadEpoch = (path: string) => Promise<string | undefined>
type PairFailure = (errors: unknown[]) => unknown

/** Only callers that can preserve both failures' cooldowns opt into paired reads. */
async function* segments(refs: readonly EpochRef[], read: ReadEpoch, pairFailure?: PairFailure) {
  const width = pairFailure ? 2 : 1
  for (let i = 0; i < refs.length; i += width) {
    const pair = refs.slice(i, i + width)
    const results = await Promise.allSettled(pair.map(async ref => read(epochPath(ref.boardId, ref.epoch))))
    const errors = results.flatMap(result => result.status === "rejected" ? [result.reason] : [])
    if (errors.length) throw pairFailure ? pairFailure(errors) : errors[0]
    for (const [j, result] of results.entries()) {
      if (result.status === "fulfilled") yield { ref: pair[j]!, text: result.value }
    }
  }
}

/** Missing, changed bytes, wrong board/number, malformed IDs, and duplicates are unsafe. */
export async function readEpochs(refs: readonly EpochRef[], read: ReadEpoch, pairFailure?: PairFailure): Promise<Accepted> {
  const groups = new Map<string, Set<string>>()
  for await (const { ref: { boardId, epoch, sha256 }, text } of segments(refs, read, pairFailure)) {
    if (text === undefined || Buffer.byteLength(text) > MAX_EPOCH_BYTES || hash(text) !== sha256) return invalid()
    const value: unknown = JSON.parse(text)
    if (!object(value) || Object.keys(value).length !== 5 || value.schema !== 1 || value.boardId !== boardId ||
        value.epoch !== epoch || !validBatch(value as unknown as EpochBatch)) return invalid()
    const { replica, ids } = value as unknown as EpochBatch
    const group = groups.get(replica) ?? new Set<string>()
    for (const id of ids) {
      if (group.has(id)) return invalid()
      group.add(id)
    }
    groups.set(replica, group)
  }
  return Object.fromEntries([...groups].map(([replica, ids]) => [replica, { ids: [...ids] }]))
}

export function allAccepted(active: Accepted, sealed?: Accepted): Accepted {
  if (!sealed) return active
  const merged = { ...sealed }
  for (const [replica, { ids }] of Object.entries(active)) {
    const old = receiptFor(sealed, replica)?.ids ?? []
    const exact = new Set([...old, ...ids])
    if (exact.size !== old.length + ids.length) return invalid()
    merged[replica] = { ids: [...exact] }
  }
  return merged
}

export function preservesReceipts(prior: Accepted | undefined, next: Accepted) {
  return Object.entries(prior ?? {}).every(([replica, { ids }]) => {
    const receipt = receiptFor(next, replica)
    if (!receipt) return false
    const published = new Set(receipt.ids)
    return ids.every((id) => published.has(id))
  })
}

export async function loadBoardEpochs(
  boardId: string, epochCount: number | undefined, refs: readonly EpochRef[] | undefined,
  read: ReadEpoch, pairFailure?: PairFailure,
) {
  const boardRefs = (refs ?? []).filter((ref) => ref.boardId === boardId)
  if (boardRefs.length !== (epochCount ?? 0)) return invalid()
  return boardRefs.length ? readEpochs(boardRefs, read, pairFailure) : undefined
}
