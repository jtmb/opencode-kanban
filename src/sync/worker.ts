import type { ServerStore } from "../server-store"
import * as storage from "../server-store"
import { bindingKey, commitId, syncIdentifier, targetKey, type BoundSyncConfig, type SyncConfig } from "./config"
import { GitHubError, publish, validateRemote, type GitHubTransport, type RemoteValue } from "./github"
import { allAccepted } from "./epochs"
import { IdentityError, type IdentityStore } from "./identity"
import { layoutTransport, type DocumentValidator } from "./layout-remote"
import { repoLocalBranchPolicy, type BranchPolicy } from "./library"
import { NestedLayoutError } from "./nested-layout"
import { equal } from "./projection"
import { repoLocalScope } from "./repo-local-remote"
import { SettingsError } from "./settings-store"
import { OFF_STATUS, type SyncStatus } from "./status"

export type WorkerStore = {
  inspect: () => ReturnType<typeof storage.read>
  setConfig: (config: SyncConfig, setup?: Parameters<typeof storage.setConfig>[3]) => ReturnType<typeof storage.setConfig>
  reconcile: (config: SyncConfig, remote: Parameters<typeof storage.reconcileBinding>[3], checkoutOnClone?: string) => ReturnType<typeof storage.reconcileBinding>
  saveCooldown: (target: string, until: number) => ReturnType<typeof storage.saveCooldown>
  preparePublish: (binding: string, head: string) => ReturnType<typeof storage.preparePublish>
  applyRemote: (request: storage.RemoteUpdate) => ReturnType<typeof storage.applyRemote>
}

export type SyncHooks = { enqueue(id: string): storage.QueueEdit | undefined; committed?(id: string): Promise<boolean> }
export function workerStore(store: ServerStore, key: string, identity?: IdentityStore, hooks?: SyncHooks): WorkerStore {
  async function dispatch() {
    try { await hooks?.committed?.(key) }
    catch { console.warn("[kanban] sync committed; hook queue retained for recovery") }
  }
  return {
  inspect: () => storage.read(store, key),
  setConfig: async (config, setup) => {
    const saved = await storage.setConfig(store, key, config, setup, identity, hooks?.enqueue(key))
    if (setup?.join || setup?.seed) await dispatch()
    return saved
  },
  reconcile: async (config, remote, checkout) => {
    const saved = await storage.reconcileBinding(store, key, config, remote, checkout, identity, hooks?.enqueue(key))
    if (saved.changedVersion !== undefined) await dispatch()
    return saved
  },
  saveCooldown: (target, until) => storage.saveCooldown(store, key, target, until),
  preparePublish: (binding, head) => storage.preparePublish(store, key, binding, head),
  applyRemote: async request => {
    const saved = await storage.applyRemote(store, key, request, hooks?.enqueue(key))
    if (saved?.hookQueue?.length) await dispatch()
    return saved
  },
  }
}

export type WorkerDependencies = {
  now: () => number
  sleep: (ms: number, signal: AbortSignal) => Promise<void>
  jitter?: (interval: number) => number
  /** Delay before a running check is reported as `syncing`; fast no-ops never flash. */
  emitDelay?: number
  readConfig: () => Promise<SyncConfig | undefined>
  /**
   * Strict proof that this owner's captured approval still matches the owner
   * files and saved authorization. Unlike `readConfig` it must fail for a
   * paused or missing entry; the registry uses it to choose between competing
   * moved registrations. Only moved-layout locations supply it.
   */
  probeApproval?: () => Promise<boolean>
  store: WorkerStore
  transport: Pick<GitHubTransport, "repo" | "head" | "read" | "commit" | "assertDescendant" | "probeHead" | "probeDocument">
  emit: (status: SyncStatus) => void
  changed: (version: number) => void
  log: (safe: string) => void
  checkout?: string
  /** A default-location owner that keeps this worker alive after a board tab closes. */
  persistent?: boolean
}

