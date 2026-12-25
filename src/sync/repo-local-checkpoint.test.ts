import { describe, expect, test } from "bun:test"
import { emptyBoard, type Board } from "../model"
import {
  CheckpointError, startRepoLocalCheckpoint,
  type AuthoritativeBoard, type AuthoritativeBoardRead, type CheckpointDiagnostic, type CheckpointScheduler,
} from "./repo-local-checkpoint"

const PROJECT = "project-a"
const OTHER = "project-b"

const board = (label: string): Board => {
  const value = emptyBoard()
  value.columns[0]!.name = label
  return value
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/** Manual clock and timer queue: no test ever touches a real timer. */
class FakeScheduler implements CheckpointScheduler {
  time = 0
  private nextId = 0
  private timers: Array<{ id: number; at: number; callback: () => void }> = []

  now() { return this.time }

  setTimeout(callback: () => void, ms: number) {
    const id = ++this.nextId
    this.timers.push({ id, at: this.time + ms, callback })
    return id
  }

  clearTimeout(handle: unknown) {
    this.timers = this.timers.filter((timer) => timer.id !== handle)
  }

  get pending() { return this.timers.length }

  /** Move the clock forward and run every timer that became due, in order. */
  advance(ms: number) {
    this.time += ms
    for (;;) {
      const due = this.timers.filter((timer) => timer.at <= this.time).sort((a, b) => a.at - b.at)[0]
      if (!due) return
      this.timers = this.timers.filter((timer) => timer !== due)
      due.callback()
    }
  }
}

type Setup = {
  read: AuthoritativeBoardRead
  write?: (board: Board) => Promise<{ bytes: number }>
  maxAttempts?: number
  backoffMs?: readonly number[]
}

function setup(options: Setup) {
  const scheduler = new FakeScheduler()
  const diagnostics: CheckpointDiagnostic[] = []
  const writes: Board[] = []
  let active = 0
  let peak = 0
  const write = options.write ?? (async (value: Board) => {
    active++
    peak = Math.max(peak, active)
    await Promise.resolve()
    writes.push(value)
    active--
    return { bytes: 1 }
  })
  const checkpoint = startRepoLocalCheckpoint({
    project: PROJECT,
    snapshot: { write },
    read: options.read,
    scheduler,
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    maxAttempts: options.maxAttempts,
    backoffMs: options.backoffMs,
  })
  return { checkpoint, scheduler, diagnostics, writes, peak: () => peak }
}

const codes = (diagnostics: CheckpointDiagnostic[]) => diagnostics.map((diagnostic) => diagnostic.code)

describe("starting and scoping", () => {
  test("does nothing until an explicit notification arrives", async () => {
    let reads = 0
    const { checkpoint, scheduler, writes } = setup({
      read: async ({ project, revision }) => { reads++; return { project, revision, board: board("x") } },
    })
    await checkpoint.idle()
    expect(reads).toBe(0)
    expect(writes).toEqual([])
    expect(checkpoint.status()).toEqual({
      project: PROJECT, latest: null, written: null, state: "idle", attempt: 0, nextRetryAt: null,
    })
    expect(scheduler.pending).toBe(0)
    await checkpoint.close()
  })

  test("rejects a notification scoped to another project before touching any state", async () => {
    let reads = 0
    const { checkpoint, writes } = setup({
      read: async ({ project, revision }) => { reads++; return { project, revision, board: board("x") } },
    })
    let error: unknown
    try { checkpoint.notify({ project: OTHER, revision: 1 }) } catch (caught) { error = caught }
    expect(error).toBeInstanceOf(CheckpointError)
    expect((error as CheckpointError).code).toBe("foreign_project")
    await checkpoint.idle()
    expect(reads).toBe(0)
    expect(writes).toEqual([])
    expect(checkpoint.status().latest).toBeNull()
  })

  test("rejects a revision that is not a non-negative safe integer", () => {
    const { checkpoint } = setup({
      read: async ({ project, revision }) => ({ project, revision, board: board("x") }),
    })
    for (const revision of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => checkpoint.notify({ project: PROJECT, revision })).toThrow(CheckpointError)
    }
    expect(() => checkpoint.notify({ project: PROJECT, revision: 1, origin: "elsewhere" as never })).toThrow(CheckpointError)
    expect(checkpoint.status().latest).toBeNull()
  })
})

