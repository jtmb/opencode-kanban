import { encodeBoard, emptyBoard } from "../model"
import { commitId, repoName, syncIdentifier, targetKey, validateConfig, type SyncConfig } from "./config"
import { DEFAULT_REMOTE_PATH, encodeRemote, GitHubError, MAX_REMOTE_BYTES, validateRemote, type GitHubTransport } from "./github"
import { allAccepted } from "./epochs"
import { layoutTransport, type LayoutProjectStatus } from "./layout-remote"
import { cleanValue, equal, projectBoard } from "./projection"
import type { WorkerStore } from "./worker"

/** A brand-new connection being tested. `boardId` picks one of the registered projects to join. */
export type PreviewDraft = { repository: string; branch: string; boardId?: string }
/**
 * Why a fresh connection may not simply Seed: every project already registered in
 * `boards/index.json`, so the caller must choose one (or learn that none is).
 */
export type PreviewSelection = { required: boolean; reason: string; projects: LayoutProjectStatus[] }
type Dependencies = {
  transport: GitHubTransport
  store: Pick<WorkerStore, "inspect" | "setConfig" | "reconcile">
  readConfig: () => Promise<SyncConfig | undefined>
  backup: (doc: string, version: number) => Promise<string>
  changed: (version: number) => void
  makeBoardId: () => string
  projectKey?: string
  /** Display name used when a Seed has to register this project in the shared index. */
  projectName?: string
  checkout?: string
}
const error = (message: string): never => { throw new Error(message) }
type Snapshot = Awaited<ReturnType<Dependencies["store"]["inspect"]>>
const missing = (e: unknown) => e instanceof GitHubError && e.code === "missing"
const connecting = new Set<string | object>()