const DEFAULT_INTERVAL = 60_000
const VERIFY_FOR = 5 * 60_000
// A 4 MB board plus its index and receipts can take several GitHub requests.
// Report a slow check without mistaking a deadline for cancellation.
const CHECK_TIMEOUT_MS = 90_000
const withTimeout = <T>(promise: Promise<T>, ms: number, expire: () => void): Promise<T> => new Promise((resolve, reject) => {
  const timer = setTimeout(() => { expire(); reject(new GitHubError("timeout")) }, ms)
  promise.then(
    (value) => { clearTimeout(timer); resolve(value) },
    (error) => { clearTimeout(timer); reject(error) },
  )
})
const STOPPED = Symbol()
const RECONFIGURE = Symbol()
const PREPARE = "Confirm this board's Seed or Join before enabling sync."
const TARGET = "The saved queue belongs to a different target and cannot be redirected. Disconnect and reconnect this board to change it."
// Publish in bounded commits. This is independent of the receipt/conflict cap:
// a batch can never create more conflicts than one commit may carry.
const PUBLISH_BATCH = 50
// GitHub's read endpoints can briefly disagree with the branch a commit just
// moved. Two bounded retries clear that read/compare race without hiding a
// real fault: the third failure is reported exactly as before.
const READ_RETRIES = 2
const READ_BACKOFF_MS = 250
const readRace = (error: unknown) => error instanceof GitHubError && error.code === "unsafe"
class Attention extends Error {}
/** The retained binding and the owner settings no longer name one target. */
class TargetChange extends Attention {}
async function verifyRemote<T>(request: Promise<T>): Promise<T> {
  try { return await request } catch (error) {
    // A nested `.kanban/` layout is a named owner condition with its own Join
    // guidance, not a replica that needs reconciliation. Keep the message.
    if (error instanceof NestedLayoutError) throw error
    if (!(error instanceof GitHubError) || ["timeout", "unknown"].includes(error.code)) {
      throw new storage.ReplicaReconciliationRequired()
    }
    throw error
  }
}
const sameSettings = (saved: SyncConfig | undefined, config: SyncConfig) =>
  !!saved && equal({ ...saved, replica: { name: saved.replica?.name } }, { ...config, replica: { name: config.replica.name } })
const hasReplica = (saved: SyncConfig) => syncIdentifier(saved.replica?.id)
const snapshotKey = (config: SyncConfig) => JSON.stringify([targetKey(config), config.repo.nameWithOwner, config.replica.id])

