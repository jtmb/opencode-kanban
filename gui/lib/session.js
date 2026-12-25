// One chat's board: its snapshot from the server, the `changed` events, the catch-up read and the queue of edits.
// A port of the legacy Solid controller (src/ui/controller.ts) with no host inside: the window half passes the RPC
// call, a scheduler, toasts and a redraw callback, so tests drive it with fakes.
//
// Not carried over from the legacy controller, by design:
// - the one-time import of the 2.5 per-window board store (`upload` / `importLegacy`). 2.6 has no per-location
//   window store to read; plan item K10 records the decision with the live evidence from K9;
// - the fallback to a second destination directory: 2.6 gives the panel the chat's own directory;
// - the board-index summary and new-notification alerts on each accepted board: their readers arrive in K7 (index)
//   and K5 (inbox), so `onAccept` is the hook they use.
const core = require("./core")
const { errorText, saveFailureText } = require("./rpc")

/** How often a visible panel reconciles by reading when no event arrives (src/ui/controller.ts CATCH_UP_MS). */
const CATCH_UP_SECONDS = 15
/** The catch-up read's own deadline (CATCH_UP_TIMEOUT_MS). */
const CATCH_UP_TIMEOUT_SECONDS = 60
/** Card 11: edits that change cards in place, shown before the server answers. A create waits (the server mints ids). */
const OPTIMISTIC_KINDS = new Set(["move", "bulk", "update"])

/** A snapshot's board version; 0 for "no board stored yet" (`doc: null`). */
const versionOf = (snapshot) => (snapshot && snapshot.stored ? snapshot.version : 0)

/**
 * options:
 * - sessionId, directory: a chat of the project whose board this is; every call names the session and the server
 *   checks it. Every chat of one project shares one board session (init.js), and `use(id)` names the chat that showed
 *   it last, so a closed or deleted chat never strands the board.
 * - server: the server key of a board on another server (a Swarm machine); empty for the window's own server.
 * - call(method, input, { directory, timeout }): the RPC (rpc.js createRpc).
 * - actor: the plugin's `user` option, or "me".
 * - schedule(seconds, fn) -> { cancel() }: the host's task.delay.
 * - isActive(): false while the panel is hidden; the catch-up read waits.
 * - toast: { show(spec), success(title), error(title, description) }.
 * - changed(): asks the window to redraw.
 * - onAccept(board, before): called with each newly accepted readable board.
 */
