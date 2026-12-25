import { encodeBoard, emptyBoard } from "../model"
import type { SyncState } from "../server-store"
import { commitId, ownershipKey, repoName, syncIdentifier, targetKey, validateConfig, type SyncConfig } from "./config"
import { DEFAULT_REMOTE_PATH, encodeRemote, GitHubError, MAX_REMOTE_BYTES, validateRemote, type GitHubTransport } from "./github"
import { allAccepted } from "./epochs"
import { layoutTransport, type LayoutProjectStatus } from "./layout-remote"
import { repoLocalBranchPolicy } from "./library"
import { freshJoinClient, MOVED_FRESH_ONLY, nestedLayoutRefusal, requireMovedJoinSettings, type MovedSavedState } from "./moved-join"
import { cleanValue, equal, projectBoard } from "./projection"
import { KANBAN_DATA_BRANCH } from "./repo-local-remote"
import type { RepoLocalRemoteAuthority } from "./repo-local-runtime"
import type { WorkerStore } from "./worker"

/** A brand-new connection being tested. `boardId` picks one of the registered projects to join. */
export type PreviewDraft = { repository: string; branch: string; boardId?: string }
/**
 * Why a fresh connection may not simply Seed: every project already registered in
 * `boards/index.json`, so the caller must choose one (or learn that none is).
 */
export type PreviewSelection = { required: boolean; reason: string; projects: LayoutProjectStatus[] }
/**
 * The explicit repository-local mode of one project.
 *
 * `default` is the long-standing GitHub behaviour. `scoped` means the owner
 * approved one numeric repository identity for this exact checkout, so every
 * remote operation is confined to it on the fixed `kanban/data` branch.
 * `blocked` means owner settings name that branch but no safe authority or
 * binding exists: nothing may touch the network, and any saved legacy settings
 * and receipts are left exactly as they are.
 */
export type RepoLocalSync =
  | { mode: "default" }
  | { mode: "scoped"; authority: RepoLocalRemoteAuthority }
  | { mode: "blocked"; reason: string }

/**
 * The same repository identity. GitHub's numeric repository ID is the stable
 * identity; the name is compared case-insensitively because GitHub names are.
 * The branch is a separate part of the scope and is never implied by this.
 */
export function sameRepo(left: SyncConfig["repo"], right: SyncConfig["repo"]): boolean {
  return left.id === right.id && left.nameWithOwner.toLowerCase() === right.nameWithOwner.toLowerCase()
}

/**
 * Whether a project still holds sync history (a binding, receipts, queued work
 * or an installation identity). Activation and binding share this one
 * predicate so a new setup can never adopt state the other path would keep.
 */
export function retainedSync(sync: SyncState | undefined): boolean {
  if (!sync) return false
  return Boolean(
    sync.config || sync.receipt?.head || sync.receipt?.opIds?.length ||
    Object.keys(sync.accepted ?? {}).length || sync.remote || sync.pending?.length || sync.conflicts?.length ||
    sync.installIdentity || sync.captured || sync.setupBackup ||
    sync.sendThrough !== undefined || sync.undo || sync.pendingAliases,
  )
}
type Dependencies = {
  transport: GitHubTransport
  store: Pick<WorkerStore, "inspect" | "setConfig" | "reconcile">
  readConfig: () => Promise<SyncConfig | undefined>
  /** Every saved owner setting, keyed by project, for the exclusive-target preflight. */
  readProjects: () => Promise<Record<string, SyncConfig>>
  backup: (doc: string, version: number) => Promise<string>
  changed: (version: number) => void
  makeBoardId: () => string
  projectKey: string
  /** Display name used when a Seed has to register this project in the shared index. */
  projectName?: string
  checkout?: string
  /** The explicit repository-local mode; omitted keeps the default GitHub behaviour. */
  repoLocal?: RepoLocalSync
  /**
   * The moved-layout approval, when this project has one. `transport` is the
   * same approved boundary restricted to reads for setup; the worker keeps the
   * writable transport.
   */
  moved?: {
    approval: { repo: SyncConfig["repo"]; branch: "main"; boardId: string; migrationCommit: string }
    read: () => Promise<MovedSavedState>
    authorize: (owner?: SyncConfig, saved?: MovedSavedState) => void
    transport: GitHubTransport
    /** Remove an identity this setup created when the install fails. */
    rollbackIdentity?: () => Promise<void>
  }
}
const error = (message: string): never => { throw new Error(message) }
type Snapshot = Awaited<ReturnType<Dependencies["store"]["inspect"]>>
const missing = (e: unknown) => e instanceof GitHubError && e.code === "missing"
const connecting = new Set<string | object>()

