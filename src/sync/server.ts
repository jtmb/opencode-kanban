import { randomUUID } from "node:crypto"
import { watchFile, unwatchFile, type Stats } from "node:fs"
import { dirname } from "node:path"
import { emptyBoard } from "../model"
import { read, readMovedAuthorization, type ServerStore } from "../server-store"
import { bindingActions, retainedSync, sameRepo, type RepoLocalSync } from "./bind"
import { targetKey, validateConfig, type SyncConfig } from "./config"
import { configFile, syncHome } from "./paths"
import { identityStore, movedIdentityTransaction } from "./identity"
import { layoutStatus } from "./layout-remote"
import { boardLibrary, repoLocalBranchPolicy } from "./library"
import { freshJoinClient } from "./moved-join"
import { projectBoard } from "./projection"
import { KANBAN_DATA_BRANCH, movedLayoutTransport, repoLocalTransport } from "./repo-local-remote"
import { movedLayout } from "./moved-layout"
import { resolveRepoLocalRemote, type RepoLocalRemoteAuthority } from "./repo-local-runtime"
import { backupBoard, readConfigFile } from "./settings-store"
import { OFF_STATUS } from "./status"
import { createGitHubTransport } from "./github"
import { registerWorker } from "./registry"
import { workerSleep, workerStore, type WorkerDependencies } from "./worker"

/**
 * Decide how one project's sync should run.
 *
 * The owner approval is keyed by the exact project key and names one absolute
 * checkout that must resolve (realpath) to the checkout this location serves;
 * the verified numeric repository ID, compared together with its
 * case-insensitive name, is the identity used here. This function reads owner
 * settings and the saved board, never the network. A repository-local branch is
 * honoured only for the exact approved repository and only when no unrelated
 * legacy binding or retained history would be displaced; otherwise it is
 * blocked and the worker claims nothing.
 */
export async function resolveRepoLocalActivation(input: {
  projectKey: string
  store: ServerStore
  file?: string
  /** The authority already resolved for this exact project and checkout, if any. */
  authority?: RepoLocalRemoteAuthority
}): Promise<RepoLocalSync> {
  const file = input.file ?? configFile()
  let owner: SyncConfig | undefined
  try { owner = (await readConfigFile(file))[input.projectKey] } catch { owner = undefined }
  const { authority } = input
  // Nothing names the data branch and nothing is approved: the default path.
  // Returning here keeps plugin setup free of any board-store access.
  if (owner?.branch !== KANBAN_DATA_BRANCH && !authority) return { mode: "default" }
  let saved: Awaited<ReturnType<typeof read>> | undefined
  let unreadable = false
  try { saved = await read(input.store, input.projectKey) } catch { unreadable = true }
  const sync = saved?.sync
  const binding = sync?.config
  // Old releases allowed an ordinary default branch called kanban/data.
  // Only marked settings may use the new namespace. Never reinterpret an
  // existing, unmarked binding merely because an approval was added.
  if (binding?.branch === KANBAN_DATA_BRANCH && !binding.repoLocal && !owner?.repoLocal &&
      (!owner || targetKey(owner) === targetKey(binding))) return { mode: "default" }
  const dataTarget = owner?.branch === KANBAN_DATA_BRANCH || binding?.branch === KANBAN_DATA_BRANCH
  if (!dataTarget) {
    // An approval is an explicit opt-in only for a project with no connection
    // yet; a saved, retained or configured connection is never moved to it.
    if (owner || sync || unreadable || !authority) return { mode: "default" }
    return { mode: "scoped", authority }
  }
  if (unreadable) {
    return { mode: "blocked", reason: "The saved board entry is unreadable; repository-local sync was not started." }
  }
  if (!authority) {
    return { mode: "blocked", reason: "Repository-local sync is configured, but the owner has not approved a repository identity for this exact checkout. Nothing was started." }
  }
  if (owner && (!owner.repoLocal || owner.branch !== KANBAN_DATA_BRANCH || !sameRepo(owner.repo, authority.repo))) {
    return { mode: "blocked", reason: "The saved owner settings are outside this repository-local scope. Nothing was started." }
  }
  if (binding) {
    const same = binding.repoLocal && binding.branch === KANBAN_DATA_BRANCH && sameRepo(binding.repo, authority.repo)
    return same ? { mode: "scoped", authority }
      : { mode: "blocked", reason: "The saved connection is not this repository-local scope. Legacy settings and receipts are left untouched and sync was not started." }
  }
  if (retainedSync(sync)) {
    return { mode: "blocked", reason: "This project has retained sync history from another connection. It is left untouched and sync was not started." }
  }
  return { mode: "scoped", authority }
}