export function startWorker(deps: WorkerDependencies) {
  let status = { ...OFF_STATUS }
  let stopped = false, running = false
  let immediate = true, reload = false
  let localAt = Infinity, firstLocal = Infinity
  let nextPoll = Infinity, retryAt = 0, failures = 0, limited = false
  let lastAttempt: number | undefined
  let idleAfter = 0
  let known: SyncConfig | undefined
  let sleeper: AbortController | undefined
  let readSleeper: AbortController | undefined
  let started = false, sleeping = false
  const idleWaiters = new Set<() => void>()
  let verified: { target: string; expires: number } | undefined
  // The default branch is a fact of the verified repository; every layout read
  // and write refuses a non-default branch unless this worker holds the exact
  // scoped `.kanban/` transport and its explicit repo-local policy.
  let defaultBranch: string | undefined
  let branchPolicy: BranchPolicy | undefined
  let remote: (RemoteValue & { validator?: DocumentValidator }) | undefined
  let headEtag: string | undefined
  let snapshotBinding: string | undefined
  const forgetSnapshot = () => {
    remote = undefined
    headEtag = undefined
    snapshotBinding = undefined
  }
  const matchesSnapshot = (current: Awaited<ReturnType<WorkerStore["inspect"]>>, head: string) =>
    current?.sync?.receipt.head === head && !!current.sync.config && snapshotKey(current.sync.config) === snapshotBinding
  // GitHub's x-poll-interval is a floor for the next idle check.
  let pollFloor = 0
  let spinner: ReturnType<typeof setTimeout> | undefined
  let expired = false
  const alive = () => { if (stopped || expired) throw STOPPED }
  const schedule = () => sleeper?.abort()
  const markIdle = () => {
    if (!started || !sleeping) return
    for (const check of [...idleWaiters]) {
      idleWaiters.delete(check)
      check()
    }
  }
  /** Resolve after startup and current work yield to a real or injected sleep. */
  const idle = () => {
    if (stopped) return done
    return new Promise<void>((resolve) => {
      const check = () => {
        if (stopped) { resolve(done); return }
        if (started && sleeping) { resolve(); return }
        idleWaiters.add(check)
      }
      // A clock may have woken this sleep before the worker continuation runs.
      queueMicrotask(check)
    })
  }
  const sleep = async (ms: number, signal: AbortSignal) => {
    sleeping = true
    markIdle()
    try { await deps.sleep(ms, signal) } finally { sleeping = false }
  }
  const timing = (ms: number) => ms + Math.max(-ms * 0.05, Math.min(ms * 0.05, deps.jitter?.(ms) ?? 0))
  // Events are transitions, not check results: a fresh lastCheckAt alone is not news.
  const meaningful = (a: SyncStatus, b: SyncStatus) =>
    a.state !== b.state || a.pending !== b.pending || a.conflicts !== b.conflicts || a.message !== b.message
  const notify = (patch: Partial<SyncStatus>) => {
    const next = { ...status, ...patch }
    if (next.message === undefined) delete next.message
    if (stopped) return
    const changed = meaningful(status, next)
    status = next
    if (changed) deps.emit({ ...next })
  }
  const stopSpinner = () => {
    if (spinner !== undefined) { clearTimeout(spinner); spinner = undefined }
  }
  const armSpinner = () => {
    if (stopped || spinner !== undefined) return
    // A fast no-op completes before this fires, so the Board icon never flashes.
    spinner = setTimeout(() => {
      spinner = undefined
      if (!stopped) notify({ state: "syncing", message: undefined, nextRetryAt: null })
    }, deps.emitDelay ?? 300)
    spinner.unref?.()
  }
  const counts = (current: Awaited<ReturnType<WorkerStore["inspect"]>>) => ({
    pending: current?.sync?.pending.length ?? 0,
    conflicts: current?.sync?.conflicts.length ?? 0,
  })
  const checkSettings = async (config: SyncConfig) => {
    alive()
    const latest = await deps.readConfig()
    alive()
    // A missing or paused entry is re-read by the next cycle. A different
    // target is reported, never retried in place: the queue cannot be redirected.
    if (!latest || latest.paused) throw RECONFIGURE
    if (targetKey(config) !== targetKey(latest) || config.repo.nameWithOwner !== latest.repo.nameWithOwner) {
      throw new TargetChange(TARGET)
    }
  }

  async function check(config: SyncConfig, onProbe: () => void) {
    const { repo, branch, path, boardId } = config
    const target = JSON.stringify([repo.id, repo.nameWithOwner, branch, config.repoLocal])
    let current = await deps.store.inspect()
    alive()
    if (current?.error) throw new Attention("Export and recover the unreadable board before syncing.")
    const saved = current?.sync?.config
    if (saved && targetKey(saved) !== targetKey(config)) throw new TargetChange(TARGET)
    if (!saved) throw new Attention(PREPARE)
    if (remote && (!matchesSnapshot(current, remote.commit) || saved.repo.nameWithOwner !== repo.nameWithOwner)) forgetSnapshot()
    await checkSettings(config)
    let effective: BoundSyncConfig | undefined
    if (verified?.target !== target || verified.expires <= deps.now()) {
      const metadata = await verifyRemote(deps.transport.repo(repo))
      alive()
      if (metadata.id !== repo.id) throw new GitHubError("unsafe")
      if (!metadata.private) throw new GitHubError("private")
      verified = { target, expires: deps.now() + VERIFY_FOR }
      defaultBranch = metadata.defaultBranch
      branchPolicy = undefined
      // The one explicit exception: the exact transport object produced by
      // repoLocalTransport, on its own dedicated branch. `repoLocalScope`
      // verifies identity (never behaviour) and `repoLocalBranchPolicy` re-reads
      // metadata and pins that exact object. Every other transport keeps the
      // default-branch rule.
      if (repoLocalScope(deps.transport)?.branch === branch) {
        branchPolicy = await repoLocalBranchPolicy({ transport: deps.transport, repo, branch, defaultBranch })
        alive()
      }
    }
    // Every read and write below goes through the multi-project layout: the
    // project's file is resolved from `boards/index.json` at the exact head, and
    // a write commits the index and the board file together.
    const layout = layoutTransport({ transport: deps.transport, repo, branch, projectId: boardId, legacyPath: path, defaultBranch,
      ...(branchPolicy && { branchPolicy }) })

    type Observed = { head: string; unchanged: boolean }
    /** One read of the branch head and, when it moved, of the document at that exact commit. */
    async function observe(): Promise<Observed> {
      await checkSettings(config)
      let head: string | null
      let nextHeadEtag: string | undefined
      if (deps.transport.probeHead) {
        // A download can outlive a failed local save. Only skip an applied head.
        const applied = remote && remote.commit === current?.sync?.receipt.head ? remote.commit : undefined
        const live = config.intervalMs === 15_000 ? { previous: applied } : undefined
        if (live) onProbe()
        const sentTag = live ? undefined : headEtag
        const probe = await verifyRemote(deps.transport.probeHead(repo, branch, sentTag, live))
        alive()
        if (probe.pollAfterMs) pollFloor = Math.max(pollFloor, deps.now() + probe.pollAfterMs)
        if (probe.notModified) {
          // A 304 says our saved snapshot is current: no decode, no store write, no event.
          if (!applied || (!live && !sentTag)) throw new GitHubError("unsafe")
          return { head: applied, unchanged: true }
        }
        head = probe.value.head
        nextHeadEtag = probe.etag
      } else {
        head = await verifyRemote(deps.transport.head(repo, branch))
      }
      alive()
      if (!head) throw new GitHubError("missing")
      if (!commitId(head)) throw new GitHubError("unsafe")
      const previous = current?.sync?.receipt.head ?? null
      if (previous && previous !== head) {
        await verifyRemote(deps.transport.assertDescendant(repo, previous, head))
        alive()
      }
      if (!remote || remote.commit !== head) {
        const probe = await verifyRemote(layout.watchDocument(head, remote?.validator))
        alive()
        if (probe.pollAfterMs) pollFloor = Math.max(pollFloor, deps.now() + probe.pollAfterMs)
        if (probe.notModified) {
          // The mapping and the verified raw Git blob both match. Reconcile
          // the new head without downloading or decoding those bytes again.
          if (!remote?.validator || probe.validator !== remote.validator) throw new GitHubError("unsafe")
          current = await deps.store.inspect()
          alive()
          if (!matchesSnapshot(current, remote.commit)) throw RECONFIGURE
          remote = { ...remote, commit: head }
        } else {
          if (probe.value.commit !== head) throw new GitHubError("unsafe")
          const decoded = validateRemote(probe.value.text, { boardId })
          if ("error" in decoded) {
            const error = decoded.error
            throw new GitHubError(error === "oversize" ? "oversize" : error === "schema" ? "schema" : "unsafe")
          }
          remote = { value: decoded.value, commit: head, sealed: probe.value.sealed, validator: probe.validator }
        }
      }
      if (!remote) throw new GitHubError("unsafe")
      headEtag = nextHeadEtag
      return { head, unchanged: false }
    }

    /**
     * A head, ETag or document that disagrees for a moment while our own commit
     * or a peer's publish is landing is a read race, not an unsafe repository:
     * retry it quietly and keep the reported state untouched. A stale ETag is
     * cleared so the retry reads instead of answering 304 again. A repeating
     * fault still reaches the caller and reports the existing safe message.
     */
    async function observeQuietly(): Promise<Observed> {
      for (let attempt = 0; ; attempt++) {
        try {
          const observed = await observe()
          // A retried read was deliberately silent; the spinner may resume only
          // once the read actually succeeded, so a slow retry cannot flash it.
          if (attempt > 0) armSpinner()
          return observed
        } catch (error) {
          alive()
          if (!readRace(error) || attempt >= READ_RETRIES) throw error
          forgetSnapshot()
          // The retry is not a reportable transition: hold the spinner so a
          // recovered race emits no syncChanged event at all.
          stopSpinner()
          const race = new AbortController()
          readSleeper = race
          try { await sleep(READ_BACKOFF_MS * (attempt + 1), race.signal) }
          finally { if (readSleeper === race) readSleeper = undefined }
          alive()
        }
      }
    }

    /** Apply the observed snapshot to the local working copy. Never retried. */
    async function settle(observed: Observed): Promise<Observed> {
      if (observed.unchanged) return observed
      const { head } = observed
      const previous = current?.sync?.receipt.head ?? null
      if (!remote) throw new GitHubError("unsafe")
      const { value } = remote
      if (!current?.sync?.config) throw RECONFIGURE
      await checkSettings(config)
      const result = await deps.store.reconcile(config, {
        ...value, accepted: allAccepted(value.accepted, remote.sealed), expectedHead: previous, head,
      }, deps.checkout)
      alive()
      effective = result.config
      if (result.changedVersion !== undefined) deps.changed(result.changedVersion)
      current = await deps.store.inspect()
      alive()
      snapshotBinding = snapshotKey(result.config)
      if (!matchesSnapshot(current, head)) throw RECONFIGURE
      return { head, unchanged: false }
    }

    /** The saved board ID is a local fact: a mismatch is reported, never retried. */
    async function pull(): Promise<Observed> {
      if (remote && remote.value.boardId !== boardId) throw new GitHubError("unsafe")
      return settle(await observeQuietly())
    }

    const first = await pull()
    let head = first.head
    if (first.unchanged) {
      current = await deps.store.inspect()
      alive()
      // Another writer may have advanced the receipt during the probe.
      // Retry unconditionally so the normal ancestry check runs first.
      if (!matchesSnapshot(current, head)) throw RECONFIGURE
      if (!current?.sync?.pending.length) return
      // A 304 validates the snapshot, not this cycle's local identity.
      // Reconcile queued work against that snapshot before publishing.
      await settle({ head, unchanged: false })
    }
    for (let retries = 0, batches = 0; batches < 8;) {
      current = await deps.store.inspect()
      alive()
      if (!current?.sync?.pending.length) return
      // An edit could arrive just after a no-op pull skipped loading the document.
      if (remote?.commit !== head) {
        head = (await pull()).head
        if (remote?.commit !== head) return
      }
      await checkSettings(config)
      if (!effective) throw new storage.MissingReplicaIdentity()
      const binding = bindingKey(effective)
      const pending = await deps.store.preparePublish(binding, head)
      if (!pending.length) return
      await checkSettings(config)
      let result: Awaited<ReturnType<typeof publish>>
      // Even a lost or refused publication reply cannot carry a document or
      // branch validator forward to the next observation.
      remote.validator = undefined
      headEtag = undefined
      try {
        result = await publish({
          commit: layout.commit,
          commitReplay: async (ref, request, batches, observed) => {
            await checkSettings(config)
            return layout.commitReplay(ref, request, batches, observed)
          },
        }, effective, pending.slice(0, PUBLISH_BATCH), remote)
      } catch (error) {
        if (!(error instanceof GitHubError) || !["conflict", "timeout", "unknown"].includes(error.code)) throw error
        const priorHead = head
        // Read back even when the branch did not move. Neither validator nor
        // a cached document can establish the outcome of an uncertain write.
        forgetSnapshot()
        head = (await pull()).head // Never blindly resend an uncertain update.
        const latest = await deps.store.inspect()
        alive()
        if (!latest?.sync?.pending.length) return
        if ((error.code !== "conflict" && priorHead === head) || retries++ >= 3) throw error
        continue
      }
      alive()
      if (result.head === head) throw new GitHubError("unsafe")
      const saved = await deps.store.applyRemote({ binding, expectedHead: head, head: result.head,
        board: result.nextDocument.board, accepted: result.accepted, conflicts: result.nextDocument.conflicts })
      alive()
      if (!saved) throw RECONFIGURE
      if (saved.changed) deps.changed(saved.version)
      remote = { value: result.nextDocument, commit: result.head, sealed: result.sealed }
      head = result.head
      retries = 0
      batches++
    }
    localAt = Math.min(localAt, deps.now() + 2_000)
  }

  async function cycle(onlyReload: boolean) {
    let config: SyncConfig | undefined
    let request: Promise<void> | undefined
    let doingNetwork = false
    let probeStarted: number | undefined
    let succeeded = false
    try {
      const current = await deps.store.inspect()
      alive()
      const details = counts(current)
      try { config = await deps.readConfig() } catch (error) {
        notify(details)
        throw error
      }
      alive()
      const prior = known
      known = config
      if (prior && config && (targetKey(prior) !== targetKey(config) ||
          prior.repo.nameWithOwner !== config.repo.nameWithOwner)) forgetSnapshot()
      if (!config || config.paused) {
        forgetSnapshot()
        if (config && current?.sync?.installIdentity && current.sync.config && hasReplica(current.sync.config) &&
            targetKey(config) === targetKey(current.sync.config) && !sameSettings(current.sync.config, config)) {
          await deps.store.setConfig(config, { settingsOnly: true })
        }
        notify({ ...details, state: config ? "paused" : "off", nextRetryAt: null, message: undefined })
        return
      }
      if (!current?.sync?.config) {
        forgetSnapshot()
        notify({ ...details, state: "needs-attention", nextRetryAt: null, message: PREPARE })
        return
      }
      if (onlyReload && !limited && (!prior || prior.paused)) retryAt = 0
      const cooldown = current.sync.cooldownUntil
      if (cooldown && deps.now() < cooldown) {
        retryAt = Math.max(retryAt, cooldown)
        limited = true
      }
      if (deps.now() < retryAt) {
        notify({ ...details, ...(limited && { state: "needs-attention", message: new GitHubError("rate_limit").message }),
          nextRetryAt: retryAt })
        return
      }
      // Changing only scheduling settings recomputes the idle deadline from
      // the previous attempt without sending an extra request (unless already due).
      if (onlyReload && prior && !prior.paused && status.state === "connected" && targetKey(prior) === targetKey(config) &&
          prior.repo.nameWithOwner === config.repo.nameWithOwner && lastAttempt !== undefined) {
        nextPoll = Math.max(lastAttempt + timing(config.intervalMs), pollFloor, idleAfter)
        if (deps.now() < nextPoll) {
          const saved = current?.sync?.config
          if (current?.sync?.installIdentity && saved && hasReplica(saved) && targetKey(saved) === targetKey(config) &&
              !sameSettings(saved, config)) await deps.store.setConfig(config, { settingsOnly: true })
          return
        }
      }
      doingNetwork = true
      armSpinner()
      request = check(config, () => { probeStarted = deps.now() })
      await withTimeout(request, CHECK_TIMEOUT_MS, () => {
        expired = true
        readSleeper?.abort()
      })
      const after = await deps.store.inspect()
      alive()
      retryAt = 0
      limited = false
      failures = 0
      const quarantined = after?.sync?.quarantined.length
      notify({ ...counts(after), state: quarantined ? "needs-attention" : "connected", lastCheckAt: deps.now(),
        nextRetryAt: null, message: quarantined ? "Some local changes need review before they can be shared." : undefined })
      succeeded = true
    } catch (error) {
      const github = error instanceof GitHubError
      const target = error instanceof TargetChange
      const rateLimited = github && error.code === "rate_limit"
      if (rateLimited) {
        const until = deps.now() + Math.max(1_000, error.retryAfterMs ?? 60_000)
        retryAt = Math.max(retryAt, until)
        limited = true
        // Save even if the last location closed while the request was in flight.
        if (config) await deps.store.saveCooldown(targetKey(config), until).catch(() =>
          deps.log("Kanban could not save the GitHub cooldown. The current worker will still wait."))
      }
      // Never validate a snapshot that failed to download or reconcile,
      // even when a settings change immediately restarts the cycle.
      forgetSnapshot()
      if (stopped || error === STOPPED) return
      if (error === RECONFIGURE) { immediate = true; return }
      const typed = error instanceof SettingsError || error instanceof Attention || error instanceof storage.MissingReplicaIdentity ||
        error instanceof storage.ReplicaReconciliationRequired || error instanceof IdentityError || error instanceof NestedLayoutError
      const attention = typed ||
        github && ["auth", "missing", "private", "unsafe", "oversize", "schema", "rate_limit", "receipt_window_full", "receipt_epoch_invalid", "legacy_layout",
          "not_default_branch"].includes(error.code)
      const message = github ? new GitHubError(error.code).message :
        typed ? error.message : "Kanban sync could not check the saved board."
      // Settings errors must not shorten a GitHub rate limit already in force.
      // A changed target is not retryable in place: keep the normal poll deadline
      // instead of re-arming an immediate cycle (that would spin without sleeping).
      if (!rateLimited && !target) retryAt = Math.max(retryAt, deps.now() + Math.min(300_000, 5_000 * 2 ** Math.min(failures++, 6)))
      verified = undefined
      deps.log(message)
      let latest: Partial<SyncStatus> = {}
      try { latest = counts(await deps.store.inspect()) } catch { /* keep the previous counts */ }
      notify({ ...latest, state: attention ? "needs-attention" : "error", message, nextRetryAt: target ? null : retryAt })
    } finally {
      stopSpinner()
      // A deadline cannot undo a write already sent. Hold the registry slot
      // through settlement, including when stop() races the deadline.
      if (expired) {
        await request?.catch(() => {})
        expired = false
        verified = undefined
        forgetSnapshot()
      }
      if (doingNetwork) {
        const finished = deps.now()
        // Space fast probes from the last request, not the end of a large
        // download. Never overlap checks or spin after an overrun.
        lastAttempt = succeeded && probeStarted !== undefined ? probeStarted : finished
        idleAfter = finished + 1_000
        nextPoll = Math.max(lastAttempt + timing(config?.intervalMs ?? DEFAULT_INTERVAL), pollFloor, idleAfter)
      } else if (nextPoll <= deps.now()) {
        nextPoll = Math.max(deps.now() + timing(config?.intervalMs ?? DEFAULT_INTERVAL), pollFloor)
      }
    }
  }

  const done = Promise.resolve().then(async () => {
    started = true
    while (!stopped) {
      const now = deps.now()
      const due = Math.max(retryAt, Math.min(nextPoll, localAt, immediate ? now : Infinity))
      const at = reload ? now : due
      if (at > now) {
        sleeper = new AbortController()
        await sleep(Math.min(at - now, 2_147_483_647), sleeper.signal)
        sleeper = undefined
        continue
      }
      const onlyReload = reload && due > now
      reload = false
      if (!onlyReload) {
        immediate = false
        localAt = firstLocal = Infinity
      }
      // Consume an expired retry deadline; leave a future one in force.
      if (retryAt <= now) { retryAt = 0; limited = false }
      running = true
      try { await cycle(onlyReload) } finally { running = false }
      if (nextPoll === Infinity) nextPoll = deps.now() + timing(known?.intervalMs ?? DEFAULT_INTERVAL)
      if (retryAt > deps.now()) nextPoll = Math.min(nextPoll, retryAt)
    }
  })
  return {
    status: () => ({ ...status }),
    idle,
    now() {
      if (!running && deps.now() >= retryAt) { immediate = true; schedule() }
    },
    reload() { reload = true; schedule() },
    localWrite() {
      const now = deps.now()
      firstLocal = Math.min(firstLocal, now)
      localAt = Math.min(now + 2_000, firstLocal + 4_000)
      schedule()
    },
    stop() {
      stopped = true
      stopSpinner()
      readSleeper?.abort()
      schedule()
      for (const check of [...idleWaiters]) {
        idleWaiters.delete(check)
        check()
      }
      return done
    },
  }
}

export function workerSleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const stop = () => { clearTimeout(timer); signal.removeEventListener("abort", stop); resolve() }
    const timer = setTimeout(stop, ms)
    timer.unref?.()
    if (signal.aborted) stop()
    else signal.addEventListener("abort", stop, { once: true })
  })
}
