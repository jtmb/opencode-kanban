import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ServerStore } from "../src/server-store"
import type { GitHubTransport } from "../src/sync/github"
import { movedLayout } from "../src/sync/moved-layout"
import { registerWorker } from "../src/sync/registry"
import { movedLayoutTransport, repoLocalTransport } from "../src/sync/repo-local-remote"
import { workerStore, type WorkerDependencies } from "../src/sync/worker"

const repo = { id: "1474817066", nameWithOwner: "veyra-core/kanban" }
const boardId = "board-moved-registry"
const dataBranch = "kanban/data"
const head = "a".repeat(40)

/** Startup only has to reach its first sleep: no test waits on a real timer. */
const sleep = (_ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) { resolve(); return }
  signal.addEventListener("abort", () => resolve(), { once: true })
})

function deps(label: string, project: string, transport: GitHubTransport,
  probe: (() => Promise<boolean>) | undefined, seen: string[]): WorkerDependencies {
  const store: ServerStore = {
    get: async () => { seen.push(label); return undefined },
    set: async () => { throw new Error(`unexpected write from ${label}`) },
  }
  return {
    now: () => 0,
    sleep,
    jitter: () => 0,
    transport,
    // Deliberately pause-tolerant, like the real worker settings read: a
    // paused or missing project is undefined here. The registry must never
    // use this value to judge an approval.
    readConfig: async () => undefined,
    ...(probe && { probeApproval: probe }),
    emit() {},
    changed() {},
    log() {},
    store: workerStore(store, project),
  }
}

const moved = (migrationCommit = head) =>
  movedLayoutTransport({} as GitHubTransport, { repo, branch: "main", boardId, migrationCommit }, async () => {})

test("a moved registration outranks a persistent default owner and returns it on release", async () => {
  const project = "moved-registry-return"
  const seen: string[] = []
  const plain = registerWorker(project, {
    ...deps("default", project, {} as GitHubTransport, undefined, seen), persistent: true,
  })
  try {
    await plain.idle()
    expect(seen).toEqual(["default"])
    const movedOwner = registerWorker(project, deps("moved", project, moved(), async () => true, seen))
    try {
      await movedOwner.idle()
      // Moved identity outranks a persistent default location.
      expect(seen).toEqual(["default", "moved"])
    } finally { await movedOwner.release() }
    await plain.idle()
    // An approved rollback (the moved location unloads) resumes the default transport.
    expect(seen).toEqual(["default", "moved", "default"])
  } finally { await plain.release() }
})

test("an approved checkout still outranks a moved registration and gives it back", async () => {
  const project = "moved-registry-checkout"
  const seen: string[] = []
  const movedOwner = registerWorker(project, deps("moved", project, moved(), async () => true, seen))
  try {
    await movedOwner.idle()
    expect(seen).toEqual(["moved"])
    const checkout = registerWorker(project, deps("checkout", project,
      repoLocalTransport({ transport: {} as GitHubTransport, repo, branch: dataBranch }), undefined, seen))
    try {
      await checkout.idle()
      expect(seen).toEqual(["moved", "checkout"])
    } finally { await checkout.release() }
    await movedOwner.idle()
    expect(seen).toEqual(["moved", "checkout", "moved"])
  } finally { await movedOwner.release() }
})

test("a paused moved approval cannot displace the current one", async () => {
  const project = "moved-registry-paused"
  const seen: string[] = []
  const current = registerWorker(project, deps("current", project, moved("a".repeat(40)), async () => true, seen))
  try {
    await current.idle()
    expect(seen).toEqual(["current"])
    // readConfig is undefined (paused or missing) and the strict probe says no.
    // A readConfig-based check would have called this owner usable.
    const paused = registerWorker(project, deps("paused", project, moved("b".repeat(40)), async () => false, seen))
    try {
      await paused.idle()
      expect(seen).toEqual(["current"])
    } finally { await paused.release() }
  } finally { await current.release() }
})