describe("checkpointing committed revisions", () => {
  test("writes the authoritative board for the notified revision and reports it", async () => {
    const value = board("one")
    const requests: Array<{ project: string; revision: number }> = []
    const { checkpoint, scheduler, diagnostics, writes } = setup({
      read: async (request) => { requests.push(request); return { ...request, board: value } },
    })
    expect(checkpoint.notify({ project: PROJECT, revision: 3 })).toEqual({ accepted: true, revision: 3 })
    await checkpoint.idle()
    expect(requests).toEqual([{ project: PROJECT, revision: 3 }])
    expect(writes).toEqual([value])
    expect(checkpoint.status()).toMatchObject({ latest: 3, written: 3, state: "idle", attempt: 0 })
    expect(codes(diagnostics)).toEqual(["checkpointed"])
    expect(scheduler.pending).toBe(0)
    // The same committed revision is already checkpointed: repeating it is stale.
    expect(checkpoint.notify({ project: PROJECT, revision: 3 })).toEqual({ accepted: false, reason: "stale" })
  })

  test("accepts a remote apply exactly like a local commit", async () => {
    const value = board("remote")
    const { checkpoint, writes } = setup({
      read: async ({ project, revision }) => ({ project, revision, board: value }),
    })
    expect(checkpoint.notify({ project: PROJECT, revision: 4, origin: "remote" })).toEqual({ accepted: true, revision: 4 })
    await checkpoint.idle()
    expect(writes).toEqual([value])
    expect(checkpoint.status().written).toBe(4)
  })

  test("coalesces queued revisions and never writes an older board over a newer one", async () => {
    const first = deferred<AuthoritativeBoard>()
    const second = board("two")
    const calls: number[] = []
    const { checkpoint, writes } = setup({
      read: async ({ project, revision }) => {
        calls.push(revision)
        if (revision === 1) return first.promise
        return { project, revision, board: second }
      },
    })
    checkpoint.notify({ project: PROJECT, revision: 1 })
    expect(calls).toEqual([1])
    checkpoint.notify({ project: PROJECT, revision: 2 })
    first.resolve({ project: PROJECT, revision: 1, board: board("one") })
    await checkpoint.idle()
    expect(calls).toEqual([1, 2])
    expect(writes).toEqual([second])
  })

  test("adopts a newer authoritative revision instead of allowing a stale queued one", async () => {
    const gate = deferred<AuthoritativeBoard>()
    const newer = board("newer")
    const calls: number[] = []
    const { checkpoint, writes } = setup({
      read: async ({ project, revision }) => {
        calls.push(revision)
        if (revision === 3) return gate.promise
        return { project, revision, board: newer }
      },
    })
    checkpoint.notify({ project: PROJECT, revision: 3 })
    checkpoint.notify({ project: PROJECT, revision: 4 })
    gate.resolve({ project: PROJECT, revision: 5, board: newer })
    await checkpoint.idle()
    expect(writes).toEqual([newer])
    expect(checkpoint.status()).toMatchObject({ latest: 5, written: 5 })
    expect(checkpoint.notify({ project: PROJECT, revision: 4 })).toEqual({ accepted: false, reason: "stale" })
    expect(calls).toEqual([3])
  })

  test("ignores an older notification without regressing the queue", async () => {
    const gate = deferred<AuthoritativeBoard>()
    const { checkpoint } = setup({
      read: async ({ project, revision }) => {
        if (revision === 5) return gate.promise
        return { project, revision, board: board("x") }
      },
    })
    checkpoint.notify({ project: PROJECT, revision: 5 })
    expect(checkpoint.notify({ project: PROJECT, revision: 3 })).toEqual({ accepted: false, reason: "stale" })
    expect(checkpoint.status().latest).toBe(5)
    gate.resolve({ project: PROJECT, revision: 5, board: board("five") })
    await checkpoint.idle()
  })

  test("serializes writes so a later checkpoint never overlaps an earlier one", async () => {
    const firstWrite = deferred<void>()
    const started = deferred<void>()
    const values = [board("one"), board("two")]
    const writes: Board[] = []
    let active = 0
    let peak = 0
    const { checkpoint } = setup({
      read: async ({ project, revision }) => ({ project, revision, board: values[revision - 1]! }),
      write: async (value) => {
        active++
        peak = Math.max(peak, active)
        started.resolve()
        if (writes.length === 0) await firstWrite.promise
        writes.push(value)
        active--
        return { bytes: 1 }
      },
    })
    checkpoint.notify({ project: PROJECT, revision: 1 })
    await started.promise
    checkpoint.notify({ project: PROJECT, revision: 2 })
    firstWrite.resolve()
    await checkpoint.idle()
    expect(peak).toBe(1)
    expect(writes).toEqual(values)
  })
})

