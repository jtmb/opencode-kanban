import { createEffect, createMemo, createRoot, createSignal, getOwner, on, onCleanup, runWithOwner, type Accessor } from "solid-js"
import type { Filters } from "../board"
import { type Board, decodeBoard, emptyBoard, encodeBoard } from "../model"
import { decodeIndex, indexBoard, summarizeBoard, type BoardSummary } from "../board-index"
import { openMigratedBoard, type BoardSnapshot } from "../board-client"
import type { PanelOp } from "../board-ops"
import { KanbanRpc } from "../rpc"
import type { Sync } from "../sync"
import { BOARD_STORE_INITIAL, BOARD_STORE_KEY, BoardStoreSchema, type ProjectLocation, type View } from "../store"
import { boardFailureText, destinationPlan } from "../destination"
import { analyzeProjectRows } from "../project-rows"
import { announce } from "./notify"

let sync: Sync | undefined
export function setSync(value: Sync | undefined) { sync = value }

export function applySummary(ctx: any, summary: BoardSummary) {
  const store = ctx.stores.index
  if (!store?.value) return
  store.update((draft: { json: string }) => {
    draft.json = JSON.stringify(indexBoard(decodeIndex(draft.json), summary))
  })
}

function recordSummary(ctx: any, location: ProjectLocation, board: Board) {
  const summary = summarizeBoard(location, board, new Date().toISOString())
  applySummary(ctx, summary)
  sync?.publish("board-index", JSON.stringify(summary))
}

type GuiContext = Parameters<import("@opencode/plugin/gui").Plugin.Setup>[0]
type RpcClient = ReturnType<typeof boardRpc>

export function boardRpc(ctx: GuiContext, server: string) {
  const client = server === "sidecar" ? ctx.client : ctx.servers.get(server)?.client
  if (!client) throw new Error("The board's OpenCode server is not available.")
  return client.rpc(KanbanRpc)
}

/** Open the old window store only while the first read needs a migration. Never update it. */
function legacyDocument(ctx: GuiContext, location: ProjectLocation, signal: AbortSignal): Promise<string> {
  const owner = getOwner()
  return new Promise((resolve, reject) => createRoot((dispose) => {
    const finish = (doc?: string, error?: unknown) => {
      clearTimeout(timer)
      signal.removeEventListener("abort", abort)
      dispose()
      if (error !== undefined) reject(error)
      else resolve(doc ?? "")
    }
    const abort = () => finish(undefined, signal.reason)
    const timer = setTimeout(() => finish(undefined, new Error("The old board store did not load.")), 10_000)
    signal.addEventListener("abort", abort, { once: true })
    try {
      signal.throwIfAborted()
      const persisted = ctx.storage.store(BOARD_STORE_KEY, {
        schema: BoardStoreSchema, initial: BOARD_STORE_INITIAL, scope: location,
      })
      createEffect(() => {
        if (persisted.value !== undefined) finish(persisted.value.doc)
      })
    } catch (error) {
      finish(undefined, error)
    }
  }, owner ?? undefined))
}

export type Screen =
  | { kind: "main" }
  | { kind: "detail"; cardId: string }
  | { kind: "settings" }
  | { kind: "inbox" }

export interface Controller {
  ctx: any
  location: Accessor<ProjectLocation | undefined>
  ready: Accessor<boolean>
  board: Accessor<Board>
  error: Accessor<string | undefined>
  raw: Accessor<string>
  user: string
  commit(op: PanelOp, options?: { success?: string; undo?: string; quiet?: boolean }): Promise<Board | undefined>
  diagnose(): Promise<void>
  sessionID: Accessor<string | undefined>
  screen: Accessor<Screen>
  setScreen(screen: Screen): void
  view: Accessor<View>
  setView(view: View): void
  filters: Accessor<Filters>
  setFilters(update: (current: Filters) => Filters): void
}

export function errorText(error: unknown) {
  const detail = error as { name?: unknown; message?: unknown } | undefined
  if (typeof detail?.message !== "string") return String(error)
  const name = typeof detail.name === "string" && detail.name ? detail.name : "Error"
  return detail.message ? `${name}: ${detail.message}` : name
}

