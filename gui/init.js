// Kanban window half for OpenCode 2.6 (Psychoscript, contract 1.21). Migration plan items K3 (the entry points)
// and K4 (the board, list and timeline views).
//
// It registers the entry points the legacy GUI had (src/gui.tsx) under the same ids, and the board panel. Each chat
// the panel shows gets a board session (lib/session.js: the server's board, its `changed` events, the catch-up read
// and the queue of edits) and a panel controller (lib/controller.js: the view, filters, selection and the actions).
// Nothing here writes the board: every change goes through the server half's KanbanRpc `mutate`
// (`Server.RpcAsync("opencode-kanban.server", ...)`). The dialogs (K5), the GitHub Sync page (K6) and the final
// placement with the open-card count (K7) fill in the rest.
const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const core = require("./lib/core")
const { RPC_ID, createRpc } = require("./lib/rpc")
const { createBoardSession } = require("./lib/session")
const { createPanelController } = require("./lib/controller")
const { panelVersion, renderPanel } = require("./lib/panel")
const { createFinder, findView } = require("./lib/find-dialog")
const { createCreator, createView } = require("./lib/create-dialog")
const { createStarter, startView } = require("./lib/start-dialog")
const { errorText } = require("./lib/rpc")
const { createSyncPage } = require("./lib/sync-page")
const { syncPageView } = require("./lib/sync-page-view")
const { createSwarm } = require("./lib/swarm")
const { createProjects } = require("./lib/projects")

const PANEL = "main"
const SETTINGS_PAGE = "github-sync"
const OPEN_KEYBIND = "mod+shift+k"
const FIND_KEYBIND = "mod+shift+j"
/** Boards kept for the chats this window showed most recently; older ones stop their catch-up read. */
const MAX_BOARDS = 8

const boardKey = (props) => (props && props.sessionId && props.directory ? `${props.sessionId}\n${props.directory}` : undefined)
/** A board session's key: its chat and directory, and its server when that is another one (a Swarm machine). */
const sessionKey = (board) => `${board.sessionId}\n${board.directory}${board.server ? `\n${board.server}` : ""}`
/**
 * A board entry's key: the board, and the chat viewing it when that is another chat (a board opened from the Project
 * menu or a pin), so each chat's panel keeps its own screen and filters while the project's session stays shared.
 */
const entryKey = (board, viewer) => `${sessionKey(board)}${viewer && viewer !== board.sessionId ? `\n@${viewer}` : ""}`

