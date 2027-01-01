import { Plugin } from "@opencode/plugin/effect"
import { SessionMessage } from "@opencode/client/effect"
import { Effect } from "effect"
import { homedir } from "node:os"
import { basename, join } from "node:path"
import { lstat } from "node:fs/promises"
import { expandPath } from "./paths"
import { configFile } from "./sync/paths"
import { KanbanRpc } from "./rpc"
import { BUILD_ID } from "./build-id"
import { BoardError } from "./board"
import { readBoardFileAt } from "./board-file"
import { sessionChoices } from "./session-start"
import { boardIdentity, boardProjectKey, serverBoard, type BoardChanged } from "./server-board"
import { read as readSavedBoard } from "./server-store"
import { bringBoard } from "./board-carry"
import { runGit, type GitRunner } from "./sync/repo-local"
import { boardTools, message, promise, type SessionID } from "./tools"
import { registerGoalCommand } from "./goal-command"
import { registerAgents } from "./agents"
import { deliveryGate, planningEnabled, registerPlanning } from "./planning/register"
import { setupProjectSync, resolveRepoLocalActivation } from "./sync/server"
import { readConfigFile } from "./sync/settings-store"
import { OFF_STATUS } from "./sync/status"
import { wakeProjectWorker } from "./sync/registry"
import { serverHooks } from "./hooks-server"
import { launchDecision } from "./launch-policy"
import { hookTools, panelHooks } from "./hooks-tools"
import { discoverHooks } from "./hook-discovery"
import { resolveRepoLocalRemote, startRepoLocalRuntime } from "./sync/repo-local-runtime"
import { settingsHandlers, SettingsRefusal, type Approve, type SettingsPaths } from "./settings/handlers"
import { serverAccess } from "./settings/server-access"
import {
  diagnostic, diagnosticOutput, packageRoot, refusalText, registrationEntries, registrationStatus, sameDirectory,
  type PluginEntry, type PluginInfo,
} from "./registration"

export const VERSION = "0.1.0"

/** Agent names from `agent.list()` (a list, or `{ data: list }`): name, else id; unique and sorted. */
export function agentNames(listing: unknown): string[] {
  const list: unknown[] = Array.isArray(listing) ? listing : Array.isArray((listing as { data?: unknown })?.data) ? (listing as { data: unknown[] }).data : []
  const names = list.map((agent) => {
    const row = agent as { name?: unknown; id?: unknown } | null
    return String(row?.name ?? row?.id ?? "").trim()
  }).filter(Boolean)
  return [...new Set(names)].sort()
}

/**
 * The default location is the one the server keeps for the process lifetime.
 * A board tab's location can unload when the tab closes, which stops its sync
 * worker; keeping one persistent owner here keeps every saved project syncing
 * without a tab, a reload or a manual Sync now.
 */
async function startPersistent(
  activate: typeof setupProjectSync,
  store: Parameters<typeof serverHooks>[0],
  ownKey: string,
) {
  try {
    const projects = await readConfigFile(configFile())
    for (const key of Object.keys(projects)) {
      if (key === ownKey) continue
      // A repository-local project can only run through its own checkout's
      // scoped transport. Claiming it here with an unscoped one would win the
      // registry race before that checkout loads, so it is left to its location.
      if (projects[key]?.repoLocal) continue
      // Re-add on every default-location setup: a reload creates a fresh store,
      // and the newest persistent owner is the one the worker reads through.
      // The default location has no authority to dispatch another project's agents.
      const { enqueue } = serverHooks(store, key, async () => {})
      const worker = activate(key, store, { emit: () => {}, changed: () => {} }, undefined, { persistent: true, hooks: { enqueue } })
      worker.now()
    }
  } catch (error) {
    console.warn("[kanban] persistent sync unavailable", error)
  }
}

/** Test seams only: where the GitHub Sync settings live, how a checkout approval runs, how long to wait for a sibling plugin, Git. */
export type ServerOptions = { settings?: { paths?: SettingsPaths; approve?: Approve }; siblingWait?: number; git?: GitRunner }

