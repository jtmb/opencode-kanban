/**
 * Opt-in automatic checkpointing of one approved project's board into its
 * repository-local `.kanban/` snapshot.
 *
 * This module is the small coordinator above `repo-local.ts`: it never resolves
 * a repository, never reads the snapshot, and never activates by itself. A
 * caller that has already approved one project opens the snapshot primitive,
 * supplies an authoritative read of that same project's committed board, and
 * forwards explicitly scoped committed-revision notifications (local commits
 * and remote applies alike). Only then does the coordinator read and write.
 *
 * Safety rules:
 * - One project per coordinator. A notification or authoritative read for a
 *   different project is refused, never redirected.
 * - Revisions are monotonic. A notification never regresses the queued target,
 *   and a read older than the queued revision is retried, never written.
 * - Notifications that arrive while work is running coalesce to the newest
 *   revision. A read that is newer than every queued notification is adopted.
 * - Work is serialized: one read/write pipeline at a time, and the snapshot's
 *   own serialization protects the file. A stale read is discarded before its
 *   write starts.
 * - Failures retry with bounded, debounced backoff on an injected scheduler,
 *   or immediately on the next notification, with a visible diagnostic. After
 *   the bound, the coordinator waits for the next notification.
 * - Shutdown clears the retry timer, starts no new write, and resolves after
 *   the in-flight atomic write or read settles.
 *
 * It performs no Git write, no push, and holds no runtime or settings wiring.
 */
import type { Board } from "../model"
import type { RepoLocalSnapshot } from "./repo-local"

export type CheckpointOrigin = "local" | "remote"

/** An explicitly scoped committed board revision. Remote applies are ordinary notifications. */
export type CheckpointNotification = {
  /** Exact project identity this notification belongs to. */
  project: string
  /** Committed board revision; strictly increasing per project. */
  revision: number
  /** Where the revision was committed. Both origins checkpoint identically. */
  origin?: CheckpointOrigin
}

/** The authoritative committed board for one project at (or after) a revision. */
export type AuthoritativeBoard = {
  project: string
  revision: number
  board: Board
}

/** Injected by the caller; it must read the same project the coordinator owns. */
export type AuthoritativeBoardRead = (request: {
  project: string
  revision: number
}) => Promise<AuthoritativeBoard>

/** Injected clocks and timers keep retries deterministic in tests. */
export type CheckpointScheduler = {
  now: () => number
  setTimeout: (callback: () => void, ms: number) => unknown
  clearTimeout: (handle: unknown) => void
}

export const checkpointScheduler: CheckpointScheduler = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => {
    const handle = setTimeout(callback, ms)
    // A pending retry must never keep a shutting-down process alive.
    ;(handle as { unref?: () => void }).unref?.()
    return handle
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

export type CheckpointErrorCode = "foreign_project" | "invalid_project" | "invalid_revision"

const errorMessages: Record<CheckpointErrorCode, string> = {
  foreign_project: "The board revision belongs to a different project.",
  invalid_project: "The project identity is empty or not a plain string.",
  invalid_revision: "The board revision is not a non-negative safe integer.",
}

export class CheckpointError extends Error {
  constructor(readonly code: CheckpointErrorCode) {
    super(errorMessages[code])
    this.name = "CheckpointError"
  }
}

export type CheckpointDiagnosticCode =
  | "checkpointed"
  | "retry_scheduled"
  | "retry_exhausted"
  | "foreign_project"
  | "invalid_read"
  | "closed"

/** A visible, caller-owned report. It never contains a path or a raw board. */
export type CheckpointDiagnostic = {
  project: string
  revision: number
  code: CheckpointDiagnosticCode
  message: string
  attempt?: number
  nextRetryAt?: number
}

export type CheckpointAccept =
  | { accepted: true; revision: number }
  | { accepted: false; reason: "stale" | "closed" }

export type CheckpointState = "idle" | "queued" | "checkpointing" | "retrying" | "failed" | "closed"

export type CheckpointStatus = {
  project: string
  latest: number | null
  written: number | null
  state: CheckpointState
  attempt: number
  nextRetryAt: number | null
}

export type RepoLocalCheckpointOptions = {
  /** The one already-approved project. It must match every notification and read. */
  project: string
  /** The opened repository snapshot primitive; only its serialized write is used. */
  snapshot: Pick<RepoLocalSnapshot, "write">
  /** Authoritative read of the same project's committed board. */
  read: AuthoritativeBoardRead
  scheduler?: CheckpointScheduler
  onDiagnostic?: (diagnostic: CheckpointDiagnostic) => void
  /** Total attempts per revision before waiting for the next notification. */
  maxAttempts?: number
  /** Debounced retry delays; the last value repeats. */
  backoffMs?: readonly number[]
}

export type RepoLocalCheckpoint = {
  readonly project: string
  /** Queue a committed revision. Foreign or malformed notifications throw. */
  notify(notification: CheckpointNotification): CheckpointAccept
  status(): CheckpointStatus
  /** Resolve when the current read/write pipeline settles; retry timers do not hold it. */
  idle(): Promise<void>
  /** Stop queuing, clear the retry timer, and resolve after in-flight work settles. */
  close(): Promise<void>
}

const DEFAULT_BACKOFF_MS = [250, 1000, 2500] as const
const DEFAULT_MAX_ATTEMPTS = 3
const MAX_PROJECT_LENGTH = 4096

const projectIdentity = (value: unknown): string => {
  if (typeof value !== "string" || !value.trim() || value.length > MAX_PROJECT_LENGTH ||
      /[\x00-\x1f\x7f]/.test(value)) throw new CheckpointError("invalid_project")
  return value
}

const boardRevision = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new CheckpointError("invalid_revision")
  }
  return value
}