export function createController(
  ctx: GuiContext, location: Accessor<ProjectLocation | undefined>, sessionID: Accessor<string | undefined>,
  user: string, migrate = true, destination?: Accessor<string | undefined>,
): Controller {
  const owner = getOwner()
  const [snapshot, setSnapshot] = createSignal<BoardSnapshot>()
  const [loadError, setLoadError] = createSignal<string>()
  const decoded = createMemo(() => decodeBoard(snapshot()?.doc ?? undefined))
  const [screen, setScreen] = createSignal<Screen>({ kind: "main" })
  const [view, setView] = createSignal<View>("board")
  const [filters, setFiltersSignal] = createSignal<Filters>({})
  let refresh: (() => Promise<void>) | undefined
  let lifetime: AbortSignal | undefined
  let rpcDestination: { location: { directory: string }; signal: AbortSignal } | undefined
  let queue: Promise<unknown> = Promise.resolve()

  const version = (value?: BoardSnapshot) => value?.doc != null ? value.version : 0
  const accept = (value: BoardSnapshot, loc: ProjectLocation) => {
    const current = snapshot()
    if (current?.projectID === value.projectID && version(current) >= version(value)) return
    setSnapshot(value)
    if (migrate && value.doc !== null && !decoded().error) {
      recordSummary(ctx, loc, decoded().board)
      if (current?.projectID === value.projectID) announce({ ctx, user }, decodeBoard(current.doc ?? "").board, decoded().board)
    }
  }

  const activeClient = createMemo(() => {
    const loc = location()
    if (!loc) return undefined
    return loc.server === "sidecar" ? ctx.client : ctx.servers.get(loc.server)?.client
  })
  createEffect(on([location, sessionID, activeClient, destination ?? (() => undefined)], ([loc, id, client]) => {
    setSnapshot(undefined)
    setLoadError(undefined)
    if (!loc || !id) return
    const abort = new AbortController()
    const signal = lifetime = abort.signal
    queue = Promise.resolve()
    onCleanup(() => {
      abort.abort()
      refresh = undefined
      lifetime = undefined
      rpcDestination = undefined
    })
    if (!client) {
      setLoadError("Board unavailable: the OpenCode server is not connected.")
      return
    }
    let rpc: RpcClient
    try {
      rpc = client.rpc(KanbanRpc)
    } catch (error) {
      setLoadError(`Board unavailable: ${errorText(error)}`)
      return
    }
    const plan = destinationPlan(destination?.(), loc.directory)
    let current = { location: { directory: plan[0]! }, signal }
    rpcDestination = current
    let usedFallback = plan.length < 2
    const migrationClient = {
      read: (input: { sessionID: string }) => rpc.read(input, current),
      upload: (input: { sessionID: string; doc: string }) => rpc.upload(input, current),
      importLegacy: (input: { sessionID: string; doc: string }) => rpc.importLegacy(input, current),
    }
    // One fallback to the session's own directory, then every further failure is reported. Never a retry loop.
    const readOnce = async () => {
      try {
        return await migrationClient.read({ sessionID: id })
      } catch (error) {
        if (signal.aborted || usedFallback) throw error
        usedFallback = true
        current = { location: { directory: plan[1]! }, signal }
        rpcDestination = current
        return migrationClient.read({ sessionID: id })
      }
    }
    let projectID: string | undefined
    const early = new Map<string, number>()
    const report = (error: unknown) => {
      if (!signal.aborted) setLoadError(`Board unavailable: ${boardFailureText(error, plan[0]!)}`)
    }
    const read = refresh = async () => {
      try {
        const next = await readOnce()
        if (signal.aborted) return
        accept(next, loc)
        setLoadError(undefined)
      } catch (error) {
        report(error)
      }
    }
    try {
      const unsubscribe = rpc.events.on("changed", ({ data }) => {
        if (!projectID) early.set(data.projectID, Math.max(early.get(data.projectID) ?? 0, data.version))
        else if (data.projectID === projectID && data.version > version(snapshot())) void read()
      }, { signal })
      onCleanup(unsubscribe)
    } catch (error) {
      report(error)
      return
    }
    void (async () => {
      try {
        const first = await readOnce()
        if (signal.aborted) return
        let next = first
        if (migrate && (first.doc === null || !first.legacyImported)) {
          try {
            next = await openMigratedBoard(migrationClient, id, () => runWithOwner(owner, () => legacyDocument(ctx, loc, signal))!, signal, first)
          } catch (error) {
            if (signal.aborted) return
            next = await readOnce()
            if (next.doc === null) throw error
            if (!next.legacyImported) {
              ctx.toast.show({ variant: "error", title: "Could not migrate the old board", description: errorText(error) })
            }
          }
        }
        if (signal.aborted) return
        projectID = next.projectID
        accept(next, loc)
        if ((early.get(projectID) ?? 0) > version(next)) await read()
        early.clear()
      } catch (error) {
        report(error)
      }
    })()
  }))

  function commit(op: PanelOp, options?: { success?: string; undo?: string; quiet?: boolean }, undoVersion?: number) {
    const loc = location(), id = sessionID(), signal = lifetime
    const run = async (): Promise<Board | undefined> => {
      if (signal?.aborted) return
      const current = snapshot()
      if (!loc || !id || !current || loadError()) {
        ctx.toast.show({ variant: "error", title: "The board is not available yet" })
        return
      }
      if (undoVersion !== undefined && version(current) !== undoVersion) {
        ctx.toast.show({ variant: "error", title: "Cannot undo", description: "The board changed since this edit." })
        return
      }
      try {
        const saved = await boardRpc(ctx, loc.server).mutate(
          { sessionID: id, op: { version: version(current), actor: user, change: op } },
          rpcDestination ?? { location: { directory: loc.directory }, signal },
        )
        if (signal?.aborted) return
        accept({ projectID: current.projectID, ...saved }, loc)
        if (options?.undo) {
          const doc = current.doc ?? encodeBoard(emptyBoard())
          ctx.toast.show({
            title: options.undo,
            actions: [{ label: "Undo", run: () => {
              if (!signal?.aborted) void commit({ kind: "undo", doc }, { success: "Undone" }, saved.version)
            } }],
          })
        } else if (options?.success && !options.quiet) {
          ctx.toast.show({ variant: "success", title: options.success })
        }
        return decodeBoard(saved.doc).board
      } catch (error) {
        if (signal?.aborted) return
        ctx.toast.show({ variant: "error", title: "Could not save the board", description: errorText(error) })
        await refresh?.()
      }
    }
    const next = queue.then(run)
    queue = next.catch(() => {})
    return next
  }

  // One-click diagnostic: asks the server which comparison matched or failed, then lists the host's project rows for
  // the chat's directory so a duplicate id is named in the product. Read-only; it never edits the board.
  async function diagnose() {
    const loc = location(), id = sessionID(), signal = lifetime
    if (!loc || !id || signal?.aborted) return
    const directory = rpcDestination?.location.directory ?? destination?.() ?? loc.directory
    try {
      const report = await boardRpc(ctx, loc.server).diagnose(
        { sessionID: id }, { location: { directory }, signal },
      )
      if (signal?.aborted) return
      let description = report.report
      try {
        const client = loc.server === "sidecar" ? ctx.client : ctx.servers.get(loc.server)?.client
        const rows = await client?.project?.list?.()
        if (rows !== undefined) {
          description += `\n\n${analyzeProjectRows(rows, report.chat.directory, report.chat.projectID, report.plugin.projectID).text}`
        }
      } catch (error) {
        description += `\n\nproject rows unavailable from this client: ${errorText(error)}`
      }
      await ctx.dialogs.alert({ title: "Kanban diagnostic", description })
    } catch (error) {
      if (signal?.aborted) return
      await ctx.dialogs.alert({ title: "Kanban diagnostic", description: `Diagnostic unavailable: ${errorText(error)}` })
    }
  }

  return {
    ctx, location, sessionID,
    ready: () => !!snapshot() || !!loadError(),
    board: () => decoded().board,
    error: () => loadError() ?? decoded().error,
    raw: () => snapshot()?.doc ?? "",
    user, commit, screen, setScreen, view, setView, filters, diagnose,
    setFilters: (update) => setFiltersSignal((current) => update(current)),
  }
}
