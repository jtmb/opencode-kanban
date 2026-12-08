import { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { expandPath } from "./paths"
import { KanbanRpc } from "./rpc"
import { BoardError } from "./board"
import { boardIdentity, boardProjectKey, serverBoard, type BoardChanged } from "./server-board"
import { boardTools, message, promise, type SessionID } from "./tools"
import { registerGoalCommand } from "./goal-command"
import { planningEnabled, registerPlanning } from "./planning/register"
import { setupProjectSync } from "./sync/server"
import { OFF_STATUS } from "./sync/status"
import { wakeProjectWorker } from "./sync/registry"
import {
  diagnostic, diagnosticOutput, packageRoot, refusalText, registrationEntries, registrationStatus, sameDirectory,
  type PluginEntry, type PluginInfo,
} from "./registration"

export const VERSION = "0.1.0"

export const defineServerPlugin = (activate = setupProjectSync) => Plugin.define({
  id: "opencode-kanban",
  effect: (ctx) => Effect.gen(function* () {
    if (planningEnabled(ctx.options)) yield* registerPlanning(ctx)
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
    const resolve = (sessionID: SessionID) => ctx.session.get({ sessionID }).pipe(
      Effect.flatMap((session) => promise(async () => {
        const identity = boardIdentity(session, sessionID)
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
    const store: Parameters<typeof serverBoard>[0] = {
      get: (key) => Effect.runPromise(ctx.storage.get(key)),
      // The board record is JSON data; omit absent optional operation values
      // (undefined represents an absent field, including after a reopen).
      set: (key, value) => Effect.runPromise(ctx.storage.set(key, JSON.parse(JSON.stringify(value)))),
    }
    const board = serverBoard(store, (event) => emit(event), wakeProjectWorker)
    const status = (projectID: string) => ({ projectID, status: sync?.status() ?? OFF_STATUS })
    const registration = yield* ctx.rpc.register(KanbanRpc, {
      expandPath: (input) => Effect.sync(() => ({ path: expandPath((input as { path: string }).path) })),
      ping: () => Effect.succeed({ ok: true, version: VERSION }),
      read: ({ sessionID }, rpc) => resolve(sessionID as SessionID).pipe(
        Effect.flatMap(({ projectID }) => promise(() => board.read(projectID))),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      mutate: ({ sessionID, op }, rpc) => resolve(sessionID as SessionID).pipe(
        Effect.flatMap((identity) => promise(() => board.mutate({ ...identity, actor: op.actor.trim() || "me" }, op.change, op.version))),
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
      upload: ({ sessionID, doc }, rpc) => resolve(sessionID as SessionID).pipe(
        Effect.flatMap(({ projectID }) => promise(() => board.upload(projectID, doc))),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      importLegacy: ({ sessionID, doc }, rpc) => resolve(sessionID as SessionID).pipe(
        Effect.flatMap(({ projectID }) => promise(() => board.importLegacy(projectID, doc))),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      syncStatus: ({ sessionID }, rpc) => resolve(sessionID as SessionID).pipe(
        Effect.map(({ projectID }) => status(projectID)),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      syncLayout: ({ sessionID }, rpc) => resolve(sessionID as SessionID).pipe(
        Effect.flatMap(({ projectID }) => promise(async () => ({ projectID, layout: await sync!.layout() }))),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      syncNow: ({ sessionID }, rpc) => resolve(sessionID as SessionID).pipe(
        Effect.map(({ projectID }) => { sync?.now(); return status(projectID) }),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      syncReload: ({ sessionID }, rpc) => resolve(sessionID as SessionID).pipe(
        Effect.map(({ projectID }) => { sync?.reload(); return status(projectID) }),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      syncInfo: ({ sessionID }, rpc) => resolve(sessionID as SessionID).pipe(
        Effect.flatMap(({ projectID }) => promise(async () => ({ projectID, ...await sync!.info() }))),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      syncPreview: ({ sessionID, draft }, rpc) => resolve(sessionID as SessionID).pipe(
        Effect.flatMap(({ projectID }) => promise(async () => ({ projectID, preview: await sync!.preview(draft) }))),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      syncBind: ({ sessionID }, rpc) => resolve(sessionID as SessionID).pipe(
        Effect.flatMap(({ projectID }) => promise(async () => { await sync!.bind(); return status(projectID) })),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      syncDisconnect: ({ sessionID }, rpc) => resolve(sessionID as SessionID).pipe(
        Effect.flatMap(({ projectID }) => promise(async () => { await sync!.disconnect(); return status(projectID) })),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
      syncConflicts: ({ sessionID }, rpc) => resolve(sessionID as SessionID).pipe(
        Effect.flatMap(({ projectID }) => promise(() => board.syncConflicts(projectID))),
        Effect.mapError((error) => rpc.error("board_error", message(error), {})),
      ),
    })
    emit = (event) => Effect.runPromise(registration.events.emit("changed", event))
    yield* Effect.addFinalizer(() => Effect.sync(() => { void sync?.release() }))
    sync = activate(projectKey, store, {
      changed: (version) => { void emit({ projectID: projectKey, version }).catch(() => {}) },
      emit: (status) => {
        void Effect.runPromise(registration.events.emit("syncChanged", { projectID: projectKey, status })).catch(() => {})
      },
    }, ctx.location.project.id === "global" ? ctx.location.directory : ctx.location.project.directory)
    yield* ctx.tool.transform((editor) => {
      editor.namespace({ name: "kanban", description: "Tools for this project's Kanban board" })
      const [list, get, create, update, comment, move] = boardTools(ctx, board)
      editor.add(list)
      editor.add(get)
      editor.add(create)
      editor.add(update)
      editor.add(comment)
      editor.add(move)
    })
    // `/kanban_goal`: the goal prompt under the board's binding rules (see goal-command.ts).
    yield* registerGoalCommand(ctx)
  }).pipe(Effect.catch((error) => Effect.sync(() => console.warn("[kanban] server setup unavailable", error)))),
})

export default defineServerPlugin()
