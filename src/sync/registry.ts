import { movedLayoutScope, repoLocalScope } from "./repo-local-remote"
import { OFF_STATUS } from "./status"
import { startWorker, type WorkerDependencies, type WorkerStore } from "./worker"

type Worker = ReturnType<typeof startWorker>

/**
 * One registered location. A worker never crosses targets: its transport,
 * store and settings all belong to one exact `.kanban/` scope, one moved-layout
 * approval or the default GitHub transport.
 */
type Owner = {
  deps: WorkerDependencies
  target: string
  start: typeof startWorker
  seq: number
  persistent: boolean
}

type Active = {
  target: string
  /** The representative this worker was launched with. */
  selected: Owner
  /** The owners this worker may read through. Never contains another target. */
  owners: Set<Owner>
  worker: Worker
}

type Project = {
  owners: Set<Owner>
  active?: Active
  /** Every registration/release/switch of this project is serialized here. */
  serial: Promise<void>
  seq: number
}

/** A preferred owner and whether the strict approval probe proved it current. */
type Choice = { owner: Owner; current: boolean }

// Desktop imports separate module graphs for the persistent and checkout
// locations in one JS realm. Version the shared shape, not the module URL.
// There is deliberately one registry key for every build: a second key would
// let two workers own one project at the same time. Mixed builds stay
// ambiguous, because a graph that predates moved classification registers a
// moved transport as "default" and this registry cannot tell that owner apart
// from a plain default location. The supported resolution is a full service
// restart, which rebuilds every loaded location; no cross-version
// compatibility is claimed.
const registryKey = Symbol.for("opencode-kanban.sync.projects.v1")
const host = globalThis as typeof globalThis & { [registryKey]?: Map<string, Project> }
const projects = host[registryKey] ??= new Map<string, Project>()

/**
 * The transport class and identity of one owner, encoded as a target string.
 * The checkout, repository ID and branch are the stable scope of a
 * repository-local transport; the name is normalized because GitHub names
 * compare case-insensitively. A moved registration is identified by its
 * approved repository, branch, board and migration commit, so it never shares
 * a worker with a plain default location or with another approval. A different
 * approval is a different target, so a worker built for one can never serve
 * the other. An older module graph has no moved identity, so it registers the
 * same transport as a plain default owner; that ambiguity cannot be resolved
 * here (see the registry key note about a full service restart).
 */
function targetOf(deps: WorkerDependencies): string {
  const scope = repoLocalScope(deps.transport)
  if (scope) return JSON.stringify(["repo", deps.checkout, scope.repo.id, scope.repo.nameWithOwner.toLowerCase(), scope.branch])
  const moved = movedLayoutScope(deps.transport)
  if (moved) {
    return JSON.stringify(["moved", moved.repo.id, moved.repo.nameWithOwner.toLowerCase(), moved.branch,
      moved.boardId, moved.migrationCommit])
  }
  return "default"
}

/**
 * Classify a target string. Owners may have been registered by another Desktop
 * module graph, so the shared registry judges them only by this string and
 * never by this graph's private transport identity tables. Only the exact
 * `repo` shape is a checkout authority and only the exact `moved` shape is a
 * moved registration; an unknown value gets the least authority and, because
 * its string stays distinct, never shares a worker with a default owner.
 */
function kindOf(target: string): "default" | "moved" | "checkout" {
  if (target === "default") return "default"
  try {
    const value: unknown = JSON.parse(target)
    if (Array.isArray(value) && value[0] === "repo") return "checkout"
    if (Array.isArray(value) && value[0] === "moved") return "moved"
  } catch { /* not a target this registry understands */ }
  return "default"
}

/**
 * Authority order, strongest first: an approved checkout, a moved
 * registration, a plain default location. A moved registration stays on
 * ordinary `main`; it never gains the checkout's data-branch exception.
 */
const rank = (kind: ReturnType<typeof kindOf>) => kind === "checkout" ? 2 : kind === "moved" ? 1 : 0