export function bindingActions(deps: Dependencies) {
  const { transport } = deps
  async function inspect(config: SyncConfig, current: Snapshot, options: { discover?: boolean; catalog?: boolean } = {}) {
    const { repo, branch, path } = config
    const access = await transport.check(repo)
    if (!access.connected || !access.private) throw new GitHubError("private")
    const head = await transport.head(repo, branch)
    if (!head) throw new GitHubError("missing")
    if (!commitId(head)) throw new GitHubError("unsafe")
    // Every board lives on the default branch. The metadata read is the only
    // place that can tell us the default branch is something else.
    const metadata = await transport.repo(repo)
    if (metadata.id !== repo.id) throw new GitHubError("unsafe")
    const layout = layoutTransport({ transport, repo, branch, projectId: config.boardId, legacyPath: path,
      defaultBranch: metadata.defaultBranch })
    const local = current?.board ?? emptyBoard()
    const projection = projectBoard(local, deps.checkout)
    // The project list is read before the document: a corrupt index is never
    // mistaken for an empty repository that would invite a duplicate Seed.
    const catalogue = options.catalog ? await layout.catalog(head) : undefined
    if (catalogue?.state === "unreadable") return { local, projection, access, head, remote: undefined, catalog: catalogue }
    let remote
    let downloaded
    try { downloaded = await layout.read(repo, branch, path, head) } catch (error) {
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
    let config = await deps.readConfig()
    const current = await deps.store.inspect()
    if (current?.error) error("Export and recover the unreadable board before connecting.")
    let selectedId: string | undefined
    if (draft) {
      if (config) error("Disconnect the saved connection before testing another target.")
      const name = draft.repository.trim().replace(/^https:\/\/github\.com\//i, "").replace(/\/$/, "")
      if (name.length > 512 || !repoName.test(name) || draft.branch.length > 512) throw new GitHubError("unsafe")
      try { cleanValue(draft) } catch { throw new GitHubError("unsafe") }
      const found = await transport.locate?.(name)
      if (!found) return error("This server cannot look up a GitHub repository.")
      const saved = current?.sync?.config
      const branch = draft.branch.trim() || found.defaultBranch
      const prior = saved && saved.repo.id === found.repo.id && saved.branch === branch ? saved : undefined
      const selected = draft.boardId?.trim() || undefined
      if (selected !== undefined && !syncIdentifier(selected)) throw new GitHubError("unsafe")
      selectedId = selected
      if (prior && selected && selected !== prior.boardId) {
        error("This machine is already bound to a different project in this repository.")
      }
      const boardId = prior?.boardId ?? selected ?? deps.makeBoardId()
      config = validateConfig({
        ...(prior ? validateConfig(prior) : {
          version: 1, boardId, path: DEFAULT_REMOTE_PATH, intervalMs: 60_000, paused: false, replica: { name: "Desktop" },
        }),
        repo: found.repo, branch,
      })
    }
    if (!config) return error("Select a repository to test.")
    const saved = current?.sync?.config
    if (saved && targetKey(saved) !== targetKey(config)) error("The retained history belongs to a different connection.")
    // No binding and no chosen project: this is the one case that may ask the
    // caller to pick from `boards/index.json` instead of seeding a new board.
    const choosing = Boolean(draft) && !saved
    const info = await inspect(config, current, { discover: choosing, catalog: choosing })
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
        if (!info.remote) {
          selection = {
            required: true,
            reason: `This repository already registers ${projects.length} project${projects.length === 1 ? "" : "s"}: ` +
              `${projects.map((entry) => entry.name).join(", ")}. Choose one to join instead of seeding a duplicate.`,
            projects,
          }
        }
      } else if (state === "empty" || state === "absent") {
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
    setup: Setup, sameSettings: () => Promise<void>) {
    const metadata = await transport.repo(config.repo)
    // A Seed is the one write allowed to register a project: it is the explicit
    // owner action, and it carries the display name the index needs.
    const layout = layoutTransport({ transport, repo: config.repo, branch: config.branch, projectId: config.boardId,
      name: layoutName(), legacyPath: config.path, defaultBranch: metadata.defaultBranch })
    const result = await layout.commit(config.repo, {
      branch: config.branch, path: config.path, expectedHead: head,
      text: encodeRemote(config.boardId, board, {}, []), message: "Seed Kanban board",
    })
    if (!commitId(result.head) || result.head === head) throw new GitHubError("unsafe")
    await sameSettings()
    await deps.store.setConfig(config, { ...setup, seed: { head: result.head, board } })
  }

  async function join(config: SyncConfig, head: string, remote: NonNullable<Awaited<ReturnType<typeof inspect>>["remote"]>,
    setup: Setup) {
    await deps.store.setConfig(config, { ...setup, join: {
      head, board: remote.board, accepted: remote.accepted, conflicts: remote.conflicts,
    } })
  }

  async function bind() {
    const key = deps.projectKey ?? deps
    if (connecting.has(key)) return error("Kanban is already connecting this board.")
    connecting.add(key)
    try {
      const config = await deps.readConfig()
      if (!config) return error("Save owner settings for this project before connecting.")
      if (config.paused) return error("Resume this connection before setting up sync.")
      const current = await deps.store.inspect()
      if (current?.error) return error("Export and recover the unreadable board before connecting.")
      const prior = current?.sync?.config
      if (prior) {
        if (targetKey(prior) !== targetKey(config)) return error("The retained history belongs to a different connection.")
        // Reconnecting a previously seeded or joined board is not another seed.
        const { projection, remote, head } = await inspect(config, current)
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
      const { local, projection, access, head, remote, catalog } = await inspect(config, current, { catalog: guarded })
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
      if ((await deps.store.inspect())?.version !== current?.version) return error("The board changed; preview the connection again.")
      await sameSettings()
      const setup = { checkout: deps.checkout, expectedVersion: version }
      if (remote) await join(config, head, remote, setup)
      else await seed(config, head, projection.board, setup, sameSettings)
      const updated = await deps.store.inspect()
      if (updated && updated.version !== version) deps.changed(updated.version)
    } finally { connecting.delete(key) }
  }

  return { preview, bind }
}