test("the selected representative survives launch beside same-target owners", async () => {
  const project = "moved-registry-representative"
  const seen: string[] = []
  // One approval target: the older owner proves current, the newer does not.
  const current = registerWorker(project, deps("current", project, moved(), async () => true, seen))
  const stale = registerWorker(project, deps("stale", project, moved(), async () => false, seen))
  try {
    await current.idle()
    // The launch keeps the probed representative even though `stale` has a
    // higher sequence number and shares the target.
    expect(seen).toEqual(["current"])
  } finally {
    await stale.release()
    await current.release()
  }
})

test("a same-target owner that becomes current replaces a stale representative", async () => {
  const project = "moved-registry-switch"
  const seen: string[] = []
  let current = true
  const first = registerWorker(project, deps("first", project, moved(), async () => current, seen))
  try {
    await first.idle()
    expect(seen).toEqual(["first"])
    current = false
    const second = registerWorker(project, deps("second", project, moved(), async () => true, seen))
    try {
      await second.idle()
      expect(seen).toEqual(["first", "second"])
    } finally { await second.release() }
  } finally { await first.release() }
})

test("an owner released while its probe awaits is never launched", async () => {
  const project = "moved-registry-release-probe"
  const seen: string[] = []
  let newer: ReturnType<typeof registerWorker> | undefined
  const current = registerWorker(project, deps("current", project, moved("a".repeat(40)), async () => true, seen))
  try {
    newer = registerWorker(project, deps("newer", project, moved("b".repeat(40)), async () => {
      void newer?.release()
      return true
    }, seen))
    await newer.idle()
    // Membership is rechecked after the probe: the released owner is skipped.
    expect(seen).toEqual(["current"])
  } finally {
    await newer?.release()
    await current.release()
  }
})

test("a sole owner released during its probe launches no worker", async () => {
  const project = "moved-registry-empty"
  const seen: string[] = []
  let owner: ReturnType<typeof registerWorker> | undefined
  owner = registerWorker(project, deps("only", project, moved(), async () => {
    void owner?.release()
    return true
  }, seen))
  await owner.idle()
  await owner.release()
  // The target set emptied before launch: no worker and no empty-owner throw.
  expect(seen).toEqual([])
})

test("a stale moved approval never hands the project back to the default owner", async () => {
  const project = "moved-registry-stop"
  const seen: string[] = []
  const plain = registerWorker(project, {
    ...deps("default", project, {} as GitHubTransport, undefined, seen), persistent: true,
  })
  try {
    await plain.idle()
    expect(seen).toEqual(["default"])
    const first = registerWorker(project, deps("stale-a", project, moved("b".repeat(40)), async () => false, seen))
    try {
      await first.idle()
      expect(seen).toEqual(["default", "stale-a"])
      const second = registerWorker(project, deps("stale-b", project, moved("c".repeat(40)), async () => false, seen))
      try {
        await second.idle()
        // No moved approval is current, but the worker stays on a moved transport:
        // it stops writing instead of reverting to the unapproved repository root.
        expect(seen.filter((label) => label === "default")).toHaveLength(1)
        expect(seen.at(-1)).toBe("stale-b")
      } finally { await second.release() }
    } finally { await first.release() }
    await plain.idle()
    // Releasing the moved locations gives the project back to the default owner.
    expect(seen.at(-1)).toBe("default")
  } finally { await plain.release() }
})

test("a partial moved approval pair refuses instead of re-enabling the root", async () => {
  const home = await mkdtemp(join(tmpdir(), "kanban-moved-pair-"))
  try {
    const file = join(home, "sync.json")
    const project = "moved-registry-pair"
    const approval = JSON.stringify({ version: 1, projects: {
      [project]: { boardId, repo, branch: "main", migrationCommit: head },
    } })
    // The lock survives the missing approval: the pair is incomplete on purpose.
    await writeFile(join(home, "moved-layout.lock.json"), approval, { mode: 0o600 })
    const layout = movedLayout(file, project)
    expect(layout.approval).toBeUndefined()
    // Ordinary use is refused, so the worker reports needs-attention instead of
    // silently returning to the repository root.
    expect(() => layout.requireOrdinary()).toThrow()
  } finally { await rm(home, { recursive: true, force: true }) }
})