export const defineServerPlugin = (activate = setupProjectSync, options: ServerOptions = {}) => Plugin.define({
  id: "opencode-kanban",
  effect: (ctx) => Effect.gen(function* () {
    if (planningEnabled(ctx.options)) yield* registerPlanning(ctx, async (sessionID) => {
      // Runs on a tool call, long after the board below exists.
      const { projectID } = await Effect.runPromise(resolve(sessionID as SessionID))
      const now = await board.get(projectID)
      const finished = new Set(now.columns.filter((column) => column.done).map((column) => column.id))
      return now.cards.filter((card) => finished.has(card.columnId)).map((card) => card.id)
    })
    const projectKey = boardProjectKey(ctx.location.project.id, ctx.location.directory)
    // The package directory this server module runs from. It is the config entry a project needs; the host's own
    // listing is preferred when it reports one, and a sibling directory is only a fallback, never a requirement.
    const root = packageRoot(import.meta.url)
    const listPlugins = (directory: string): Promise<PluginInfo[] | undefined> => {
      const list = (ctx as unknown as {
        plugin?: { list?: (input: { location: { directory: string } }) => Effect.Effect<{ data?: unknown }, unknown> }
      }).plugin?.list
      if (typeof list !== "function") return Promise.resolve(undefined)
      return Effect.runPromise(list({ location: { directory } }).pipe(
        Effect.map((value) => (Array.isArray(value?.data) ? value.data as PluginInfo[] : [])),
        Effect.catch(() => Effect.succeed(undefined as PluginInfo[] | undefined)),
      ))
    }
    let entries: Promise<[PluginEntry, PluginEntry]> | undefined
    const pluginEntries = () => entries ??= listPlugins(ctx.location.directory)
      .then((listed) => registrationEntries(listed ?? [], root))
    const store: Parameters<typeof serverHooks>[0] = {
      get: (key) => Effect.runPromise(ctx.storage.get(key)),
      // The board record is JSON data; omit absent optional operation values
      // (undefined represents an absent field, including after a reopen).
      set: (key, value) => Effect.runPromise(ctx.storage.set(key, JSON.parse(JSON.stringify(value)))),
    }
    // Before anything reads the board: OpenCode may have given this folder a new project id.
    const earlier = yield* Effect.promise(() => bringBoard(store, projectKey, ctx.location.directory, options.git ?? runGit))
    /** A chat of this folder that still carries the project's earlier id belongs to this board. */
    const currentKey = (key: string, directory: string) =>
      earlier.includes(key) && sameDirectory(directory, ctx.location.directory) ? projectKey : key
    const resolve = (sessionID: SessionID) => ctx.session.get({ sessionID }).pipe(
      Effect.flatMap((session) => promise(async () => {
        const found = boardIdentity(session, sessionID)
        const identity = { ...found, projectID: currentKey(found.projectID, session.location.directory) }
        // The host can hold two project rows for one directory (it has no unique worktree key), so the chat and the
        // instance may report different ids for the same canonical directory. A directory match is the same project;
        // a different directory is only allowed through the existing project-id rule (worktrees of one project).
        if (identity.projectID !== projectKey && !sameDirectory(session.location.directory, ctx.location.directory)) {
          const configured = await pluginEntries()
          throw new BoardError(refusalText({
            chat: { projectID: session.projectID, directory: session.location.directory },
            bound: { projectID: ctx.location.project.id, directory: ctx.location.directory },
            entries: configured,
          }))
        }
        return identity
      })),
    )
    let emit: (event: BoardChanged) => Promise<void> = async () => {}
    let sync: ReturnType<typeof setupProjectSync> | undefined
    async function reviewContext(id: string) {
      const sessionID = id as SessionID
      const session = await Effect.runPromise(ctx.session.get({ sessionID }))
      if (session.id !== sessionID || session.agent !== "Reviewer" ||
        !sameDirectory(session.location.directory, ctx.location.directory) ||
        currentKey(boardProjectKey(session.projectID, session.location.directory), session.location.directory) !== projectKey) throw new BoardError("Reviewer session mismatch.")
      return Effect.runPromise(ctx.session.context({ sessionID }))
    }
    /** The main chat that owns a delivery, when a subagent can be placed under it: same project folder, still there. */
    async function owningChat(source: string | undefined) {
      try {
        let id = source as SessionID | undefined
        for (let depth = 0; id && depth < 8; depth++) {
          const session = await Effect.runPromise(ctx.session.get({ sessionID: id }))
          if (!session || !sameDirectory(session.location.directory, ctx.location.directory)) return
          if (!session.parentID) return session.id
          id = session.parentID
        }
      } catch { /* the chat is gone */ }
    }
    // Long enough for a sibling plugin to finish loading; after that an absent one is simply not installed.
    const siblingsReadyBy = Date.now() + (options.siblingWait ?? 10_000)
    const hooks = serverHooks({
      get: store.get,
      set: (key, value) => Effect.runPromise(ctx.storage.set(key, JSON.parse(JSON.stringify(value)))),
    }, projectKey, async version => {
      wakeProjectWorker(projectKey)
      await emit({ projectID: projectKey, version })
    }, {
      hourlyLimit: 12,
      async indexBytes() {
        const index = await lstat(join(ctx.location.directory, "MEMORY.md")).catch(() => undefined)
        return index?.isFile() ? index.size : 0
      },
      async allowed(agent, source, linked) {
        if (!source) return false
        try {
          const sessionID = source as SessionID
          const identity = await Effect.runPromise(resolve(sessionID))
          if (identity.projectID !== projectKey) return false
          const listing = await Effect.runPromise(ctx.agent.list({ location: { directory: ctx.location.directory } }))
          if (!agentNames(listing).includes(agent)) return false
          await Effect.runPromise(ctx.permission.assert({
            sessionID, action: "kanban.run-agent", resources: [`project:${projectKey}`, `agent:${agent}`, ...(linked ? [`session:${linked}`] : [])],
          }))
          return true
        } catch { return false }
      },
      async sendMain(sources, text, description, beforeSend) {
        const sessionID = await owningChat(sources.at(-1))
        if (!sessionID) return undefined
        try {
          for (const source of new Set([...sources, sessionID])) {
            if ((await Effect.runPromise(resolve(source as SessionID))).projectID !== projectKey) return undefined
            await Effect.runPromise(ctx.permission.assert({ sessionID: source as SessionID,
              action: "kanban.run-agent", resources: [`project:${projectKey}`, `session:${sessionID}`] }))
          }
        } catch { return undefined }
        await beforeSend()
        // A notice, not the owner's words: it says where it came from.
        await Effect.runPromise(ctx.session.synthetic({ sessionID, text, description }))
        return sessionID
      },
      reviewContext,
      async resumeReview(session, message, text) {
        const sessionID = session as SessionID
        const id = message as ReturnType<typeof SessionMessage.ID.create>
        if ((await reviewContext(session)).length) throw new BoardError("Reviewer chat is no longer empty.")
        const receipt = await Effect.runPromise(ctx.session.prompt({ sessionID, id, text }))
        if (receipt.sessionID !== sessionID || receipt.id !== id) throw new BoardError("Reviewer prompt ID mismatch.")
      },
      decide: async (agent, source) =>
        launchDecision(ctx.location.directory, agent, await owningChat(source), siblingsReadyBy),
      async send(agent, text, linked, beforePrompt, source, model, title) {
        const parentID = linked ? undefined : await owningChat(source)
        const created = linked ? await Effect.runPromise(ctx.session.get({ sessionID: linked as SessionID }))
          : await Effect.runPromise(ctx.session.create({
          title: title?.trim() || `Kanban | ${agent}`, location: { directory: ctx.location.directory }, ...(parentID && { parentID }),
          agent, ...(model && { model }),
        } as Parameters<typeof ctx.session.create>[0]))
        if ((linked && created.id !== linked) || created.agent !== agent ||
          currentKey(boardProjectKey(created.projectID, created.location.directory), created.location.directory) !== projectKey ||
          !sameDirectory(created.location.directory, ctx.location.directory)) {
          throw new BoardError("The hook session did not match the requested agent and project.")
        }
        const id = beforePrompt && SessionMessage.ID.create()
        if (beforePrompt && id) await beforePrompt({ sessionID: created.id, messageID: id })
        const receipt = await Effect.runPromise(ctx.session.prompt({ sessionID: created.id, text, ...(id && { id }) }))
        if (id && receipt.id !== id) throw new BoardError("Reviewer prompt ID mismatch.")
        if (receipt.sessionID !== created.id || !receipt.id) throw new BoardError("Missing hook prompt receipt.")
        return { sessionID: created.id, messageID: receipt.id }
      },
    })
    const board = serverBoard(store, (event) => emit(event), wakeProjectWorker, hooks)
    const stopDue = startDueScanner(hooks.tick)
    yield* Effect.addFinalizer(() => Effect.promise(stopDue))
    if (ctx.session.hook) yield* ctx.session.hook("experimental.idle", ({ sessionID, background }) => {
      if (background.length) return Effect.void
      return Effect.promise(() => hooks.reviewerIdle(sessionID, () => reviewContext(sessionID))
        .catch(() => { console.warn("[kanban] Reviewer verdict collection failed") }))
    })
    // The checkout this instance serves. The owner approval must name this exact
    // real directory; it is also the checkout the sync binding records.
    const checkout = ctx.location.project.id === "global" ? ctx.location.directory : ctx.location.project.directory
    // The exact approved remote authority is resolved before any sync worker
    // exists. Both steps are local reads: no GitHub request, branch, binding or
    // seed. Without an approval the existing GitHub path is unchanged.
    const repoLocalAuthority = yield* Effect.promise(() => resolveRepoLocalRemote({ project: projectKey, checkout }))
    const repoLocalActivation = yield* Effect.promise(() => resolveRepoLocalActivation({ projectKey, store, authority: repoLocalAuthority }))
    // Opt-in per project: without an owner entry this stays inert and opens no repository.
    let repoLocal = yield* Effect.promise(() => startRepoLocalRuntime({
      project: projectKey, store, checkout,
    }))
    yield* Effect.addFinalizer(() => Effect.promise(() => repoLocal.release()))
    let closing = false
    let scopedActive = repoLocalActivation.mode === "scoped"
    let pendingRevision = 0
    let refresh = Promise.resolve()
    // Board documents are keyed by the resolved chat. The sync worker is
    // instead owned by this instance's key, never by a same-directory alias.
    const resolveWorker = (sessionID: SessionID) => resolve(sessionID).pipe(
      Effect.flatMap(identity => promise(async () => {
        if (identity.projectID !== projectKey) throw new BoardError("Open GitHub Sync from the exact project that owns this board.")
        return identity
      })),
    )
    const syncInfo = async () => {
      if (repoLocalAuthority || repoLocalActivation.mode !== "default" || scopedActive) {
        return sync!.info()
      }
      // Queue rather than share a read: an approval may land while an earlier
      // request is still reading the old owner file.
      const result = refresh.then(async () => {
        const current = sync!
        const info = await current.info()
        if (closing || scopedActive || info.config || info.retained) return info
        const authority = await resolveRepoLocalRemote({ project: projectKey, checkout })
        if (!authority || closing) return info
        const scope = await resolveRepoLocalActivation({ projectKey, store, authority })
        if (scope.mode !== "scoped" || closing) return info
        const checkpoint = await startRepoLocalRuntime({ project: projectKey, store, checkout })
        try {
          // Startup also accepts existing matching bindings. A hot switch is
          // narrower: even matching settings or history rule it out.
          const saved = await readSavedBoard(store, projectKey)
          const latest = await current.info()
          if (closing || !checkpoint.approved || saved?.error || saved?.sync || latest.config || latest.retained) return latest
          // Register first: the registry drains the default worker before the
          // scoped one runs. Publish both handles without an intervening await.
          const next = startSync(scope)
          const previous = repoLocal
          repoLocal = checkpoint
          sync = next
          scopedActive = true
          if (pendingRevision) checkpoint.notifyCommitted(pendingRevision, "local")
          // The registry serializes network drain; neither the window nor
          // its finalizer may wait for an outstanding GitHub reply.
          void current.release()
          await previous.release()
          return next.info()
        } finally {
          if (repoLocal !== checkpoint) await checkpoint.release()
        }
      })
      refresh = result.then(() => {}, () => {})
      return result
    }
    const status = (projectID: string) => ({ projectID, status: sync?.status() ?? OFF_STATUS })
    // GitHub Sync settings on the server (OpenCode 2.6 has no Electron main process). Ownership is the chat's own
    // record in this server's session store; the checkout directory comes only from that record.
    const settings = settingsHandlers(
      (scope, signal, onDirectory) => serverAccess(scope, signal,
        (sessionID) => Effect.runPromise(ctx.session.get({ sessionID: sessionID as SessionID })), onDirectory),
      options.settings?.paths, options.settings?.approve)
    const settingsCall = <A>(run: (caller: { signal: AbortSignal }) => Promise<A>) =>
      Effect.tryPromise({ try: (signal) => run({ signal }), catch: (error) => error })
    // Start session's choices and its new chat, in one project directory on this server.
    const choicesAt = (directory: string) => {
      const location = { directory }
      return Effect.all({
        agents: ctx.agent.list({ location }),
        models: ctx.model.list({ location, types: ["chat"] } as never),
        fallback: ctx.model.default({ location }),
        commands: ctx.command.list({ location }),
      }).pipe(Effect.map(({ agents, models, fallback, commands }) => sessionChoices(agents, models, fallback, commands)))
    }
    const createAt = (directory: string, title: string, agent?: string, model?: { providerID: string; id: string; variant?: string }) =>
      ctx.session.create({
        title,
        location: { directory },
        ...(agent && { agent }),
        ...(model && { model }),
      } as never)
    /** The new chat's first message. The chat exists by now: a goal that fails is reported, and it still opens. */
    const sendFirst = (id: SessionID, text: string, goal: boolean): Effect.Effect<{ sessionID: string; goalError?: string }, unknown> => goal
      ? ctx.session.command({ sessionID: id, name: "goal", text }).pipe(
          Effect.as({ sessionID: id as string }),
          Effect.catch((error) => Effect.succeed({ sessionID: id as string, goalError: message(error) })),
        )
      : ctx.session.prompt({ sessionID: id, text }).pipe(Effect.as({ sessionID: id as string }))
    const registration = yield* ctx.rpc.register(KanbanRpc, {
      expandPath: (input) => Effect.sync(() => ({ path: expandPath((input as { path: string }).path) })),
      ping: () => Effect.succeed({ ok: true, version: VERSION, build: BUILD_ID }),
      hooks: ({ sessionID, request }, rpc) => resolve(sessionID as SessionID).pipe(
        Effect.flatMap(({ projectID }) => promise(async () => {
          if (projectID !== projectKey) throw new BoardError("Open Hooks in the owning project.")
          return panelHooks(request, hooks, board, projectKey, async action => {
            await Effect.runPromise(ctx.permission.assert({ sessionID: sessionID as SessionID,
              action: `kanban.hooks_${action}`, resources: [`project:${projectKey}`] }))
          }, sessionID, planningEnabled(ctx.options))
        })),
        Effect.mapError(error => rpc.error("board_error", message(error), {})),
      ),
      read: ({ sessionID, panel, known, history }, rpc) => resolve(sessionID as SessionID).pipe(
        Effect.flatMap(({ projectID }) => promise(() => board.read(projectID, panel, known, history))),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      mutate: ({ sessionID, op, panel, reversible }, rpc) => resolve(sessionID as SessionID).pipe(
        Effect.flatMap((identity) => promise(() => board.mutate({ ...identity, actor: op.actor.trim() || "me" }, op.change, op.version, panel, reversible))),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      // One click, read-only: the two identities, the derived board keys, the failed comparison and whether this
      // chat's project lists both plugin entries. It never writes and never runs the guard's refusal on the caller.
      diagnose: ({ sessionID }, rpc) => ctx.session.get({ sessionID: sessionID as SessionID }).pipe(
        Effect.flatMap((session) => promise(async () => {
          const directory = session.location.directory
          const listed = await listPlugins(directory)
          const configured = await pluginEntries()
          return diagnosticOutput(diagnostic({
            chat: { projectID: session.projectID, directory },
            bound: { projectID: ctx.location.project.id, directory: ctx.location.directory },
            entries: configured,
            registration: registrationStatus(listed),
          }))
        })),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      // Only a chat of this board's project may ask; the names are sorted and unique, as legacy loadAgents.
      agents: ({ sessionID }, rpc) => resolve(sessionID as SessionID).pipe(
        Effect.flatMap(() => ctx.agent.list()),
        Effect.map((listing) => ({ agents: agentNames(listing) })),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      // Start session (src/ui/session-link.tsx): the choices, then a chat in the calling chat's own directory.
      sessionChoices: ({ sessionID }, rpc) => resolve(sessionID as SessionID).pipe(
        Effect.flatMap(() => ctx.session.get({ sessionID: sessionID as SessionID })),
        Effect.flatMap((chat) => choicesAt(chat.location.directory)),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      startSession: ({ sessionID, title, text, goal, agent, model }, rpc) => resolve(sessionID as SessionID).pipe(
        Effect.flatMap(() => ctx.session.get({ sessionID: sessionID as SessionID })),
        Effect.flatMap((chat) => createAt(chat.location.directory, title, agent, model)),
        Effect.flatMap((created) => sendFirst((created as { id: SessionID }).id, text, goal)),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      // Start session on another Swarm node or project: the project the call's location serves (as boardExport).
      targetChoices: (_input, rpc) => choicesAt(ctx.location.directory).pipe(
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      targetStart: ({ title, text, goal, agent, model }, rpc) => createAt(ctx.location.directory, title, agent, model).pipe(
        Effect.flatMap((created) => sendFirst((created as { id: SessionID }).id, text, goal === true)),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      // Only a chat of this board's project may ask, and it gets a validated board back, never the file's text.
      readBoardFile: ({ sessionID, path }, rpc) => resolve(sessionID as SessionID).pipe(
        Effect.flatMap(() => promise(() => readBoardFileAt(path))),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      upload: ({ sessionID, doc }, rpc) => resolve(sessionID as SessionID).pipe(
        Effect.flatMap(({ projectID }) => promise(() => board.upload(projectID, doc))),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      importLegacy: ({ sessionID, doc }, rpc) => resolve(sessionID as SessionID).pipe(
        Effect.flatMap(({ projectID }) => promise(() => board.importLegacy(projectID, doc))),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      // Swarm card 06.5 (project move). The call's location picks this instance, so the board is this instance's own
      // project key, exactly the key a chat in this directory resolves to. No session is involved.
      boardExport: (_input, rpc) => promise(() => board.moveExport(projectKey, basename(ctx.location.directory) || null)).pipe(
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      boardImport: ({ doc, mode, sessionMap, server, expectedVersion }, rpc) => promise(() => board.moveImport(projectKey, {
        doc,
        ...(mode && { mode }),
        ...(sessionMap && { remap: { sessionMap, ...(server !== undefined && { server }) } }),
        ...(expectedVersion !== undefined && { expectedVersion }),
        actor: "project move",
        exists: (id) => Effect.runPromise(ctx.session.get({ sessionID: id as SessionID }).pipe(
          Effect.map(session => session?.id === id),
          Effect.catch(() => Effect.succeed(false)),
        )),
      })).pipe(
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      syncStatus: ({ sessionID }, rpc) => resolveWorker(sessionID as SessionID).pipe(
        Effect.map(({ projectID }) => status(projectID)),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      syncLayout: ({ sessionID }, rpc) => resolveWorker(sessionID as SessionID).pipe(
        Effect.flatMap(({ projectID }) => promise(async () => ({ projectID, layout: await sync!.layout() }))),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      syncNow: ({ sessionID }, rpc) => resolveWorker(sessionID as SessionID).pipe(
        Effect.map(({ projectID }) => { sync?.now(); return status(projectID) }),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      syncReload: ({ sessionID }, rpc) => resolveWorker(sessionID as SessionID).pipe(
        Effect.map(({ projectID }) => { sync?.reload(); return status(projectID) }),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      syncInfo: ({ sessionID }, rpc) => resolveWorker(sessionID as SessionID).pipe(
        Effect.flatMap(({ projectID }) => promise(async () => ({ projectID, ...await syncInfo() }))),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      syncPreview: ({ sessionID, draft }, rpc) => resolveWorker(sessionID as SessionID).pipe(
        Effect.flatMap(({ projectID }) => promise(async () => ({ projectID, preview: await sync!.preview(draft) }))),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      syncBind: ({ sessionID }, rpc) => resolveWorker(sessionID as SessionID).pipe(
        Effect.flatMap(({ projectID }) => promise(async () => { await sync!.bind(); return status(projectID) })),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      syncDisconnect: ({ sessionID }, rpc) => resolveWorker(sessionID as SessionID).pipe(
        Effect.flatMap(({ projectID }) => promise(async () => { await sync!.disconnect(); return status(projectID) })),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      syncConflicts: ({ sessionID }, rpc) => resolve(sessionID as SessionID).pipe(
        Effect.flatMap(({ projectID }) => promise(() => board.syncConflicts(projectID))),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      hookPermissions: ({ sessionID, projectID, change }, rpc) => settingsCall(async caller => {
        const owner = async () => projectID === projectKey && (await settings.access({ sessionID, projectID }, caller)).owner
        if (!await owner()) throw new BoardError("Only the project owner can manage hook permissions.")
        if (change !== undefined) {
          if (change.length > 40000) throw new BoardError("Permission update too large.")
          const { revision, grants, destinations } = JSON.parse(change)
          await Effect.runPromise(ctx.permission.assert({ sessionID: sessionID as SessionID,
            action: "kanban.manage-hook-permissions", resources: [`project:${projectKey}`] }))
          await hooks.permissions(revision, grants, destinations, owner)
        }
        const { revision, grants, destinations = [], hooks: rules } = await hooks.settings()
        const candidates = rules.flatMap(rule => rule.actions.flatMap(a => a.type === "webhook" ? [a.url] : []))
        return { result: JSON.stringify({ revision, grants, destinations, candidates: [...new Set(candidates)] }) }
      }).pipe(Effect.mapError(error => rpc.error("board_error", message(error), {}))),
      settingsAccess: (input, rpc) => settingsCall((caller) => settings.access(input, caller)).pipe(
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      settingsRead: (input, rpc) => settingsCall((caller) => settings.read(input, caller)).pipe(
        Effect.map((projects) => ({ projects })),
        Effect.mapError((error) => error instanceof SettingsRefusal
          ? rpc.error("settings_refused", error.message, { code: error.code })
          : rpc.error("board_error", message(error), {})),
      ),
      settingsCheckout: (input, rpc) => settingsCall((caller) => settings.checkout(input, caller)).pipe(
        Effect.mapError((error) => error instanceof SettingsRefusal
          ? rpc.error("settings_refused", error.message, { code: error.code })
          : rpc.error("board_error", message(error), {})),
      ),
      settingsWrite: (input, rpc) => settingsCall((caller) => settings.writeProject(input, caller)).pipe(
        Effect.map((saved) => ({ saved })),
        Effect.mapError((error) => error instanceof SettingsRefusal
          ? rpc.error("settings_refused", error.message, { code: error.code })
          : rpc.error("board_error", message(error), {})),
      ),
      settingsRemove: (input, rpc) => settingsCall((caller) => settings.removeProject(input, caller)).pipe(
        Effect.map((removed) => ({ removed })),
        Effect.mapError((error) => error instanceof SettingsRefusal
          ? rpc.error("settings_refused", error.message, { code: error.code })
          : rpc.error("board_error", message(error), {})),
      ),
      settingsBackup: (input, rpc) => settingsCall((caller) => settings.backup(input, caller)).pipe(
        Effect.map((backup) => ({ backup })),
        Effect.mapError((error) => error instanceof SettingsRefusal
          ? rpc.error("settings_refused", error.message, { code: error.code })
          : rpc.error("board_error", message(error), {})),
      ),
    })
    emit = (event) => {
      // Both GUI/tool commits and remote applies arrive here, already carrying
      // the project they belong to. Another session's or pin's project is refused.
      // Cover a commit between the checkpoint's hydration read and handoff.
      if (!repoLocal.approved && event.projectID === projectKey) pendingRevision = Math.max(pendingRevision, event.version)
      repoLocal.notifyBoardChanged(event)
      return Effect.runPromise(registration.events.emit("changed", event))
    }
    yield* Effect.addFinalizer(() => Effect.promise(async () => {
      closing = true
      void sync?.release()
      await refresh
    }))
    const startSync = (scope: typeof repoLocalActivation) => activate(projectKey, store, {
      changed: (version) => { void emit({ projectID: projectKey, version }).catch(() => {}) },
      emit: (status) => {
        void Effect.runPromise(registration.events.emit("syncChanged", { projectID: projectKey, status })).catch(() => {})
      },
    }, checkout, { repoLocal: scope, hooks })
    sync = startSync(repoLocalActivation)
    if (ctx.location.project.id === "global" || sameDirectory(ctx.location.directory, homedir())) {
      void startPersistent(activate, store, projectKey)
    }
    const toolHost = { session: ctx.session, permission: ctx.permission, currentKey,
      ...(planningEnabled(ctx.options) && { delivery: (cardID: string, sessionID: string, directory: string) =>
        deliveryGate(store.get, cardID, sessionID, directory || ctx.location.directory) }),
        reviews: hooks.reviews, gate: hooks.gate }
    if (ctx.session.hook && ctx.options?.discoverHooks !== false) {
      yield* ctx.session.hook("context", input => Effect.sync(() => discoverHooks(input)))
    }
    yield* ctx.tool.transform((editor) => {
      editor.namespace({ name: "kanban", description: "Tools for this project's Kanban board" })
      const [list, get, create, update, comment, move] = boardTools(toolHost, board)
      editor.add(list)
      editor.add(get)
      editor.add(create)
      editor.add(update)
      editor.add(comment)
      editor.add(move)
      const [listHooks, getHook, createHook, updateHook, enableHook, deleteHook, testHook, runs] = hookTools(toolHost, projectKey, board, hooks)
      editor.add(listHooks)
      editor.add(getHook)
      editor.add(createHook)
      editor.add(updateHook)
      editor.add(enableHook)
      editor.add(deleteHook)
      editor.add(testHook)
      editor.add(runs)
    })
    // `/kanban_goal`: the goal prompt under the board's binding rules (see goal-command.ts).
    yield* registerGoalCommand(ctx)
    yield* registerAgents(ctx)
  }).pipe(Effect.catch((error) => Effect.sync(() => console.warn("[kanban] server setup unavailable", error)))),
})

export default defineServerPlugin()
/** No overlapping scans. Finish the last storage operation before scope disposal. */
export function startDueScanner(tick: (now: number) => Promise<void>,
  schedule = (scan: () => void, ms: number) => {
    const timer = setInterval(scan, ms)
    timer.unref?.()
    return () => clearInterval(timer)
  }) {
  let pending: Promise<void> | undefined
  let closed = false
  const cancel = schedule(() => {
    if (closed || pending) return
    pending = tick(Date.now()).catch(() => console.warn("[kanban] Due hook scan failed"))
      .finally(() => { pending = undefined })
  }, 60_000)
  return async () => {
    closed = true
    cancel()
    await pending
  }
}