/**
 * Whether a moved owner's captured approval still matches the owner files and
 * saved authorization. `readConfig` is deliberately not used: it tolerates a
 * paused or missing entry, while an approval probe must fail closed. An owner
 * from a module graph that cannot supply the probe is never current.
 */
async function provesCurrent(owner: Owner): Promise<boolean> {
  const probe = owner.deps.probeApproval
  if (!probe) return false
  try { return await probe() === true } catch { return false }
}

/**
 * The owner whose transport should run now. A checkout always wins over a
 * moved registration and a moved registration over a default one. Among
 * default owners a persistent location wins, then the newest; among checkout
 * owners the newest wins so a changed approval takes effect instead of
 * silently reusing the old transport.
 *
 * A moved owner is still on ordinary `main` and may only run while its strict
 * approval probe succeeds. Competing moved approvals are probed newest first
 * and a stale owner is skipped, so a newer stale registration cannot displace
 * the current one. If none is current the newest moved owner is returned with
 * `current: false`: the project must stop writing, never fall back to the
 * unapproved repository root. Membership is checked again after every probe,
 * because a release or registration can land while it awaits.
 */
async function preferred(owners: Set<Owner>): Promise<Choice | undefined> {
  for (;;) {
    let best: Owner | undefined
    for (const owner of owners) {
      if (!best) { best = owner; continue }
      const kind = kindOf(owner.target), bestKind = kindOf(best.target)
      const order = rank(kind), bestOrder = rank(bestKind)
      if (order !== bestOrder) { if (order > bestOrder) best = owner; continue }
      if (kind === "default" && owner.persistent !== best.persistent) { if (owner.persistent) best = owner; continue }
      if (owner.seq > best.seq) best = owner
    }
    if (!best) return undefined
    if (kindOf(best.target) !== "moved") return { owner: best, current: true }
    const moved = [...owners].filter((owner) => kindOf(owner.target) === "moved").sort((a, b) => b.seq - a.seq)
    for (const owner of moved) {
      if (!owners.has(owner)) continue
      if (!await provesCurrent(owner)) continue
      if (owners.has(owner)) return { owner, current: true }
    }
    const fallback = moved.find((owner) => owners.has(owner))
    if (fallback) return { owner: fallback, current: false }
    // Every moved owner was released while probing: judge the rest afresh.
  }
}

export const wakeProjectWorker = (projectKey: string) => projects.get(projectKey)?.active?.worker.localWrite()

/**
 * One worker at a time, reading only through owners of its own exact target.
 * `selected` is the representative reconciliation chose: it stays the
 * representative for this launch even when other owners of the same target
 * exist or join later. Only its release hands the worker to another owner.
 */
function launch(project: Project, owners: Set<Owner>, selected: Owner): Worker {
  let last: Owner | undefined = selected
  const get = (): Owner => {
    if (owners.has(selected)) return (last = selected)
    let chosen: Owner | undefined
    for (const candidate of owners) {
      if (!chosen) { chosen = candidate; continue }
      if (candidate.persistent !== chosen.persistent) { if (candidate.persistent) chosen = candidate; continue }
      if (candidate.seq > chosen.seq) chosen = candidate
    }
    // The set is target-private: a released owner is kept as the last value so an
    // in-flight request finishes against its own store, never another target's.
    return (last = chosen ?? last ?? owners.values().next().value ?? last!)
  }
  const store: WorkerStore = {
    inspect: () => get().deps.store.inspect(),
    setConfig: (...args) => get().deps.store.setConfig(...args),
    reconcile: (...args) => get().deps.store.reconcile(...args),
    saveCooldown: (...args) => get().deps.store.saveCooldown(...args),
    preparePublish: (...args) => get().deps.store.preparePublish(...args),
    applyRemote: (...args) => get().deps.store.applyRemote(...args),
  }
  const fanout = (send: (owner: Owner) => void) => {
    for (const owner of [...project.owners]) {
      try { send(owner) } catch { /* notifications cannot undo durable work */ }
    }
  }
  // Only the module that wrapped this transport can verify its private scope.
  return selected.start({
    ...selected.deps,
    store,
    readConfig: () => get().deps.readConfig(),
    emit: (status) => fanout((owner) => owner.deps.emit(status)),
    changed: (version) => fanout((owner) => owner.deps.changed(version)),
  })
}