function createBoardSession(options) {
  let sessionId = options.sessionId
  const directory = options.directory
  const server = options.server || ""
  /** The request scope: the chat's directory, on its own server when that is another one. */
  const at = (extra) => Object.assign({ directory }, server ? { server } : {}, extra || {})
  const call = options.call
  const actor = options.actor || "me"
  const toast = options.toast
  const changed = options.changed || (() => {})

  // Memory: the panel's whole window runs inside a 64 MB script limit, and a busy project's board document reaches
  // megabytes (7 MB in December 2026, mostly comments and activity). So the session keeps the decoded board only:
  // the document's text is kept only when it cannot be decoded (Export raw JSON needs it), and one undo document at
  // most (see `commit`). Keeping both, per chat, stopped the live panel ("Execution exceeded its memory limit").
  /** { projectID, version, stored, legacyImported, raw? }: the accepted snapshot without its document text. */
  let snapshot
  let decoded = core.decodeBoard(undefined)
  /** The newest edit's Undo: { version, doc } while the board is still at the version that edit saved. */
  let undoSlot
  let loadError
  let projectID
  let started = false
  let disposed = false
  let pending = false
  let timer
  let revision = 0
  // Card 11: edits shown before the server confirms them. `board()` applies them in order to the server's board,
  // while `decoded` stays the server's own board for versions, summaries and onAccept.
  let optimistic = []
  let optimisticToken = 0
  let optimisticRevision = 0
  let shownBase
  let shownVersion = -1
  let shownBoard
  let queue = Promise.resolve()
  const early = new Map()
  const request = () => options.panel
    ? { sessionID: sessionId, panel: true, known: versionOf(snapshot) }
    : { sessionID: sessionId }

  // Import previews, merges and exports must never use the history-free projection.
  async function fullBoard() {
    if (!decoded.board.commentCounts) return decoded.board
    const version = versionOf(snapshot)
    const next = await call("read", { sessionID: sessionId }, at())
    if (disposed || next.projectID !== projectID || next.version !== version || versionOf(snapshot) !== version ||
        next.commentCounts != null || typeof next.doc !== "string") throw Error("Board changed. Try again.")
    const result = core.decodeBoard(next.doc)
    if (result.error) throw Error(result.error)
    return result.board
  }

  async function history(id, version) {
    const next = await call("read", { sessionID: sessionId, panel: true, history: id }, at())
    if (disposed || next.projectID !== projectID || next.version !== version || versionOf(snapshot) !== version) {
      if (!disposed && next.projectID === projectID && next.version > versionOf(snapshot)) onEvent(next)
      throw Error("Board changed. Try again.")
    }
    const data = JSON.parse(next.doc)
    if (!Array.isArray(data.comments) || !Array.isArray(data.activity)) throw Error("History unavailable")
    return data
  }

  const bump = () => {
    revision++
    changed()
  }
  const setError = (text) => {
    if (loadError === text) return
    loadError = text
    bump()
  }

  /** Applies a newer snapshot of the same project, or the first one. Returns whether it was applied. */
  function accept(next) {
    const stored = next.doc != null
    if (snapshot && snapshot.projectID === next.projectID && versionOf(snapshot) >= (stored ? next.version : 0)) return false
    const before = snapshot && snapshot.projectID === next.projectID && !decoded.error ? decoded.board : undefined
    decoded = core.decodeBoard(stored ? next.doc : undefined)
    if (next.commentCounts != null) decoded.board.commentCounts = new Map(JSON.parse(next.commentCounts))
    snapshot = { projectID: next.projectID, version: next.version, stored, legacyImported: next.legacyImported }
    if (decoded.error && stored) snapshot.raw = next.doc
    if (undoSlot && undoSlot.version !== versionOf(snapshot)) undoSlot = undefined
    if (stored && !decoded.error && options.onAccept) options.onAccept(decoded.board, before)
    bump()
    return true
  }

  const report = (error) => {
    if (!disposed) setError(`Board unavailable: ${core.boardFailureText(error, directory)}`)
  }

  async function read() {
    try {
      const next = await call("read", request(), at())
      if (disposed) return
      // A reply for another project is never applied, even if the server answered it.
      if (projectID && next.projectID !== projectID) return
      accept(next)
      setError(undefined)
    } catch (error) {
      report(error)
    }
  }

  function arm() {
    if (disposed || !options.schedule) return
    timer = options.schedule(CATCH_UP_SECONDS, tick)
  }

  async function tick() {
    // The handle stays current while its catch-up read runs, so dispose() cancels the task and its pending request
    // (TaskLibrary.cancel), as the legacy controller aborted its read.
    const handle = timer
    if (disposed) return
    if (!options.isActive || options.isActive()) await catchUp()
    if (timer === handle) timer = undefined
    arm()
  }

  /** The mounted panel's own reconciliation: one read at a time, silent on failure, never another project. */
  async function catchUp() {
    if (disposed || pending || !snapshot || !projectID) return
    pending = true
    try {
      const next = await call("read", request(), at({ timeout: CATCH_UP_TIMEOUT_SECONDS }))
      if (disposed || next.projectID !== projectID) return
      accept(next)
      // A successful read of the same board proves an earlier error was recoverable.
      setError(undefined)
    } catch (error) {
      // A background reconciliation never replaces a working board with an error.
    } finally {
      pending = false
      drain()
    }
  }

  async function start() {
    if (started || disposed) return
    started = true
    try {
      const first = await call("read", request(), at())
      if (disposed) return
      projectID = first.projectID
      accept(first)
      setError(undefined)
      arm()
      if ((early.get(projectID) || 0) > versionOf(first)) await read()
      early.clear()
    } catch (error) {
      started = false
      report(error)
    }
  }

  // A burst during a read or our own save needs at most one follow-up, only if the reply missed it.
  let wanted = 0
  let mutating = false
  async function drain() {
    if (disposed || pending || mutating || wanted <= versionOf(snapshot)) return
    wanted = 0
    pending = true
    try { await read() } finally {
      pending = false
      if (wanted > versionOf(snapshot)) drain()
    }
  }

  /** A `changed` event ({ projectID, version }). Early events wait until the project is known. */
  function onEvent(data) {
    if (disposed || !data || typeof data.projectID !== "string" || typeof data.version !== "number") return
    if (!projectID) early.set(data.projectID, Math.max(early.get(data.projectID) || 0, data.version))
    else if (data.projectID === projectID && data.version > versionOf(snapshot)) {
      wanted = Math.max(wanted, data.version)
      drain()
    }
  }

  function applyOptimistic(board, op) {
    const env = core.defaultEnv(actor)
    if (op.kind === "move") return core.moveCard(board, op.id, op.columnId, op.index, env)
    if (op.kind === "update") {
      const before = core.getCard(board, op.id)
      const next = core.updateCard(board, op.id, op.patch, env)
      return core.notifyForChange(next, before, core.getCard(next, op.id), env)
    }
    if (op.kind === "bulk") {
      let next = op.columnId ? core.bulkMove(board, op.ids, op.columnId, env) : board
      const patch = {}
      if (op.priority !== undefined) patch.priority = op.priority
      if (op.assignee !== undefined) patch.assignee = op.assignee
      return Object.keys(patch).length ? core.bulkSet(next, op.ids, patch, env) : next
    }
    return board
  }

  /** The server's board with optimistic edits applied, cached until either changes. */
  function displayedBoard() {
    if (!optimistic.length || decoded.error || !snapshot || !snapshot.stored) return decoded.board
    if (shownBase === decoded.board && shownVersion === optimisticRevision) return shownBoard
    let board = decoded.board
    for (const edit of optimistic) {
      try { board = applyOptimistic(board, edit.op) } catch (error) {
        // The server decides; an edit that does not apply locally waits for its answer.
      }
    }
    // The panel projection keeps comment totals in a Map which the core's JSON clone does not preserve.
    if (decoded.board.commentCounts) board.commentCounts = decoded.board.commentCounts
    shownBase = decoded.board
    shownVersion = optimisticRevision
    shownBoard = board
    return board
  }

  function saving(cardId) {
    for (const edit of optimistic) {
      const op = edit.op
      if (op && typeof op.id === "string" && op.id === cardId) return true
      if (op && op.kind === "bulk" && Array.isArray(op.ids) && op.ids.indexOf(cardId) >= 0) return true
    }
    return false
  }

  /**
   * Queues one change for the server's `mutate`, guarded by the loaded version. Resolves to the saved board, or
   * undefined when nothing was saved. `undo` offers an Undo toast; `success` shows a success toast unless `quiet`.
   */
  function commit(op, opts) {
    const settings = opts || {}
    const token = OPTIMISTIC_KINDS.has(op.kind) && settings.undoVersion === undefined ? ++optimisticToken : 0
    if (token) {
      optimistic.push({ token, op })
      optimisticRevision++
      bump()
    }
    const run = async () => {
      try {
        return await runCommit()
      } finally {
        if (token) {
          optimistic = optimistic.filter((edit) => edit.token !== token)
          optimisticRevision++
          if (!disposed) bump()
        }
      }
    }
    const runCommit = async () => {
      if (disposed) return undefined
      if (settings.canCommit && !settings.canCommit()) return undefined
      const current = snapshot
      const currentBoard = decoded.board
      if (!current || loadError) {
        toast.error("The board is not available yet")
        return undefined
      }
      if (settings.undoVersion !== undefined && versionOf(current) !== settings.undoVersion) {
        toast.error("Cannot undo", "The board changed since this edit.")
        return undefined
      }
      try {
        mutating = true
        const saved = await call(
          "mutate",
          Object.assign({ sessionID: sessionId, op: { version: versionOf(current), actor, change: op } },
            options.panel ? { panel: true, reversible: !!settings.undo } : {}),
          at(),
        )
        if (disposed) return undefined
        // The board this edit replaces, for its Undo, taken before `accept` drops it: the decoded board re-encoded
        // (the server writes every edit in that normalized form), an unreadable one's own text, or an empty board.
        const previous = !settings.undo ? undefined
          : saved.token || currentBoard.commentCounts ? saved.token
          : !current.stored ? core.encodeBoard(core.emptyBoard())
            : current.raw != null ? current.raw : core.encodeBoard(currentBoard)
        accept(Object.assign({}, saved, { projectID: current.projectID }))
        if (settings.undo && previous != null) {
          // Only the newest edit can be undone (the version check below), so only its document is kept: an older
          // toast's Undo finds the slot gone and says so, instead of every toast holding a whole board.
          const undoVersion = saved.version
          undoSlot = { version: undoVersion, doc: previous }
          toast.show({
            title: settings.undo,
            actions: [{
              label: "Undo",
              run: () => {
                if (disposed) return
                const slot = undoSlot
                if (!slot || slot.version !== undoVersion) {
                  toast.error("Cannot undo", "The board changed since this edit.")
                  return
                }
                undoSlot = undefined
                commit({ kind: "undo", doc: slot.doc }, { success: "Undone", undoVersion: saved.version })
              },
            }],
          })
        } else if (settings.success && !settings.quiet) {
          toast.success(settings.success)
        }
        // The board just accepted, decoded once; a newer one accepted meanwhile is decoded from this reply only then.
        return versionOf(snapshot) === saved.version && !decoded.error ? decoded.board : core.decodeBoard(saved.doc).board
      } catch (error) {
        if (disposed) return undefined
        toast.error("Could not save the board", saveFailureText(error))
        await read()
        return undefined
      } finally {
        mutating = false
        drain()
      }
    }
    const next = queue.then(run)
    queue = next.then(() => {}, () => {})
    return next
  }

  /** Reads now: the error screen's Try again, and a hidden panel that becomes visible. */
  function refresh() {
    if (disposed) return Promise.resolve()
    if (!projectID) return start()
    return snapshot ? catchUp() : read()
  }

  function dispose() {
    disposed = true
    if (timer) timer.cancel()
    timer = undefined
  }

  return {
    /** The chat every call names now. */
    get sessionId() { return sessionId },
    /** Names the chat to call through from now on: another chat of the same project that shows this board. */
    use(id) {
      if (typeof id === "string" && id) sessionId = id
    },
    directory,
    server,
    start,
    onEvent,
    commit,
    refresh,
    fullBoard,
    history,
    dispose,
    /** Changes whenever what the panel draws from the session changes; part of the panel's memo version. */
    revision: () => revision,
    ready: () => !!snapshot || !!loadError,
    board: displayedBoard,
    /** The server-confirmed board, without local unconfirmed edits (the detail form's saved-card comparisons). */
    confirmedBoard: () => decoded.board,
    /** Whether a card has an edit applied on screen that the server has not confirmed yet. */
    saving,
    error: () => loadError || decoded.error,
    /** The stored document's text, kept only while it cannot be decoded (Export raw JSON, Start an empty board). */
    raw: () => (snapshot && snapshot.raw) || "",
    version: () => versionOf(snapshot),
    projectID: () => projectID,
    get disposed() { return disposed },
  }
}

module.exports = { CATCH_UP_SECONDS, CATCH_UP_TIMEOUT_SECONDS, createBoardSession }