describe("rejecting foreign or stale authoritative reads", () => {
  test("refuses a read that returns another project's board", async () => {
    const { checkpoint, diagnostics, writes } = setup({
      read: async ({ revision }) => ({ project: OTHER, revision, board: board("foreign") }),
    })
    checkpoint.notify({ project: PROJECT, revision: 1 })
    await checkpoint.idle()
    expect(writes).toEqual([])
    expect(codes(diagnostics)).toEqual(["foreign_project"])
    expect(checkpoint.status().state).toBe("failed")
  })

  test("reports an invalid read without writing", async () => {
    const { checkpoint, diagnostics, writes } = setup({
      read: async ({ project }) => ({ project, revision: Number.NaN, board: board("bad") }),
    })
    checkpoint.notify({ project: PROJECT, revision: 1 })
    await checkpoint.idle()
    expect(writes).toEqual([])
    expect(codes(diagnostics)).toEqual(["invalid_read"])
  })

  test("retries a stale authoritative read instead of writing an older board", async () => {
    const calls: number[] = []
    const fresh = board("fresh")
    const { checkpoint, scheduler, diagnostics, writes } = setup({
      read: async ({ project, revision }) => {
        calls.push(revision)
        if (calls.length === 1) return { project, revision: revision - 1, board: board("stale") }
        return { project, revision, board: fresh }
      },
    })
    checkpoint.notify({ project: PROJECT, revision: 2 })
    await checkpoint.idle()
    expect(writes).toEqual([])
    expect(codes(diagnostics)).toEqual(["retry_scheduled"])
    expect(diagnostics[0]).toMatchObject({ revision: 2, attempt: 1, nextRetryAt: 250 })
    expect(scheduler.pending).toBe(1)
    scheduler.advance(250)
    await checkpoint.idle()
    expect(calls).toEqual([2, 2])
    expect(writes).toEqual([fresh])
    expect(checkpoint.status().written).toBe(2)
  })
})