export function bindingActions(deps: Dependencies) {
  const { transport } = deps
  const repoLocal: RepoLocalSync = deps.repoLocal ?? { mode: "default" }
  const scoped = () => repoLocal.mode === "scoped" ? repoLocal : undefined
  const NO_AUTHORITY = "Repository-local sync needs an owner-approved repository identity for this exact checkout. Nothing was changed."
  const OUTSIDE_SCOPE = "This connection is outside the repository-local scope the owner approved. Nothing was changed."
  const FIXED_BRANCH = `Repository-local sync uses the fixed ${KANBAN_DATA_BRANCH} branch. Nothing was changed.`
  const MOVED_OUTSIDE = "This repository is not the one the owner approved for this moved board. Nothing was changed."
  const MOVED_BRANCH = "A moved board stays on its approved ordinary main branch. Nothing was changed."
  const MOVED_SCOPED = "This project has both a moved-layout approval and a repository-local checkout approval. Remove one before connecting; nothing was changed."
  const inScope = (config: SyncConfig, authority: RepoLocalRemoteAuthority) =>
    config.repoLocal === true && sameRepo(config.repo, authority.repo) && config.branch === authority.branch

  async function inspect(config: SyncConfig, current: Snapshot,
    options: { discover?: boolean; suggestOnlyBoard?: boolean; catalog?: boolean; repoLocal?: boolean } = {},
    use: GitHubTransport = transport) {
    const { repo, branch, path } = config
    const access = await use.check(repo)
    if (!access.connected || !access.private) throw new GitHubError("private")
    const head = await use.head(repo, branch)
    if (!head) throw new GitHubError("missing")
    if (!commitId(head)) throw new GitHubError("unsafe")
    // Every board lives on the default branch. The metadata read is the only
    // place that can tell us the default branch is something else.
    const metadata = await use.repo(repo)
    if (metadata.id !== repo.id) throw new GitHubError("unsafe")
    // The one explicit exception is a repository-local scope: its exact
    // transport and branch were verified, and the real metadata supplies the
    // code default branch the policy pins.
    const branchPolicy = options.repoLocal
      ? await repoLocalBranchPolicy({ transport: use, repo, branch, defaultBranch: metadata.defaultBranch })
      : undefined
    const forBoard = (projectId: string) => layoutTransport({ transport: use, repo, branch, projectId, legacyPath: path,
      defaultBranch: metadata.defaultBranch, ...(branchPolicy && { branchPolicy }) })
    let layout = forBoard(config.boardId)
    const local = current?.board ?? emptyBoard()
    const projection = projectBoard(local, deps.checkout)
    // The project list is read before the document: a corrupt index is never
    // mistaken for an empty repository that would invite a duplicate Seed.
    // A nested storage layout is refused with its own message. It is never
    // evidence of moved Join authority and never invites a Seed.
    let catalogue
    try { catalogue = options.catalog ? await layout.catalog(head) : undefined }
    catch (error) { throw nestedLayoutRefusal(error) ?? error }
    if (catalogue?.state === "unreadable") return { local, projection, access, head, remote: undefined, catalog: catalogue }
    // Suggest a Join, never bind or publish. Resolve the document at the
    // very same commit; never guess among multiple or broken registrations.
    if (options.suggestOnlyBoard && catalogue?.state === "listed" && catalogue.projects.length === 1) {
      const only = catalogue.projects[0]!
      if (!only.present) return error("The registered board is missing or inconsistent. Restore it before connecting.")
      layout = forBoard(only.id)
    }
    let remote
    let downloaded
    try { downloaded = await layout.read(repo, branch, path, head) } catch (error) {
      const nested = nestedLayoutRefusal(error)
      if (nested) throw nested
      if (!missing(error) || !layout.proveAbsent) throw error
      await layout.proveAbsent(repo, path, head)
    }
    if (downloaded) {
      if (downloaded.commit !== head || Buffer.byteLength(downloaded.text) > MAX_REMOTE_BYTES) throw new GitHubError("unsafe")
      let boardId = config.boardId
      if (options.discover) {
        try { boardId = JSON.parse(downloaded.text)?.boardId } catch { throw new GitHubError("unsafe") }
      }
      const decoded = validateRemote(downloaded.text, { boardId })
      if ("error" in decoded) throw new GitHubError(decoded.error === "schema" ? "schema" : "unsafe")
      remote = { ...decoded.value, accepted: allAccepted(decoded.value.accepted, downloaded.sealed) }
    }
    return { local, projection, access, head, remote, catalog: catalogue }
  }

  async function preview(draft?: PreviewDraft) {
    if (repoLocal.mode === "blocked") error(repoLocal.reason)
    let config = await deps.readConfig()
    const current = await deps.store.inspect()
    if (current?.error) error("Export and recover the unreadable board before connecting.")
    const savedConfig = current?.sync?.config
    const movedSaved = deps.moved ? await deps.moved.read() : undefined
    // A moved approval only ever bootstraps an untouched client; a saved
    // connection or any retained history keeps the strict existing rules.
    const movedFresh = !!deps.moved?.approval && freshJoinClient(current, movedSaved)
    if (deps.moved?.approval && !movedFresh) error(MOVED_FRESH_ONLY)
    // A moved Join and a repository-local checkout are different authorities.
    // Never let one preview advertise the other's Seed.
    if (movedFresh && scoped()) error(MOVED_SCOPED)
    // The data branch is never reached without an exact owner approval. This is
    // decided from local settings only, before any GitHub request.
    const wantsData = draft?.branch?.trim() === KANBAN_DATA_BRANCH || config?.branch === KANBAN_DATA_BRANCH ||
      savedConfig?.branch === KANBAN_DATA_BRANCH
    const legacy = savedConfig?.branch === KANBAN_DATA_BRANCH && !savedConfig.repoLocal
    if (wantsData && !legacy && repoLocal.mode !== "scoped") {
      error(repoLocal.mode === "blocked" ? repoLocal.reason : NO_AUTHORITY)
    }
    let selectedId: string | undefined
    if (draft) {
      if (config) error("Disconnect the saved connection before testing another target.")
      const approved = scoped()
      const movedApproval = movedFresh ? deps.moved!.approval : undefined
      // A blank repository on an approved target requests that approval,
      // never a lookup or a fallback to another repository.
      const name = movedApproval && draft.repository === ""
        ? movedApproval.repo.nameWithOwner
        : approved && !savedConfig && draft.repository === "" && draft.branch === KANBAN_DATA_BRANCH
          ? approved.authority.repo.nameWithOwner
          : draft.repository.trim().replace(/^https:\/\/github\.com\//i, "").replace(/\/$/, "")
      if (name.length > 512 || !repoName.test(name) || draft.branch.length > 512) throw new GitHubError("unsafe")
      try { cleanValue(draft) } catch { throw new GitHubError("unsafe") }
      let found: { repo: SyncConfig["repo"]; defaultBranch: string }
      if (movedApproval) {
        // The paired moved approval pins the repository, branch and board.
        if (name.toLowerCase() !== movedApproval.repo.nameWithOwner.toLowerCase()) error(MOVED_OUTSIDE)
        const branch = draft.branch.trim()
        if (branch && branch !== movedApproval.branch) error(MOVED_BRANCH)
        found = { repo: movedApproval.repo, defaultBranch: movedApproval.branch }
      } else if (approved) {
        // The approved numeric identity is the target. Never locate, and never
        // accept another repository or branch into this scope.
        if (name.toLowerCase() !== approved.authority.repo.nameWithOwner.toLowerCase()) error(OUTSIDE_SCOPE)
        const branch = draft.branch.trim()
        if (branch && branch !== KANBAN_DATA_BRANCH) error(FIXED_BRANCH)
        found = { repo: approved.authority.repo, defaultBranch: KANBAN_DATA_BRANCH }
      } else {
        const located = await transport.locate?.(name)
        if (!located) return error("This server cannot look up a GitHub repository.")
        found = located
      }
      const saved = current?.sync?.config
      const branch = movedApproval ? movedApproval.branch : approved ? KANBAN_DATA_BRANCH : draft.branch.trim() || found.defaultBranch
      // A blank branch adopts the discovered default. It must not implicitly
      // select the reserved data branch through an ordinary connection.
      if (!movedApproval && !approved && !legacy && branch === KANBAN_DATA_BRANCH) error(NO_AUTHORITY)
      const prior = saved && saved.repo.id === found.repo.id && saved.branch === branch ? saved : undefined
      const selected = draft.boardId?.trim() || undefined
      if (selected !== undefined && !syncIdentifier(selected)) throw new GitHubError("unsafe")
      selectedId = selected
      if (movedApproval && selected && selected !== movedApproval.boardId) {
        error("That project is not the board the owner approved for this moved connection.")
      }
      if (prior && selected && selected !== prior.boardId) {
        error("This machine is already bound to a different project in this repository.")
      }
      const boardId = prior?.boardId ?? selected ?? (movedApproval ? movedApproval.boardId : deps.makeBoardId())
      config = validateConfig({
        ...(prior ? validateConfig(prior) : {
          version: 1, boardId, path: DEFAULT_REMOTE_PATH, intervalMs: 60_000, paused: false, replica: { name: "Desktop" },
        }),
        repo: found.repo, branch,
        ...(approved && { repoLocal: true }),
      })
    }
    if (movedFresh) {
      // Refuse a pending setup approval at preview time, with the same rule
      // the final bind applies, before any transport call.
      if (config) requireMovedJoinSettings(config)
      deps.moved!.authorize(config, movedSaved)
    }
    if (!config) return error("Select a repository to test.")
    const saved = current?.sync?.config
    if (saved && targetKey(saved) !== targetKey(config)) error("The retained history belongs to a different connection.")
    const approved = scoped()
    if (approved && !inScope(config, approved.authority)) error(OUTSIDE_SCOPE)
    // No binding and no chosen project: this is the one case that may ask the
    // caller to pick from `boards/index.json` instead of seeding a new board.
    const choosing = Boolean(draft) && !saved
    const suggestOnlyBoard = choosing && !movedFresh && !selectedId && !retainedSync(current?.sync)
    const info = await inspect(config, current,
      { discover: choosing && !movedFresh, suggestOnlyBoard, catalog: choosing && !movedFresh, repoLocal: Boolean(approved) },
      movedFresh ? deps.moved!.transport : transport)
    config = { ...config, boardId: info.remote?.boardId ?? config.boardId }
    let selection: PreviewSelection | undefined
    if (choosing && info.catalog) {
      const { state, projects } = info.catalog
      if (state === "unreadable") {
        error("The shared board index is unreadable or inconsistent. Nothing was changed; fix or restore it before connecting.")
      }
      if (state === "listed") {
        if (selectedId && !projects.some((entry) => entry.id === config.boardId)) {
          // A chosen ID that is not in the index would create a duplicate entry.
          const names = projects.map((entry) => entry.name).join(", ")
          error(`That project is not registered in this repository's board index. Choose one of: ${names}.`)
        }
        // Settings needs the registered name and file for an explicit Join
        // in either storage mode. The config path is only a legacy fallback.
        const destination = (suggestOnlyBoard && projects.length === 1) || selectedId
          ? projects.find(entry => entry.id === config.boardId) : undefined
        if (destination && info.remote) {
          selection = { required: false, reason: `Join ${destination.name} — ${destination.file}`, projects }
        } else if (!info.remote) {
          selection = {
            required: true,
            reason: `This repository already registers ${projects.length} project${projects.length === 1 ? "" : "s"}: ` +
              `${projects.map((entry) => entry.name).join(", ")}. Choose one to join instead of seeding a duplicate.`,
            projects,
          }
        }
      } else if (state === "empty" || state === "absent") {
        // A picker choice is only ever an instruction to Join. If the last
        // registration disappeared, never reuse its ID for a new Seed.
        if (selectedId) error("The selected board is no longer registered. Test the repository again without a selection.")
        selection = {
          required: false,
          reason: state === "absent"
            ? "This repository has no Kanban board index yet, so a Seed will create it and register this project."
            : "The board index registers no projects, so a Seed will register this project.",
          projects: [],
        }
      }
    }
    const ordered = (board: typeof info.projection.board) => ({
      cards: board.cards.length, comments: board.comments.length,
      columns: board.columns.map(({ id }) => {
        const ids = new Set(board.cards.filter((card) => card.columnId === id).map((card) => card.id))
        return { cards: ids.size, comments: board.comments.filter((c) => ids.has(c.cardId)).length }
      }),
    })
    return {
      config, ...info.access, head: info.head, remotePresent: !!info.remote,
      local: ordered(info.projection.board), ...(info.remote && { remote: ordered(info.remote.board) }),
      version: current?.version ?? 0, localEmpty: equal(info.local, emptyBoard()),
      quarantine: info.projection.quarantined.length, reconnect: !!saved,
      excluded: {
        sessionLinks: info.local.cards.reduce((n, card) => n + card.sessions.length, 0),
        commentSessions: info.local.comments.filter((c) => !!c.sessionID).length,
        notifications: info.local.notifications.length,
        rewrittenTexts: info.projection.rewrittenTexts,
      },
      ...(selection && { selection }),
    }
  }

  type Setup = { checkout?: string; expectedVersion: number }
  const layoutName = () => deps.projectName ?? deps.projectKey ?? "Project"
  async function seed(config: SyncConfig, head: string, board: ReturnType<typeof projectBoard>["board"],
    setup: Setup, sameSettings: () => Promise<void>, repoLocalMode: boolean, use: GitHubTransport = transport) {
    const metadata = await use.repo(config.repo)
    // A Seed is the one write allowed to register a project: it is the explicit
    // owner action, and it carries the display name the index needs.
    const branchPolicy = repoLocalMode
      ? await repoLocalBranchPolicy({ transport: use, repo: config.repo, branch: config.branch, defaultBranch: metadata.defaultBranch })
      : undefined
    const layout = layoutTransport({ transport: use, repo: config.repo, branch: config.branch, projectId: config.boardId,
      name: layoutName(), legacyPath: config.path, defaultBranch: metadata.defaultBranch,
      ...(branchPolicy && { branchPolicy }) })
    const result = await layout.commit(config.repo, {
      branch: config.branch, path: config.path, expectedHead: head,
      text: encodeRemote(config.boardId, board, {}, []), message: "Seed Kanban board",
    }).catch((error: unknown) => { throw nestedLayoutRefusal(error) ?? error })
    if (!commitId(result.head) || result.head === head) throw new GitHubError("unsafe")
    await sameSettings()
    await deps.store.setConfig(config, { ...setup, seed: { head: result.head, board } })
  }

  async function join(config: SyncConfig, head: string, remote: NonNullable<Awaited<ReturnType<typeof inspect>>["remote"]>,
    setup: Setup) {
    try {
      await deps.store.setConfig(config, { ...setup, join: {
        head, board: remote.board, accepted: remote.accepted, conflicts: remote.conflicts,
      } })
    } catch (error) {
      // A failed install must not leave a brand-new identity behind. If the
      // store cannot even be read, keep it: it may belong to a write that
      // actually landed, and a pre-existing identity is never removed.
      let installed = true
      try { installed = !!(await deps.store.inspect())?.sync?.config } catch { installed = true }
      if (!installed) {
        try { await deps.moved?.rollbackIdentity?.() } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], "The Join failed and its new identity could not be rolled back.")
        }
      }
      throw error
    }
  }

  async function bind() {
    const key = deps.projectKey
    if (connecting.has(key)) return error("Kanban is already connecting this board.")
    connecting.add(key)
    try {
      if (repoLocal.mode === "blocked") return error(repoLocal.reason)
      const config = await deps.readConfig()
      if (!config) return error("Save owner settings for this project before connecting.")
      const approved = scoped()
      if (config.repoLocal && !approved) return error(NO_AUTHORITY)
      if (approved && !inScope(config, approved.authority)) return error(OUTSIDE_SCOPE)
      if (config.paused) return error("Resume this connection before setting up sync.")
      const current = await deps.store.inspect()
      if (current?.error) return error("Export and recover the unreadable board before connecting.")
      const prior = current?.sync?.config
      const movedSaved = deps.moved ? await deps.moved.read() : undefined
      const movedFresh = !!deps.moved?.approval && !prior && freshJoinClient(current, movedSaved)
      if (deps.moved?.approval) {
        // A moved approval never re-runs setup on an existing or retained
        // client; the only accepted shape is an untouched fresh Join.
        if (!movedFresh) return error(MOVED_FRESH_ONLY)
        if (scoped()) return error(MOVED_SCOPED)
        // Join only, with no pending setup approval: the separate bind action
        // is the confirmation and the strict moved worker rules stay intact.
        requireMovedJoinSettings(config)
        deps.moved.authorize(config, movedSaved)
      }
      if (config.branch === KANBAN_DATA_BRANCH && !approved && !prior) return error(NO_AUTHORITY)
      // A repository-local first registration never adopts another connection's
      // retained history: those settings and receipts are left untouched.
      if (approved && !prior && retainedSync(current?.sync)) {
        return error("This project has retained sync history from another connection. It is left untouched.")
      }
      if (!prior) {
        // A Seed or Join is a new binding. Refuse it while another project's
        // owner settings already save this exact target: two boards on one
        // target converge. This reads owner settings only; it never rewrites,
        // pauses or removes an entry and never touches an attached connection.
        const projects = await deps.readProjects()
        // Effective ownership, not the configured path: a registered board is
        // resolved by repository ID, branch and board ID through the index.
        const target = ownershipKey(config)
        if (Object.entries(projects).some(([key, saved]) => key !== deps.projectKey && ownershipKey(saved) === target)) {
          return error("This target is already saved for another project. Remove that project's connection before seeding or joining.")
        }
      }
      if (prior) {
        if (targetKey(prior) !== targetKey(config)) return error("The retained history belongs to a different connection.")
        // Reconnecting a previously seeded or joined board is not another seed.
        const { projection, remote, head } = await inspect(config, current, { repoLocal: Boolean(approved) })
        if (!remote || projection.quarantined.length) return error("The saved connection has no shared document or contains quarantined data.")
        const previous = current?.sync?.receipt.head
        if (previous && previous !== head) await transport.assertDescendant(config.repo, previous, head)
        if (!equal(config, await deps.readConfig())) return error("Owner settings changed; preview the connection again.")
        const result = await deps.store.reconcile(config, { ...remote, expectedHead: previous ?? null, head }, deps.checkout)
        if (result.changedVersion !== undefined) deps.changed(result.changedVersion)
        return
      }
      const version = current?.version ?? 0
      const sameSettings = async () => {
        if (!equal(config, await deps.readConfig())) error("Owner settings changed; preview the connection again.")
      }
      // A Seed with no local binding is the only path that may create a project
      // in `boards/index.json`, so it reads the index first: a repo that already
      // registers projects must be joined, not seeded into a near-duplicate.
      const guarded = !prior && config.mode === "seed"
      // A fresh moved setup never touches the writable transport: the
      // read-only moved view covers inspection, and Seed is refused before it.
      const active = movedFresh ? deps.moved!.transport : transport
      const { local, projection, access, head, remote, catalog } = await inspect(config, current,
        { catalog: guarded, repoLocal: Boolean(approved) }, active)
      if (projection.quarantined.length) return error("The board has quarantined data. Review it before connecting.")
      if (config.mode === "seed" ? !!remote : !remote) return error(config.mode === "seed"
        ? "The shared document already exists. Seed would overwrite it." : "There is no shared document to join.")
      if (catalog) {
        if (catalog.state === "unreadable") {
          return error("The shared board index is unreadable or inconsistent. Nothing was changed; fix or restore it before connecting.")
        }
        if (catalog.state === "listed") {
          const names = catalog.projects.map((entry) => entry.name).join(", ")
          return error(`This repository already registers ${catalog.projects.length} project` +
            `${catalog.projects.length === 1 ? "" : "s"} (${names}). Choose one to join instead of seeding a duplicate.`)
        }
      }
      if (config.approval && (config.approval.head !== head || config.approval.version !== version)) {
        return error("The local board or remote head changed. Disconnect the setup entry and preview again.")
      }
      if (config.mode !== "seed" && !equal(local, emptyBoard()) && !config.approval) {
        return error("Confirm replacement of this local board in owner settings before joining.")
      }
      if (config.mode === "seed" && access.writeAccess !== "verified") return error("GitHub write permission was not verified.")
      await sameSettings()
      await deps.backup(current?.doc ?? encodeBoard(local), version)
      const latest = await deps.store.inspect()
      if (latest?.version !== current?.version) return error("The board changed; preview the connection again.")
      await sameSettings()
      if (movedFresh) {
        // Recheck the paired approvals, the paused state and the untouched
        // client immediately before installing the verified receipt snapshot.
        const rechecked = await deps.readConfig()
        deps.moved!.authorize(rechecked, await deps.moved!.read())
        if (!rechecked || !equal(config, rechecked)) return error("Owner settings changed; preview the connection again.")
        if (!freshJoinClient(latest, await deps.moved!.read())) return error(MOVED_FRESH_ONLY)
        if (await deps.moved!.transport.head(config.repo, config.branch) !== head) {
          return error("The shared board changed. Preview the connection again.")
        }
      }
      const setup = { checkout: deps.checkout, expectedVersion: version }
      if (remote) await join(config, head, remote, setup)
      else await seed(config, head, projection.board, setup, sameSettings, Boolean(approved), active)
      const updated = await deps.store.inspect()
      if (updated && updated.version !== version) deps.changed(updated.version)
    } finally { connecting.delete(key) }
  }

  return { preview, bind }
}