module.exports = plugin.defineWindow((ctx) => {
  const { Store } = ctx.services
  const Layout = ctx.GetService("Layout")
  const Server = ctx.GetService("Server")
  const Servers = ctx.GetService("Servers")
  const Menu = ctx.GetService("Menu")
  const Dialog = ctx.GetService("Dialog")
  const Toast = ctx.GetService("Toast")
  const System = ctx.GetService("System")
  const Sessions = ctx.GetService("Sessions")
  const Workspace = ctx.GetService("Workspace")
  const Tabs = ctx.GetService("Tabs")
  const Composer = ctx.GetService("Composer")
  // Saved preferences and the cross-window board summary, in the legacy shape ({ json: "<text>" }). K7 writes and
  // reads `index` with its readers (the open-card count and All boards).
  const prefsStore = Store.Value("prefs", { json: "{}" })
  const index = Store.Value("index", { json: "{}" })
  /**
   * The index is shared by all windows, so its keys must not depend on which machine a window works with: this
   * computer's boards are keyed with server "", every other machine's with that machine's key.
   */
  const indexServer = (server) => {
    const at = server || ownServer()
    return at === "local" ? "" : at
  }
  const indexKey = (directory, server) => core.locationKey({ server: indexServer(server), directory })
  /** Writes a loaded board's summary (open, in progress, done) when it changed: the header count and All boards read it. */
  function indexBoard(entry) {
    if (!entry.session.ready() || entry.session.error()) return
    const location = { server: indexServer(entry.session.server), directory: entry.session.directory }
    const current = core.decodeIndex((index.Get() || {}).json)
    const summary = core.summarizeBoard(location, entry.session.board(), new Date().toISOString())
    const before = current[indexKey(entry.session.directory, entry.session.server)]
    if (before && before.open === summary.open && before.inProgress === summary.inProgress && before.done === summary.done) return
    index.Set({ json: JSON.stringify(core.indexBoard(current, summary)) })
  }
  // A request the panel acts on when it draws next (find, create, open a card). K5 consumes it.
  const request = Store.Memory("request", null)
  // The legacy `user` option: the name edits are recorded under (src/gui.tsx).
  const user = typeof ctx.options.user === "string" && ctx.options.user.trim() ? ctx.options.user.trim() : "me"

  const redraw = ctx.CreateSignal()
  const changed = () => redraw.Fire()
  const call = createRpc(Server, RPC_ID)
  const toast = {
    show: (spec) => Toast.Show(spec),
    success: (title, description) => Toast.Success(title, description),
    error: (title, description) => Toast.Error(title, description),
  }
  let decoded
  const prefs = {
    get() {
      const version = prefsStore.Version()
      if (!decoded || decoded.version !== version) {
        const value = prefsStore.Get()
        decoded = { version, value: core.decodePrefs(value && value.json) }
      }
      return decoded.value
    },
    set: (next) => prefsStore.Set({ json: JSON.stringify(next) }),
  }

  // Swarm's optional contract (lib/swarm.js) and the Project menu, pins and All boards it enables (lib/projects.js).
  // Without Swarm both stay empty and the panel shows only its chat's own board.
  const swarm = createSwarm({ Contracts: ctx.GetService("Contracts"), Server, changed })
  /** The server key Swarm lists this window's own projects under ("local" for this computer's server). */
  // Only `Servers` can say it; asking `Server` always gave "local", also in a window that works with another machine.
  const ownServer = () => (Servers && typeof Servers.Current === "function" && Servers.Current()) || "local"
  const projects = createProjects({ swarm, Sessions, prefs, toast, changed, defer: (run) => task.defer(run), ownServer })
  ctx.Disposing.Connect(() => swarm.dispose())

  // Board settings' export and import (card 31). Contract 1.21 puts all three on Workspace: SaveDownloadAsync (the
  // downloads folder; capability workspace-write), PickFileAsync (the native picker) and ReadFileAsync, which reads
  // only inside the workspace. A picked file can be anywhere, as the legacy file input allowed, so on a local server
  // the server half reads it (`readBoardFile`: a parsed board back, never the file's text); with a remote server only
  // a file inside the workspace can be read. Without these services the two buttons say so instead of failing.
  const canFiles = Workspace && typeof Workspace.SaveDownloadAsync === "function" &&
    typeof Workspace.PickFileAsync === "function" && typeof Workspace.ReadFileAsync === "function"
  /** The file helpers for one chat's board. */
  function boardFiles(sessionId, directory) {
    if (!canFiles) return undefined
    return {
      save: (name, content) => Workspace.SaveDownloadAsync(name, content),
      pick: async () => {
        const picked = await Workspace.PickFileAsync({ title: "Board file to import", extensions: ["json"] })
        return picked && picked.length ? picked[0] : null
      },
      /** { board, label } or { error }. */
      async readBoard(path) {
        if (typeof Server.IsLocal === "function" && Server.IsLocal()) {
          try {
            const read = await call("readBoardFile", { sessionID: sessionId, path }, { directory })
            const decoded = core.decodeBoard(read.doc)
            return decoded.error ? { error: decoded.error } : { board: decoded.board, label: read.label }
          } catch (error) {
            return { error: error && error.message ? error.message : String(error) }
          }
        }
        const read = await Workspace.ReadFileAsync(path)
        if (!read || typeof read.text !== "string") {
          return { error: (read && read.error) || "The file could not be read. With a remote server, import a board file from inside this project." }
        }
        const parsed = core.parseBoardFile(read.text)
        return parsed.ok ? { board: parsed.board, label: parsed.label } : { error: parsed.error }
      },
    }
  }
  /** Per chat (its sessionKey): { active, sessionId, location, session, controller }. */
  const boards = new Map()
  /**
   * One board session per project location (server and directory), shared by every chat of that project. The window
   * runs inside a 64 MB script limit and a busy board is megabytes, so one copy per chat stopped the live panel with
   * "Execution exceeded its memory limit" once two chats of one project had shown it (2026-12-19).
   */
  const shared = new Map()
  const locationOf = (directory, server) => `${server || ""}\n${directory}`
  const creating = new Set()
  /** Ends a chat's board; its project's session ends with the last board entry that uses it. */
  function dropBoard(key) {
    const entry = boards.get(key)
    if (!entry) return
    boards.delete(key)
    for (const other of boards.values()) if (other.session === entry.session) return
    entry.session.dispose()
    shared.delete(entry.location)
  }
  /**
   * Drops every board whose chats (the chats whose panels showed it) are all closed, so a closed chat neither keeps a
   * decoded board in the 64 MB script memory nor keeps its catch-up read running (review 2026-12-19). `drawing` is
   * the chat drawing now: its boards stay, and a list of open chats without it is not trusted. Without
   * Sessions.Open the MAX_BOARDS cap alone bounds the window.
   */
  function dropClosed(drawing) {
    if (!Sessions || typeof Sessions.Open !== "function") return
    const open = Sessions.Open() || []
    const ids = new Set(open.map((s) => s && s.id).filter(Boolean))
    if (!ids.size || (drawing && !ids.has(drawing))) return
    for (const [key, entry] of [...boards]) {
      if (drawing && entry.viewers.has(drawing)) continue
      for (const id of [...entry.viewers]) if (!ids.has(id)) entry.viewers.delete(id)
      if (!entry.viewers.size) dropBoard(key)
    }
  }
  /** The project's shared session, made on first use; later chats only name themselves as its caller. */
  function sharedSession(sessionId, directory, server) {
    const location = locationOf(directory, server)
    const known = shared.get(location)
    if (known) {
      known.use(sessionId)
      return known
    }
    const session = createBoardSession({
      panel: true,
      sessionId,
      directory,
      server,
      call,
      actor: user,
      schedule: (seconds, run) => task.delay(seconds, run),
      // The catch-up read waits while no chat shows this board.
      isActive: () => [...boards.values()].some((entry) => entry.session === session && entry.active),
      toast,
      changed: () => {
        indexBoard({ session })
        changed()
      },
    })
    shared.set(location, session)
    return session
  }
  /** Creates a chat's board outside a render (it makes host editors and starts a read), then asks for a redraw. */
  function createBoard(sessionId, directory, server, viewer) {
    const key = entryKey({ sessionId, directory, server }, viewer)
    if (boards.has(key)) return boards.get(key)
    /** Every call for this board: its directory, on its own server when that is another one. */
    const at = (extra) => Object.assign({ directory }, server ? { server } : {}, extra || {})
    const entry = { active: true, sessionId, location: locationOf(directory, server), viewers: new Set(viewer ? [viewer] : []) }
    entry.session = sharedSession(sessionId, directory, server)
    entry.controller = createPanelController({
      session: entry.session,
      prefs,
      Menu,
      Dialog,
      toast,
      createEditor: (text) => ctx.CreateEditor(text),
      changed,
      // No clipboard in this window: the controller then says "The clipboard is not available here."
      copyText: typeof System.CopyText === "function" ? (text) => System.CopyText(text) : undefined,
      openCreate: (initial) => openCreate(key, initial),
      // Import and export read through this window's own server, so a board on another machine has neither.
      files: server ? undefined : boardFiles(sessionId, directory),
      defer: (run) => task.defer(run),
      // Puts the keyboard back on a card after it moves (contract Layout.Focus, since 1.7).
      focus: Layout && typeof Layout.Focus === "function" ? (key) => Layout.Focus(key) : undefined,
      diagnose: () => call("diagnose", { sessionID: sessionId }, at()),
      hooks: async request => JSON.parse((await call("hooks", { sessionID: sessionId, request: JSON.stringify(request) }, at())).result),
      // The server's agent names for @mentions; a failed read leaves the suggestions off.
      loadAgents: () => call("agents", { sessionID: sessionId }, at()).then((output) => (output && Array.isArray(output.agents) ? output.agents : [])),
      openExternal: typeof System.OpenExternal === "function" ? (url) => System.OpenExternal(url) : undefined,
      openChat: Tabs && typeof Tabs.Open === "function" ? openChat : undefined,
      startSession: (cardId) => startSession(key, cardId),
      openSyncSettings: () => Layout.OpenSettings(SETTINGS_PAGE),
      sessionTitle: (link) => {
        if (!Sessions || typeof Sessions.Get !== "function") return undefined
        const server = link.server === "sidecar" ? "local" : link.server
        const live = server ? Sessions.Get(link.sessionID, server) : Sessions.Get(link.sessionID)
        return live && live.title ? live.title : undefined
      },
      key,
    })
    boards.set(key, entry)
    while (boards.size > MAX_BOARDS) dropBoard(boards.keys().next().value)
    entry.session.start()
    // The header's sync control: the first status read; `syncChanged` events keep it current.
    call("syncStatus", { sessionID: sessionId }, at()).then(
      (output) => { if (!entry.session.disposed && output && output.status) entry.controller.actions.setSyncStatus(output.status) },
      () => entry.controller.actions.setSyncUnavailable(),
    )
    changed()
    return entry
  }

  // The server announces each saved board version; every board of this window checks it is its own project.
  // Without an event stream the panel still reconciles through its catch-up read.
  const events = Server.OnEvent(`rpc.${RPC_ID}.changed`)
  if (events && typeof events.Connect === "function") {
    events.Connect((event) => {
      for (const session of shared.values()) session.onEvent(event && event.data)
    })
  }
  // A linked chat renamed elsewhere: redraw the boards that link it, so the detail shows its live title.
  if (Sessions && Sessions.Changed && typeof Sessions.Changed.Connect === "function") {
    Sessions.Changed.Connect((changedSession) => {
      // A closed chat lets go of its boards (deferred: the host may still be updating its list).
      task.defer(() => dropClosed())
      const id = changedSession && changedSession.id
      if (!id) return
      for (const entry of boards.values()) {
        if (!entry.session.ready() || entry.session.error()) continue
        if (entry.session.board().cards.some((c) => (c.sessions || []).some((l) => l.sessionID === id))) entry.controller.actions.touch()
      }
    })
  }
  ctx.Disposing.Connect(() => {
    for (const session of shared.values()) session.dispose()
    shared.clear()
    boards.clear()
  })

  // A slot or request names its chat; the panel opens for that chat (legacy open(undefined, input.session)).
  const open = (sessionId) => (sessionId ? Layout.OpenPanel(PANEL, { sessionId }) : Layout.OpenPanel(PANEL))
  // A command's request belongs to the chat it was run from; only that chat's panel consumes it (panel.tsx 330-374).
  const routedSession = () => {
    const routed = Sessions.Routed()
    return routed && routed.id ? routed.id : ""
  }
  // `request` is shared by every window, so each request carries a nonce no other window or repeat can share.
  let asked = 0
  const nonce = () => {
    asked++
    const random = typeof System.RandomId === "function" ? System.RandomId() : String(Math.random()).slice(2)
    return `${Date.now()}-${asked}-${random}`
  }
  const ask = (kind, value, fromSession) => {
    const sessionId = fromSession || routedSession()
    // A request belongs to one chat. With no routed chat there is no board it could belong to (legacy matched the
    // session exactly, so such a request never ran); say so instead of leaving it for any panel.
    if (!sessionId) {
      toast.error("Open a chat first", "The board belongs to the project of the chat you run this from.")
      return
    }
    request.Set({ kind, value: typeof value === "string" ? value.trim() : "", sessionId, nonce: nonce() })
    open(fromSession)
  }
  const REQUESTS = { find: true, open: true, create: true }
  let consuming = false
  /** Runs a pending find, open or create request on the board of the chat it came from, once that board is ready. */
  function consumeRequest(entry, sessionId) {
    const pending = request.Get()
    if (consuming || !pending || !REQUESTS[pending.kind] || !pending.nonce) return
    if (!pending.sessionId || pending.sessionId !== sessionId) return
    if (!entry.session.ready() || entry.session.error()) return
    consuming = true
    task.defer(() => {
      consuming = false
      const current = request.Get()
      // The same request, for the same chat, on a board that is still ready: another chat's request that arrived
      // meanwhile is left for its own panel.
      if (!current || current.nonce !== pending.nonce || current.sessionId !== sessionId) return
      if (entry.session.disposed || !entry.session.ready() || entry.session.error()) return
      request.Set(null)
      if (current.kind === "find") entry.controller.actions.openFind()
      else if (current.kind === "create") entry.controller.actions.openCreate({ title: current.value })
      else entry.controller.actions.openRequested(current.value)
    })
  }

  // Quick find: one dialog for the window, opened with the board key of the panel that asked. Its field is made here,
  // in setup, as host editors must be.
  const findEditor = ctx.CreateEditor("")
  const finder = createFinder({ editor: findEditor, schedule: (seconds, run) => task.delay(seconds, run), changed })
  let findKey
  findEditor.KeyPressed.Connect((keyName) => {
    const entry = findKey && boards.get(findKey)
    if (entry) finder.step(entry.session.board(), keyName === "ArrowDown" ? 1 : keyName === "ArrowUp" ? -1 : 0)
  })
  ctx.AddDialog({
    id: "find",
    title: "Find card",
    size: "large",
    render: (v, props) => {
      findKey = props && props.data ? props.data.key : undefined
      const entry = findKey && boards.get(findKey)
      if (!entry) return ui.text("The board is not open.", { key: "find-missing", color: "text-weak" })
      return v.Memo("find", `${finder.version()}|${findEditor.Version()}|${entry.session.revision()}`, () =>
        findView(finder, entry.session.board(), (cardId) => {
          Dialog.Close()
          finder.reset()
          entry.controller.actions.open(cardId)
        }))
    },
    onDismiss: () => finder.reset(),
  })

  // New card: one dialog for the window, its fields made here in setup. `openCreate` fills a fresh form for the
  // panel's board and remembers that board's project, so a later project switch never receives the card.
  const creator = createCreator({
    editors: {
      title: ctx.CreateEditor(""),
      assignee: ctx.CreateEditor(""),
      due: ctx.CreateEditor(""),
      estimate: ctx.CreateEditor(""),
      description: ctx.CreateEditor(""),
    },
    changed,
  })
  function openCreate(key, initial) {
    const entry = boards.get(key)
    if (!entry || !entry.session.ready() || entry.session.error()) {
      toast.error("The board is still loading")
      return
    }
    creator.begin(key, entry.session.projectID(), entry.session.board(), initial)
    Dialog.Open("create", { key })
  }
  ctx.AddDialog({
    id: "create",
    title: "New card",
    size: "large",
    render: (v, props) => {
      const key = props && props.data ? props.data.key : creator.key()
      const entry = key && boards.get(key)
      if (!entry) return ui.text("The board is not open.", { key: "create-missing", color: "text-weak" })
      const editors = creator.editors
      const version = [
        creator.version(), editors.title.Version(), entry.session.revision(),
      ].join("|")
      return v.Memo("create", version, () =>
        createView(creator, entry.session.board(), {
          submit: () => {
            creator.submit(entry.session).then((created) => { if (created) Dialog.Close() })
          },
          cancel: () => Dialog.Close(),
        }))
    },
  })

  // A linked chat's server: "local" for this app's own server; empty means the window's current server. Legacy links
  // carry 2.5's "sidecar" for the app's own server.
  const linkServer = () => (typeof Server.IsLocal === "function" && Server.IsLocal() ? "local" : "")
  /** A board session's request scope: its directory, on its own server when that is another one. */
  const scopeOf = (session) => Object.assign({ directory: session.directory }, session.server ? { server: session.server } : {})
  function openChat(spec) {
    const server = spec.server === "sidecar" ? "local" : spec.server
    Tabs.Open(Object.assign({ sessionId: spec.sessionId, focus: true }, server ? { server } : {}))
  }

  // Start session: one dialog for the window, its prompt field made here. The server half creates the chat in the
  // calling chat's directory (`startSession`); this window links it to the card and opens it. With Swarm, another
  // node's listed project is the target instead: its own Kanban server half answers there (`targetChoices`,
  // `targetStart`, scoped by the call's location), and a node whose project has no Kanban gets a draft.
  const starter = createStarter({ editor: ctx.CreateEditor(""), changed, swarm })
  /** The board's own place: its server (the Swarm node key) and directory. */
  const placeOf = (session) => ({ server: session.server || ownServer(), directory: session.directory })
  const isOwn = (session, target) => !target || target.server === placeOf(session).server
  /** A target's request scope: the board's own as before, else its directory on its node's server. */
  const targetScope = (session, target) => (isOwn(session, target) ? scopeOf(session) : { directory: target.directory, server: target.server })
  function startSession(key, cardId) {
    const entry = boards.get(key)
    if (!entry || !entry.session.ready() || entry.session.error()) {
      toast.error("The board is still loading")
      return
    }
    const card = core.getCard(entry.session.board(), cardId)
    if (!card) return
    const session = entry.session
    starter.begin(key, card, (target) => (isOwn(session, target)
      ? call("sessionChoices", { sessionID: session.sessionId }, scopeOf(session))
      : call("targetChoices", {}, targetScope(session, target))), placeOf(session))
    Dialog.Open("start", { key })
  }
  /** Starts on the target: the board's own chat's startSession, or targetStart there, or a draft when it has no Kanban. */
  async function runStart(session, input, target) {
    if (isOwn(session, target)) return call("startSession", Object.assign({ sessionID: session.sessionId }, input), scopeOf(session))
    const remote = { title: input.title, text: input.text }
    if (input.goal) remote.goal = true
    if (input.agent) remote.agent = input.agent
    if (input.model) remote.model = input.model
    try {
      return await call("targetStart", remote, targetScope(session, target))
    } catch (error) {
      // 404: no Kanban server half answers in that project. Legacy opened a draft there when it could not create the chat.
      // A draft cannot carry a goal, so that start says so instead of quietly dropping it.
      if (error && error.status === 404 && input.goal) throw new Error("That project has no Kanban to start a goal with. Turn off Start with goal to open a draft.")
      if (!error || error.status !== 404 || !Layout || typeof Layout.OpenDraft !== "function") throw error
      Layout.OpenDraft({ serverKey: target.server, directory: target.directory, prompt: input.text })
      return { draft: true }
    }
  }
  // A newly launched goal can edit the card before the link is saved. Pin the source
  // before opening its tab: a shared panel may change callers or be disposed meanwhile.
  function linkStartedChat(session, card, chatServer) {
    const sessionID = session.sessionId
    const projectID = session.projectID()
    const scope = scopeOf(session)
    let pending
    async function save(link) {
      for (let attempt = 0; attempt <= 2; attempt++) {
        const current = await call("read", { sessionID, panel: true }, scope)
        if (current.projectID !== projectID || !current.doc) return false
        const decoded = core.decodeBoard(current.doc)
        const original = !decoded.error && core.getCard(decoded.board, card.id)
        if (!original) return false
        if (original.sessions.some(s => s.sessionID === link.sessionID && s.server === link.server)) {
          session.onEvent(current)
          return true
        }
        if (attempt === 2) return false
        const change = { kind: "linkSession", id: card.id, link }
        try {
          const saved = await call("mutate", {
            sessionID, panel: true, op: { version: current.version, actor: user, change },
          }, scope)
          session.onEvent({ projectID, version: saved.version })
          return true
        } catch {
          // Re-read before retrying: the server may have saved the link but lost the response.
        }
      }
    }
    return (id, target, retry) => {
      if (pending) return pending
      const link = { sessionID: id, server: chatServer(target), title: card.title, createdAt: new Date().toISOString() }
      pending = save(link).catch(() => false).then(ok => {
        pending = undefined
        if (retry) {
          if (ok) toast.success("Chat linked")
          else toast.error("Chat still not linked", "Check that the original card is available.")
        }
        return ok
      })
      return pending
    }
  }
  ctx.AddDialog({
    id: "start",
    title: "Start a session from this card",
    size: "large",
    render: (v, props) => {
      const key = props && props.data ? props.data.key : starter.key()
      const entry = key && boards.get(key)
      if (!entry || !starter.card()) return ui.text("The board is not open.", { key: "start-missing", color: "text-weak" })
      const session = entry.session
      // The Swarm reader's version: the node and project lists are drawn here too.
      return v.Memo("start", `${starter.version()}|${starter.editor.Version()}|${session.revision()}|${swarm.version()}`, () =>
        startView(starter, {
          pickModel: () => starter.pickModel(Dialog),
          cancel: () => Dialog.Close(),
          start: () => {
            const card = starter.card()
            let closed = false
            // The chat's server: the board's own as before, or the chosen node's key.
            const chatServer = (target) => (isOwn(session, target) ? session.server || linkServer() : target.server)
            starter.start(
              (input, target) => runStart(session, input, target),
              linkStartedChat(session, card, chatServer),
              (sessionID, target) => {
                // Swarm follows a chat started on another node, so its state shows on the card (legacy active.track).
                if (!isOwn(session, target)) swarm.track(target.server, sessionID, card.title)
                if (!Tabs || typeof Tabs.Open !== "function") return false
                openChat({ server: chatServer(target), sessionId: sessionID })
              },
              () => { closed = true; Dialog.Close() },
            ).then((spec) => {
              if (!spec) return
              if (!closed) Dialog.Close()
              toast.show(spec)
            }, (error) => toast.error("Could not start the session", errorText(error)))
          },
        }))
    },
  })
  ctx.AddPanel({
    id: PANEL,
    title: "Board",
    description: "This project's kanban board",
    icon: "task",
    width: 640,
    mobile: { title: "Board", order: 46, kind: "menu", icon: "task" },
    render: (v, props) => {
      const homeKey = boardKey(props)
      // The chat's own project, and what its panel shows now: its own board, another project's or a pin screen.
      const home = homeKey ? { key: homeKey, sessionId: props.sessionId, location: { server: ownServer(), directory: props.directory } } : undefined
      const shown = home ? projects.view(home) : undefined
      const env = (now) => ({
        prefs: prefs.get(), now, actor: user, swarm, projects, home, shown,
        /** All boards' summaries (the cross-window index), keyed as indexKey does. */
        index: { read: () => core.decodeIndex((index.Get() || {}).json), key: indexKey },
        openProjectMenu: (anchorKey) => Menu.OpenAsync({ anchorKey, label: "Project", items: projects.menuItems(home) }).then((id) => projects.pick(home, id)),
      })
      if (shown && shown.pinState) {
        return v.Memo("kanban", `pin|${homeKey}|${projects.version()}|${props.width}`, () =>
          renderPanel({ session: { ready: () => true } }, props, env(Date.now)))
      }
      // A command's request belongs to the chat's own project: every other board yields to it (panel.tsx 331-340).
      const pending = request.Get()
      if (shown && shown.override && pending && pending.sessionId === props.sessionId && REQUESTS[pending.kind]) {
        task.defer(() => projects.back(home))
      }
      const key = shown ? entryKey(shown.board, props.sessionId) : undefined
      const entry = key && boards.get(key)
      if (!entry) {
        if (key && !creating.has(key)) {
          creating.add(key)
          const target = shown.board
          const viewer = props.sessionId
          task.defer(() => {
            creating.delete(key)
            createBoard(target.sessionId, target.directory, target.server, viewer)
            dropClosed(viewer)
          })
        }
        return v.Memo("kanban", `pending|${key || ""}|${projects.version()}`, () =>
          renderPanel({ session: { ready: () => false } }, props, env(Date.now)))
      }
      // Most recently shown last, so the oldest board is the one dropped.
      boards.delete(key)
      boards.set(key, entry)
      // The project's shared session calls through the chat that shows it now.
      entry.session.use(entry.sessionId)
      if (!entry.viewers.has(props.sessionId)) {
        entry.viewers.add(props.sessionId)
        // A chat switch often follows a closed chat: let go of boards no open chat shows.
        const viewer = props.sessionId
        task.defer(() => dropClosed(viewer))
      }
      const wasActive = entry.active
      entry.active = props.active !== false
      // A panel shown again reads at once instead of waiting for the next catch-up.
      if (entry.active && !wasActive) task.defer(() => entry.session.refresh())
      // Only the chat's own board runs its requests; another project's board first switches back (above).
      if (!shown.override) consumeRequest(entry, props.sessionId)
      const now = Date.now()
      return v.Memo("kanban", `${panelVersion(entry, props, prefsStore.Version(), now)}|${projects.version()}|${index.Version()}|${shown.allBoards ? 1 : 0}`, () =>
        renderPanel(entry, props, env(() => now)))
    },
  })

  ctx.AddMenuItem({
    menu: "session.panel",
    id: "open",
    title: "Board",
    description: "This project's kanban board",
    order: 31,
    icon: "task",
    keybind: "opencode-kanban.open",
    run: () => open(),
  })

  ctx.AddCommand({
    id: "open",
    title: "Open board",
    description: "Open this project's kanban board",
    keywords: "kanban board cards tasks todo",
    group: "Board",
    section: "session",
    bind: OPEN_KEYBIND,
    run: () => open(),
  })

  ctx.AddCommand({
    id: "find",
    title: "Find card",
    description: "Search this project's board",
    keywords: "kanban board card search find",
    group: "Board",
    section: "session",
    bind: FIND_KEYBIND,
    run: () => ask("find"),
  })

  ctx.AddCommand({
    id: "card",
    title: "Add card…",
    description: "Add a card to this project's board",
    keywords: "kanban board card new task",
    group: "Board",
    section: "session",
    slash: { name: "card", arguments: true },
    // The typed title, else the composer's text, as legacy src/gui.tsx 151-154.
    run: (input) => {
      const typed = typeof input === "string" ? input.trim() : ""
      const composer = !typed && Composer && typeof Composer.Text === "function" ? String(Composer.Text() || "") : ""
      ask("create", typed || composer)
    },
  })

  ctx.AddCommand({
    id: "open-card",
    title: "Open card…",
    description: "Open a card by id or title",
    keywords: "kanban board card open id",
    group: "Board",
    section: "session",
    slash: { name: "card-open", arguments: true },
    run: (input) => ask("open", input),
  })

  // The header Board button with this project's open-card count (from the `index` store).
  ctx.AddSlot({
    id: "header",
    at: "session.header",
    order: 21,
    render: (v, props) => v.Memo("header", `${index.Version()}|${ownServer()}|${(props && props.directory) || ""}`, () => {
      const summary = props && props.directory ? core.decodeIndex((index.Get() || {}).json)[indexKey(props.directory)] : undefined
      const count = summary ? summary.open : 0
      const name = count ? `Board (${count} open)` : "Board"
      return ui.button({ key: "board", text: count ? String(count) : "", label: name, help: name, icon: "task", variant: "ghost-muted", size: "small", onPress: () => open(props && props.sessionId) })
    }),
  })

  // GitHub Sync settings (K6): one page per window. Its repository and branch fields are made here, in setup.
  const syncPage = createSyncPage({
    Sessions,
    rpc: (target) => (method, input) => call(method, input, Object.assign({ directory: target.directory }, target.server ? { server: target.server } : {})),
    Dialog,
    toast,
    editors: { repo: ctx.CreateEditor(""), branch: ctx.CreateEditor("") },
    changed,
    defer: (run) => task.defer(run),
    actor: user,
    // The `same machine` gate (plan Q6/K2): owner controls only for a server on this computer.
    isLocal: (target) => {
      if (Servers && typeof Servers.Endpoint === "function") {
        const endpoint = Servers.Endpoint(target.server || undefined)
        if (endpoint) return endpoint.sameMachine === true
      }
      return (!target.server || target.server === "local") && typeof Server.IsLocal === "function" && Server.IsLocal() === true
    },
  })
  const syncEvents = Server.OnEvent(`rpc.${RPC_ID}.syncChanged`)
  if (syncEvents && typeof syncEvents.Connect === "function") {
    syncEvents.Connect((event) => {
      const data = event && event.data
      syncPage.onSyncChanged(data)
      if (!data || !data.status) return
      for (const entry of boards.values()) {
        if (entry.session.projectID() === data.projectID) entry.controller.actions.setSyncStatus(data.status)
      }
    })
  }
  // The location menu's Add card… (gui.tsx 196-208): the create dialog for that chat, prefilled from the composer.
  ctx.AddSlot({
    id: "location-menu",
    at: "session.location.menu",
    render: (v, props) => ui.button({
      key: "add-card",
      text: "Add card…",
      icon: "task",
      variant: "ghost",
      onPress: () => {
        const composer = Composer && typeof Composer.Text === "function" ? String(Composer.Text() || "") : ""
        ask("create", composer, props && props.sessionId)
      },
    }),
  })

  require("./lib/sidebar-rows").sidebarRows(ctx, "opencode-kanban", () => Layout.TogglePanel(PANEL))
  ctx.AddSettingsPage({
    id: SETTINGS_PAGE,
    title: "Kanban GitHub Sync",
    icon: "github",
    entries: [
      { id: SETTINGS_PAGE, title: "GitHub Sync", keywords: "kanban board github private repository seed join disconnect" },
      { id: "kanban-sync-interval", title: "Check interval", keywords: "kanban github automatic sync pause resume" },
      { id: "kanban-hook-permissions", title: "Board hook permissions", keywords: "kanban hooks webhook agents destinations" },
    ],
    // K6: the page calls the chosen project's server (settingsAccess, settingsRead, sync*, ...); lib/sync-page.js.
    render: (v) => v.Memo("github-sync", syncPage.version(), () => syncPageView(syncPage)),
  })
})