/**
 * Bring the project to its preferred target. The old worker is stopped and
 * fully drained before the next one exists, so two workers can never submit a
 * request or a write at the same time. Preference is recomputed after the
 * drain and after every probe await because owners may have registered or
 * released while it ran.
 */
async function reconcile(projectKey: string, project: Project): Promise<void> {
  const best = await preferred(project.owners)
  if (!best) {
    const active = project.active
    project.active = undefined
    if (active) await active.worker.stop().catch(() => {})
    if (!project.owners.size && projects.get(projectKey) === project) projects.delete(projectKey)
    return
  }
  const target = best.owner.target
  const active = project.active
  if (active?.target === target && active.owners.size) {
    for (const owner of project.owners) if (owner.target === target) active.owners.add(owner)
    // Keep the running worker unless a different owner has been proved current:
    // the stop-writes fallback is not worth a relaunch, but a current newcomer is.
    if (active.selected === best.owner || !best.current) return
  }
  const previous = project.active
  project.active = undefined
  if (previous) await previous.worker.stop().catch(() => {})
  for (;;) {
    const next = await preferred(project.owners)
    if (!next) {
      if (!project.owners.size && projects.get(projectKey) === project) projects.delete(projectKey)
      return
    }
    // preferred rechecks after its own awaits; this check covers a release or
    // registration that landed after it returned.
    if (!project.owners.has(next.owner)) continue
    const owners = new Set([...project.owners].filter((owner) => owner.target === next.owner.target))
    // No await between the membership check and this launch: the set cannot
    // be empty and its representative cannot be absent.
    if (!owners.has(next.owner)) continue
    project.active = { target: next.owner.target, selected: next.owner, owners, worker: launch(project, owners, next.owner) }
    return
  }
}

function schedule(projectKey: string, project: Project): Promise<void> {
  const next = project.serial
    .then(() => reconcile(projectKey, project))
    .catch((error) => { console.warn("[kanban] sync worker switch failed", error) })
  project.serial = next
  return next
}

/**
 * Register one location for a project. Locations of different transports share
 * the project, but exactly one worker runs at a time and it only ever reads
 * through owners of its own target: an approved checkout takes over from a
 * moved or default location, and gives the project back when it unloads. A
 * moved registration takes over from a default location and gives it back on
 * release, so an approved rollback returns to the ordinary transport. While a
 * moved registration exists the project stops rather than revert to the
 * unapproved repository root.
 */
export function registerWorker(projectKey: string, owner: WorkerDependencies) {
  let project = projects.get(projectKey)
  if (!project) {
    project = { owners: new Set(), serial: Promise.resolve(), seq: 0 }
    projects.set(projectKey, project)
  }
  const entry: Owner = { deps: owner, target: targetOf(owner), start: startWorker,
    seq: ++project.seq, persistent: owner.persistent === true }
  project.owners.add(entry)
  void schedule(projectKey, project)

  const current = project
  let released: Promise<void> | undefined
  const ownsActive = () => current.active?.owners.has(entry) ?? false
  return {
    status: () => current.active?.worker.status() ?? { ...OFF_STATUS },
    idle: () => {
      const tail = current.serial
      return tail.then(() => current.active?.worker.idle() ?? Promise.resolve())
    },
    now() { if (ownsActive()) current.active!.worker.now() },
    reload() { if (ownsActive()) current.active!.worker.reload() },
    localWrite() { if (ownsActive()) current.active!.worker.localWrite() },
    release() {
      if (released) return released
      current.owners.delete(entry)
      current.active?.owners.delete(entry)
      released = schedule(projectKey, current)
      return released
    },
  }
}