const reason = (error: unknown) =>
  error instanceof Error && error.message ? error.message : "The operation failed without a message."

/** Start checkpointing one approved project. Nothing is read or written before the first notification. */
export function startRepoLocalCheckpoint(options: RepoLocalCheckpointOptions): RepoLocalCheckpoint {
  if (!options || typeof options !== "object") throw new TypeError("Checkpoint options are required.")
  const project = projectIdentity(options.project)
  if (!options.snapshot || typeof options.snapshot.write !== "function") {
    throw new TypeError("The checkpoint snapshot must provide write().")
  }
  if (typeof options.read !== "function") throw new TypeError("The checkpoint needs an authoritative read callback.")
  const scheduler = options.scheduler ?? checkpointScheduler
  if (typeof scheduler.now !== "function" || typeof scheduler.setTimeout !== "function" ||
      typeof scheduler.clearTimeout !== "function") {
    throw new TypeError("The checkpoint scheduler must provide now, setTimeout and clearTimeout.")
  }
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError("maxAttempts must be a positive safe integer.")
  }
  const backoffMs = [...(options.backoffMs ?? DEFAULT_BACKOFF_MS)]
  if (!backoffMs.length || backoffMs.some((ms) => typeof ms !== "number" || !Number.isFinite(ms) || ms < 0)) {
    throw new RangeError("backoffMs must be a non-empty list of finite, non-negative delays.")
  }

  const { snapshot, read } = options
  let latest: number | undefined
  let written: number | undefined
  let attempt = 0
  let state: CheckpointState = "idle"
  let stopped = false
  let timer: unknown
  let retryAt: number | undefined
  let running: Promise<void> | undefined
  let closing: Promise<void> | undefined
  const idleWaiters = new Set<() => void>()

  const diagnose = (
    code: CheckpointDiagnosticCode, revision: number, message: string,
    extra?: { attempt?: number; nextRetryAt?: number },
  ) => {
    if (!options.onDiagnostic) return
    try {
      options.onDiagnostic({ project, revision, code, message, ...extra })
    } catch {
      // A diagnostic listener must never break checkpointing.
    }
  }

  const clearTimer = () => {
    if (timer !== undefined) {
      scheduler.clearTimeout(timer)
      timer = undefined
    }
    retryAt = undefined
  }

  const retryLater = (message: string) => {
    const revision = latest
    if (revision === undefined || stopped) return
    attempt++
    if (attempt < maxAttempts) {
      const delay = backoffMs[Math.min(attempt - 1, backoffMs.length - 1)]!
      const nextRetryAt = scheduler.now() + delay
      state = "retrying"
      retryAt = nextRetryAt
      timer = scheduler.setTimeout(() => {
        timer = undefined
        retryAt = undefined
        kick()
      }, delay)
      diagnose("retry_scheduled", revision, message, { attempt, nextRetryAt })
    } else {
      state = "failed"
      diagnose("retry_exhausted", revision, message, { attempt })
    }
  }

  const reject = (code: "foreign_project" | "invalid_read", message: string) => {
    attempt = 0
    state = "failed"
    diagnose(code, latest ?? 0, message)
  }

  const checkpoint = async (): Promise<void> => {
    while (!stopped) {
      const target = latest
      if (target === undefined || (written !== undefined && target <= written)) {
        if (!stopped) state = "idle"
        return
      }
      state = "checkpointing"
      let result: AuthoritativeBoard
      try {
        result = await read({ project, revision: target })
      } catch (error) {
        if (stopped) return
        retryLater(`The committed board could not be read: ${reason(error)}`)
        return
      }
      if (stopped) return
      if (!result || typeof result !== "object" || typeof result.project !== "string" ||
          typeof result.revision !== "number" || !Number.isSafeInteger(result.revision) || result.revision < 0 ||
          !result.board || typeof result.board !== "object") {
        reject("invalid_read", "The authoritative read returned an invalid project, revision or board.")
        return
      }
      if (result.project !== project) {
        reject("foreign_project", "The authoritative read returned a different project's board.")
        return
      }
      if (result.revision < target) {
        retryLater("The authoritative board is older than the queued revision; retrying.")
        return
      }
      // A read at or beyond every queued notification is authoritative too:
      // adopt it so an older queued revision can never replace it later.
      if (latest === undefined || result.revision > latest) latest = result.revision
      if (latest > result.revision) continue // a newer notification arrived while reading
      try {
        await snapshot.write(result.board)
      } catch (error) {
        if (stopped) return
        retryLater(`The repository board could not be written: ${reason(error)}`)
        return
      }
      written = written === undefined ? result.revision : Math.max(written, result.revision)
      if (latest === undefined || written > latest) latest = written
      attempt = 0
      diagnose("checkpointed", written, "The repository board is up to date.")
    }
  }

  const finish = () => {
    running = undefined
    if (!stopped && state === "checkpointing") state = timer === undefined ? "idle" : "retrying"
    for (const resolve of [...idleWaiters]) {
      idleWaiters.delete(resolve)
      resolve()
    }
  }

  const kick = () => {
    if (stopped || running) return
    const promise = checkpoint()
    running = promise
    void promise.then(finish, finish)
  }

  const notify = (notification: CheckpointNotification): CheckpointAccept => {
    if (!notification || typeof notification !== "object") throw new CheckpointError("invalid_revision")
    if (notification.project !== project) throw new CheckpointError("foreign_project")
    const revision = boardRevision(notification.revision)
    if (notification.origin !== undefined && notification.origin !== "local" && notification.origin !== "remote") {
      throw new CheckpointError("invalid_revision")
    }
    if (stopped) return { accepted: false, reason: "closed" }
    if (latest !== undefined && revision < latest) return { accepted: false, reason: "stale" }
    if (latest === revision && written !== undefined && written >= revision) {
      return { accepted: false, reason: "stale" }
    }
    if (latest === revision) {
      // An explicit repeat is a nudge after an exhausted retry, never a revision change.
      attempt = 0
      clearTimer()
      kick()
      return { accepted: true, revision }
    }
    latest = revision
    attempt = 0
    clearTimer()
    if (!running) state = "queued"
    kick()
    return { accepted: true, revision }
  }

  const status = (): CheckpointStatus => ({
    project,
    latest: latest ?? null,
    written: written ?? null,
    state,
    attempt,
    nextRetryAt: retryAt ?? null,
  })

  const idle = (): Promise<void> => {
    if (!running) return Promise.resolve()
    return new Promise((resolve) => idleWaiters.add(resolve))
  }

  const close = (): Promise<void> => {
    if (closing) return closing
    stopped = true
    clearTimer()
    state = "closed"
    if (latest !== undefined) {
      diagnose("closed", latest, "Checkpointing stopped; no further repository writes will be queued.")
    }
    const current = running
    closing = current ? current.then(() => {}, () => {}) : Promise.resolve()
    if (!current) {
      for (const resolve of [...idleWaiters]) {
        idleWaiters.delete(resolve)
        resolve()
      }
    }
    return closing
  }

  return { project, notify, status, idle, close }
}