describe("bounded retries", () => {
  test("retries with backoff, gives up after the bound, and resumes on the next notification", async () => {
    let reads = 0
    const { checkpoint, scheduler, diagnostics } = setup({
      maxAttempts: 3,
      read: async () => { reads++; throw new Error("offline") },
    })
    checkpoint.notify({ project: PROJECT, revision: 1 })
    await checkpoint.idle()
    expect(reads).toBe(1)
    expect(diagnostics[0]).toMatchObject({ code: "retry_scheduled", attempt: 1, nextRetryAt: 250 })

    scheduler.advance(250)
    await checkpoint.idle()
    expect(reads).toBe(2)
    expect(diagnostics[1]).toMatchObject({ code: "retry_scheduled", attempt: 2, nextRetryAt: 1250 })

    scheduler.advance(1000)
    await checkpoint.idle()
    expect(reads).toBe(3)
    expect(diagnostics[2]).toMatchObject({ code: "retry_exhausted", attempt: 3 })
    expect(scheduler.pending).toBe(0)
    expect(checkpoint.status().state).toBe("failed")

    checkpoint.notify({ project: PROJECT, revision: 1 })
    await checkpoint.idle()
    expect(reads).toBe(4)
    expect(checkpoint.status().attempt).toBe(1)
    expect(scheduler.pending).toBe(1)
  })

  test("a newer notification cancels a pending retry and checkpoints it", async () => {
    const second = board("second")
    const { checkpoint, scheduler, writes } = setup({
      read: async ({ project, revision }) => {
        if (revision === 1) throw new Error("offline")
        return { project, revision, board: second }
      },
    })
    checkpoint.notify({ project: PROJECT, revision: 1 })
    await checkpoint.idle()
    expect(scheduler.pending).toBe(1)
    checkpoint.notify({ project: PROJECT, revision: 2 })
    expect(scheduler.pending).toBe(0)
    await checkpoint.idle()
    expect(writes).toEqual([second])
    expect(checkpoint.status()).toMatchObject({ latest: 2, written: 2, state: "idle" })
  })

  test("retries a failed snapshot write and keeps the queued revision", async () => {
    const value = board("value")
    const written: Board[] = []
    let attempts = 0
    const { checkpoint, scheduler } = setup({
      read: async ({ project, revision }) => ({ project, revision, board: value }),
      write: async (incoming) => {
        attempts++
        if (attempts === 1) throw new Error("disk busy")
        written.push(incoming)
        return { bytes: 1 }
      },
    })
    checkpoint.notify({ project: PROJECT, revision: 1 })
    await checkpoint.idle()
    expect(written).toEqual([])
    expect(scheduler.pending).toBe(1)
    scheduler.advance(250)
    await checkpoint.idle()
    expect(written).toEqual([value])
    expect(checkpoint.status().written).toBe(1)
  })
})

describe("shutdown", () => {
  test("clears a pending retry, refuses new notifications, and reports closed", async () => {
    const { checkpoint, scheduler, diagnostics } = setup({
      read: async () => { throw new Error("offline") },
    })
    checkpoint.notify({ project: PROJECT, revision: 1 })
    await checkpoint.idle()
    expect(scheduler.pending).toBe(1)
    await checkpoint.close()
    expect(scheduler.pending).toBe(0)
    expect(checkpoint.status().state).toBe("closed")
    expect(checkpoint.notify({ project: PROJECT, revision: 2 })).toEqual({ accepted: false, reason: "closed" })
    expect(codes(diagnostics)).toContain("closed")
  })

  test("waits for an in-flight read on close and never writes afterwards", async () => {
    const gate = deferred<AuthoritativeBoard>()
    const writes: Board[] = []
    const { checkpoint } = setup({
      read: async () => gate.promise,
      write: async (value) => { writes.push(value); return { bytes: 1 } },
    })
    checkpoint.notify({ project: PROJECT, revision: 1 })
    const closing = checkpoint.close()
    expect(checkpoint.close()).toBe(closing)
    gate.resolve({ project: PROJECT, revision: 1, board: board("late") })
    await closing
    expect(writes).toEqual([])
  })

  test("lets an in-flight atomic write finish before close resolves", async () => {
    const gate = deferred<void>()
    const started = deferred<void>()
    const value = board("value")
    const written: Board[] = []
    const { checkpoint } = setup({
      read: async ({ project, revision }) => ({ project, revision, board: value }),
      write: async (incoming) => {
        started.resolve()
        await gate.promise
        written.push(incoming)
        return { bytes: 1 }
      },
    })
    checkpoint.notify({ project: PROJECT, revision: 1 })
    await started.promise
    const closing = checkpoint.close()
    gate.resolve()
    await closing
    expect(written).toEqual([value])
    expect(checkpoint.status().written).toBe(1)
  })
})