/** Called by normal server plugin setup, independent of UI or RPC calls. */
export function setupProjectSync(projectKey: string, store: ServerStore,
  callbacks: Pick<WorkerDependencies, "emit" | "changed">, checkout?: string,
  overrides: Partial<Pick<WorkerDependencies, "now" | "sleep" | "jitter" | "log" | "persistent">> & {
    file?: string; transport?: ReturnType<typeof createGitHubTransport>; backup?: (doc: string, version: number) => Promise<string>
    repoLocal?: RepoLocalSync
    hooks?: import("./worker").SyncHooks
  } = {}) {
  const file = overrides.file ?? configFile()
  const readProjects = () => readConfigFile(file)
  const readConfig = async () => {
    const projects = await readProjects()
    return Object.hasOwn(projects, projectKey) ? projects[projectKey] : undefined
  }
  const moved = movedLayout(file, projectKey)
  const home = overrides.file ? dirname(file) : syncHome()
  const repoLocal: RepoLocalSync = overrides.repoLocal ?? { mode: "default" }
  // A bound moved client may only reuse its saved ID; only a fresh Join may
  // create a new one. The composite decides from the request's bound ID and,
  // defensively, from whether the store still holds a binding at all.
  const identityTx = moved.approval && repoLocal.mode !== "scoped"
    ? movedIdentityTransaction(projectKey, home, async () => {
        try { return !!(await read(store, projectKey))?.sync?.config } catch { return true }
      })
    : undefined
  const identity = identityTx?.store ?? identityStore(projectKey, home)
  const local = workerStore(store, projectKey, identity, overrides.hooks)
  const baseTransport = overrides.transport ?? createGitHubTransport()
  /** Strict authorization: an existing moved binding only. Used for writes and registry probes. */
  const authorizeBound = async (owner?: SyncConfig) => {
    const sync = moved.approval ? await readMovedAuthorization(store, projectKey) : undefined
    if (sync?.config) {
      const { id: boundId, name } = sync.config.replica
      await identity({ boundId, name, used: new Set() })
    }
    // The transport calls without a cached owner after its last head check.
    // Read settings last so a pause during publication vetoes the commit.
    moved.authorize(owner ?? await readConfig(), sync)
  }
  /** Reads may bootstrap a fresh Join; a bound client keeps the strict rules. */
  const authorize = async (owner?: SyncConfig) => {
    const sync = moved.approval ? await readMovedAuthorization(store, projectKey) : undefined
    if (sync?.config) {
      const { id: boundId, name } = sync.config.replica
      await identity({ boundId, name, used: new Set() })
    }
    const resolved = owner ?? await readConfig()
    // Before the first Join there is no saved connection to authorize; the
    // bootstrap rules still require the paired approvals, Join mode and no
    // retained state.
    if (moved.approval && !sync?.config) moved.authorizeJoin(resolved, sync)
    else moved.authorize(resolved, sync)
  }
  // The registry's strict approval probe, deliberately separate from the
  // worker's settings read: `workerReadConfig` tolerates a paused or missing
  // entry, while choosing between moved registrations must fail closed. It
  // performs no identity work and never authorizes a write.
  const probeApproval = moved.approval ? async () => {
    try {
      // A location with no settings entry is never current: refuse before
      // touching its board store, so a stale registration is not even read.
      const config = await readConfig()
      if (!config) return false
      moved.authorize(config, await readMovedAuthorization(store, projectKey))
      return true
    } catch { return false }
  } : undefined
  // The scoped boundary is chosen only from an exact approved authority. Every
  // path it carries stays inside `.kanban/` on the dedicated data branch.
  const movedTransport = moved.approval
    ? movedLayoutTransport(baseTransport, moved.approval, authorizeBound, { authorizeRead: authorize })
    : undefined
  const transport = repoLocal.mode === "scoped"
    ? repoLocalTransport({ transport: baseTransport, repo: repoLocal.authority.repo, branch: repoLocal.authority.branch })
    : movedTransport ?? baseTransport
  // Setup actions see the same approved moved boundary restricted to reads:
  // a fresh Join installs a verified snapshot locally and never publishes.
  // Supplied whenever a moved approval exists, including scoped mode, so the
  // binding layer can refuse the two authorities explicitly instead of
  // silently previewing a Seed for the repository-local branch.
  const movedSetupTransport = moved.approval
    ? movedLayoutTransport(baseTransport, moved.approval, authorizeBound, { readOnly: true, authorizeRead: authorize }) : undefined
  // A worker may only ever act on the branch its transport was built for: an
  // unscoped transport never reaches the data branch (even if settings change
  // at runtime), and the scoped boundary never carries another branch.
  const allowed = async (config: SyncConfig) => {
    await authorize(config)
    if (repoLocal.mode === "scoped") return config.repoLocal === true &&
      config.branch === KANBAN_DATA_BRANCH && sameRepo(config.repo, repoLocal.authority.repo)
    if (repoLocal.mode !== "default" || config.repoLocal) return false
    if (config.branch !== KANBAN_DATA_BRANCH) return true
    const saved = (await local.inspect())?.sync?.config
    return !!saved && !saved.repoLocal && targetKey(saved) === targetKey(config)
  }
  const workerReadConfig = async () => {
    if (repoLocal.mode === "blocked") return undefined
    const config = await readConfig()
    // A paused duplicate is inert, even if another project owns the moved
    // board. Its first attempt to resume must pass the full scope checks.
    if (config?.paused && repoLocal.mode === "default" && config.branch === "main") {
      // A paused settings refresh must not turn a mode mismatch into a match.
      const saved = moved.approval && (await readMovedAuthorization(store, projectKey))?.config
      return saved ? { ...saved, paused: true } : config
    }
    return config && await allowed(config) ? config : undefined
  }
  // A blocked project claims no worker ownership at all: another location of
  // the same project (for example the exact approved checkout) must be free to
  // start its own worker, and nothing may touch the network meanwhile.
  const inertWorker = {
    status: () => ({ ...OFF_STATUS }),
    idle: async () => {},
    now() {}, reload() {}, localWrite() {},
    release: async () => {},
  }
  const worker = repoLocal.mode === "blocked" ? inertWorker : registerWorker(projectKey, {
    now: Date.now, sleep: workerSleep, jitter: (ms) => (Math.random() - 0.5) * ms * 0.1,
    log: (safe) => console.warn("[kanban] GitHub sync:", safe),
    ...overrides, transport, ...callbacks, checkout, store: local, readConfig: workerReadConfig, probeApproval,
  })
  // Observe atomic replacements, removals and repairs, even while the worker is backing off.
  // Fake-clock tests intentionally drive the worker without real-time file watchers.
  const onSettingsChanged = (next: Stats, prior: Stats) => {
    if (next.mtimeMs !== prior.mtimeMs || next.size !== prior.size || next.ino !== prior.ino) worker.reload()
  }
  if (!overrides.sleep) watchFile(file, { interval: 1_000, persistent: false }, onSettingsChanged)
  const actions = bindingActions({
    transport, store: local, readConfig, readProjects, changed: callbacks.changed, checkout, makeBoardId: randomUUID, projectKey,
    projectName: projectKey, repoLocal,
    ...(moved.approval && movedSetupTransport && {
      moved: {
        approval: moved.approval,
        read: () => readMovedAuthorization(store, projectKey),
        authorize: (owner, saved) => moved.authorizeJoin(owner, saved),
        transport: movedSetupTransport,
        ...(identityTx && { rollbackIdentity: () => identityTx.rollback() }),
      },
    }),
    backup: overrides.backup ?? ((doc, version) => backupBoard(dirname(file), doc, version)),
  })
  /** The layout operations, on the same verified repository and branch as the worker. */
  const layoutTarget = async () => {
    if (repoLocal.mode === "blocked") throw new Error(repoLocal.reason)
    const config = await readConfig()
    if (!config) throw new Error("Save owner settings for this project before managing the shared layout.")
    const settings = validateConfig(config)
    // The settings file can change after activation. Apply the worker's
    // scope check here too, before even requesting repository metadata.
    if (!await allowed(settings)) throw new Error("The saved connection is outside this checkout's approved sync scope.")
    const metadata = await transport.repo(settings.repo)
    const branchPolicy = repoLocal.mode === "scoped"
      ? await repoLocalBranchPolicy({ transport, repo: settings.repo, branch: settings.branch, defaultBranch: metadata.defaultBranch })
      : undefined
    return { settings, metadata, branchPolicy }
  }
  const shared = async () => {
    moved.requireOrdinary(await readConfig())
    const { settings, metadata, branchPolicy } = await layoutTarget()
    return {
      settings, metadata,
      library: boardLibrary({ transport, repo: settings.repo, branch: settings.branch, defaultBranch: metadata.defaultBranch,
        legacyPath: settings.path, ...(branchPolicy && { branchPolicy }) }),
    }
  }
  const layoutBoard = async () => {
    const current = await local.inspect()
    return projectBoard(current?.board ?? emptyBoard(), checkout).board
  }
  /**
   * Whether setup may run for this location: an untouched client with a
   * matching paired moved approval. The actions repeat every check under
   * their own lock; this only keeps preview/bind from being blocked by the
   * strict "existing board only" rule before the first Join.
   */
  const freshMoved = async () => {
    if (!moved.approval) return false
    let snapshot
    try { snapshot = await local.inspect() } catch { return false }
    const saved = await readMovedAuthorization(store, projectKey)
    if (!freshJoinClient(snapshot, saved)) return false
    try { moved.authorizeJoin(await readConfig(), saved); return true } catch { return false }
  }
  return {
    ...worker,
    async info() {
      const snapshot = await local.inspect()
      const saved = snapshot?.sync?.config
      const retained = !!snapshot?.error || retainedSync(snapshot?.sync)
      const config = await readConfig()
      return { ...(config && { config: validateConfig(config) }), bound: Boolean(saved && config && targetKey(saved) === targetKey(config)),
        retained,
        ...(!config && !retained && repoLocal.mode === "scoped" && { approvedDataBranch: repoLocal.authority.branch }) }
    },
    async preview(...args: Parameters<typeof actions.preview>) {
      if (!await freshMoved()) moved.requireOrdinary(await readConfig())
      return actions.preview(...args)
    },
    async bind() {
      if (!await freshMoved()) moved.requireOrdinary(await readConfig())
      await actions.bind()
      worker.reload()
      worker.now()
    },
    async disconnect() {
      if (await readConfig()) throw new Error("Remove this connection in local owner settings first.")
      worker.reload()
    },
    /** Register this project in the shared index and write its first board file in one commit. */
    async register(name?: string) {
      const { settings, library } = await shared()
      // The index project ID and the board document's board ID are one value:
      // it is the identity every read and write resolves through.
      return library.create({ project: { id: settings.boardId, name: (name ?? projectKey).trim() || projectKey },
        board: await layoutBoard(), boardId: settings.boardId })
    },
    async rename(name: string) {
      const { settings, library } = await shared()
      return library.rename(settings.boardId, name)
    },
    async archive() {
      const { settings, library } = await shared()
      return library.archive(settings.boardId)
    },
    /** Explicit migration of a legacy one-file-per-branch board; never automatic. */
    async migrateLegacy(input: { branch?: string; path?: string } = {}) {
      const { settings, library } = await shared()
      return library.migrateLegacy({ project: { id: settings.boardId, name: projectKey }, boardId: settings.boardId,
        branch: input.branch ?? settings.branch, ...(input.path && { path: input.path }) })
    },
    /** Read-only verify/status: which projects have files and which are unregistered. */
    async layout() {
      const { settings, metadata, branchPolicy } = await layoutTarget()
      return layoutStatus({ transport, repo: settings.repo, branch: settings.branch, projectId: settings.boardId,
        legacyPath: settings.path, defaultBranch: metadata.defaultBranch, ...(branchPolicy && { branchPolicy }) })
    },
    release() {
      if (!overrides.sleep) unwatchFile(file, onSettingsChanged)
      return worker.release()
    },
  }
}
