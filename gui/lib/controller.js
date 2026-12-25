// The board panel's state and actions for one chat: what the legacy panel and views kept in Solid signals
// (src/ui/panel.tsx, board.tsx, list.tsx, subtasks.tsx) and the actions the views call. Every board change goes
// through the session's `commit` (the server's `mutate`). Host services come in as arguments, so tests use fakes.
const core = require("./core")
const { viewOf } = require("./views")
const { dropMove, dropTarget, layoutBoard } = require("./board-layout")
const { createSettingsActions } = require("./settings-view")
const { hookController } = require("./hooks-view")
const { createDetail } = require("./detail")
const { errorText } = require("./rpc")

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`

/**
 * options:
 * - session: session.js createBoardSession.
 * - prefs: { get() -> Prefs, set(Prefs) } over the global `prefs` store.
 * - Menu, Dialog: the window's services (Menu.OpenAsync, Dialog.ConfirmAsync).
 * - toast: { show, success, error }.
 * - createEditor(text): ctx.CreateEditor.
 * - changed(): asks the window to redraw.
 * - copyText(text): System.CopyText, when the window has a clipboard.
 * - openCreate(initial): opens the window's New card dialog for this board (init.js).
 * - files: { save, pick, read } for the board file's export and import, or undefined (settings-view.js).
 * - defer(fn): runs fn after the current draw (task.defer); the detail reloads a changed card with it.
 * - loadAgents(): Promise<string[]>, the server's agent names for @mentions (the agents RPC method).
 * - openExternal(url), openChat({ server, sessionId }): System.OpenExternal and Tabs.Open, when present.
 * - startSession(cardId): opens the Start session dialog, when present.
 * - sessionTitle(link): a linked chat's live title (Sessions.Get), when present.
 * - openSyncSettings(): opens the GitHub Sync settings page (Layout.OpenSettings).
 * - diagnose(): Promise of the server's diagnose output for this chat (the error screen's Diagnose).
 * - key: this board's key, for the window's dialogs.
 */
function createPanelController(options) {
  const session = options.session
  const prefs = options.prefs
  const Menu = options.Menu
  const Dialog = options.Dialog
  const toast = options.toast
  const changed = options.changed || (() => {})
  // System.CopyText, or undefined when the window has no clipboard.
  const copyText = options.copyText
  // The board key the quick-find dialog is opened for (init.js boardKey).
  const key = options.key

  let revision = 0
  const bump = () => {
    revision++
    changed()
  }

  const state = {
    view: "board",
    screen: { kind: "main" },
    sync: { status: undefined, unavailable: false },
    filters: {},
    // The search field stands in for the views in a panel too narrow for both (toolbar.js).
    searching: false,
    bulk: false,
    selected: new Set(),
    adding: undefined,
    bulkColumn: undefined,
    bulkPriority: undefined,
    dragging: undefined,
    target: undefined,
    folds: new Set(),
    editing: undefined,
    search: options.createEditor(""),
    addTitle: options.createEditor(""),
    bulkAssignee: options.createEditor(""),
    edit: options.createEditor(""),
  }

  // Escape closes the inline add form and cancels an inline list edit; leaving a list edit commits it.
  state.addTitle.KeyPressed.Connect((key) => { if (key === "Escape") actions.cancelAdd() })
  state.search.KeyPressed.Connect((key) => { if (key === "Escape") actions.setSearching(false) })
  state.edit.KeyPressed.Connect((key) => { if (key === "Escape") actions.cancelEdit() })
  state.edit.FocusChanged.Connect((focused) => { if (!focused && state.editing) actions.commitEdit() })

  const board = () => session.board()
  /** The filters the views apply: the toolbar menu's choices and the search field's text. */
  const filters = () => Object.assign({}, state.filters, { query: state.search.Text() })

  let cached
  /** The drawn board for the current board, filters and swimlane. */
  function layout() {
    const p = prefs.get()
    const key = `${session.revision()}|${revision}|${state.search.Version()}|${p.swimlane}`
    if (!cached || cached.key !== key) {
      cached = { key, value: layoutBoard(board(), filters(), p.swimlane) }
      // Like the legacy board (board.tsx 97-101), the selection drops cards the board stops drawing, so a hidden card
      // is not selected again when it reappears. Nothing redraws: the count already shows only drawn cards.
      if (state.selected.size) {
        const drawn = new Set(cached.value.visible.map((card) => card.id))
        const kept = [...state.selected].filter((id) => drawn.has(id))
        if (kept.length !== state.selected.size) state.selected = new Set(kept)
      }
    }
    return cached.value
  }

  /** The selected cards the board still draws: bulk edit never changes a card it no longer shows. */
  function selection() {
    const drawn = new Set(layout().visible.map((card) => card.id))
    return [...state.selected].filter((id) => drawn.has(id))
  }

  const setPrefs = (update) => prefs.set(update(prefs.get()))

  function move(cardId, columnId, index) {
    const card = core.getCard(board(), cardId)
    const column = core.findColumn(board(), columnId)
    if (!card || !column) return Promise.resolve(undefined)
    const across = card.columnId !== columnId
    // The card is dimmed and says "Saving" while its edit is unconfirmed (legacy board.tsx 349-350, `saving`).
    return session.commit({ kind: "move", id: cardId, columnId, index }, { undo: across ? `Moved to ${column.name}` : "Card reordered" })
  }

  function step(cardId, direction) {
    const at = layout().drawn.get(cardId)
    const args = core.keyboardMove(board(), cardId, direction, at ? at.ids : undefined)
    if (args) return move(args.cardId, args.columnId, args.index)
    return Promise.resolve(undefined)
  }

  const toggleIn = (list, value) => (list.indexOf(value) >= 0 ? list.filter((v) => v !== value) : list.concat([value]))

  const actions = {
    setView(view) {
      const next = viewOf(view)
      // Bulk edit is drawn on the board only: it must not stay on where nobody can see or end it.
      if (next !== state.view && state.bulk) actions.setBulk(false)
      state.view = next
      bump()
    },
    open(cardId) {
      state.screen = { kind: "detail", cardId }
      detail.actions.open(cardId)
      bump()
    },
    back() {
      detail.actions.clearHistory()
      state.screen = { kind: "main" }
      bump()
    },
    retry: () => session.refresh(),

    // ── Inbox (src/ui/inbox.tsx) ──
    openInbox() {
      state.screen = { kind: "inbox" }
      bump()
    },
    markRead: (id) => session.commit({ kind: "markRead", id }, { quiet: true }),
    markAllRead: () => session.commit({ kind: "markAllRead" }, { success: "All marked read" }),
    /** A row press: mark it read (quietly) and open its card. */
    openNotification(id, cardId) {
      const notification = board().notifications.find((n) => n.id === id)
      if (notification && !notification.readAt) session.commit({ kind: "markRead", id }, { quiet: true })
      actions.open(cardId)
    },

    // ── Quick find (src/ui/quickfind.tsx): a dialog registered in init.js ──
    openFind() {
      if (key) Dialog.Open("find", { key })
    },
    // ── New card (src/ui/create.tsx): a dialog registered in init.js ──
    /** initial: { title, columnId, parentId } from a request or a caller. */
    openCreate(initial) {
      if (options.openCreate) options.openCreate(initial)
    },

    // ── Copy (src/ui/copy-card.ts): no dialog; a toast reports the result ──
    copy(value, done) {
      if (!value) {
        toast.error("Nothing to copy")
        return false
      }
      if (typeof copyText !== "function") {
        toast.error("Could not copy", "The clipboard is not available here.")
        return false
      }
      try {
        copyText(value)
      } catch (error) {
        toast.error("Could not copy", "The clipboard refused the text.")
        return false
      }
      toast.success(done)
      return true
    },
    copyCardId(cardId) {
      const card = core.getCard(board(), cardId)
      return actions.copy(card ? card.id : "", "Card ID copied")
    },
    /** The card-only goal: the text "Start with goal" sends for this card when the prompt is empty. */
    copyGoal(cardId) {
      const card = core.getCard(board(), cardId)
      return actions.copy(card ? core.cardGoal(card) : "", "Goal copied")
    },

    /** An "open" command request (panel.tsx 350-371): a card picker when no value is given. */
    async openRequested(value) {
      let query = value
      if (!query) {
        const cards = board().cards
        if (!cards.length) return undefined
        let picked
        try {
          picked = await Dialog.SelectAsync({
            title: "Open card",
            placeholder: "Card title",
            options: cards.map((card) => {
              const column = core.findColumn(board(), card.columnId)
              return { value: card.id, label: card.title, description: column ? column.name : "" }
            }),
          })
        } catch (error) {
          toast.error("Could not open a card", error && error.message ? error.message : String(error))
          return undefined
        }
        // As legacy (panel.tsx 365): a board that went away while the picker was open opens nothing.
        if (!picked || session.disposed) return undefined
        query = String(picked)
      }
      const card = core.findCard(board(), query)
      if (card) actions.open(card.id)
      else toast.error("That card is not in this project's board", value)
      return card
    },

    // ── Toolbar ──
    setSwimlane(value) {
      setPrefs((p) => Object.assign({}, p, { swimlane: value }))
    },
    /** Closing the search also clears it: a hidden search must not go on filtering the board. */
    setSearching(on) {
      state.searching = !!on
      if (on) state.search.Focus()
      else state.search.SetText("")
      bump()
    },
    /** View options: what the board shows, not which cards. */
    viewMenu() {
      const p = prefs.get()
      return [
        { kind: "group", title: "Group by" },
        ...Object.keys(core.SWIMLANE_LABEL).map((value) => ({ id: `lane:${value}`, title: core.SWIMLANE_LABEL[value], checked: p.swimlane === value })),
        { kind: "separator" },
        { id: "density", title: "Compact cards", checked: p.density === "compact" },
        { id: "bulk", title: "Bulk edit", checked: state.bulk },
      ]
    },
    async openViewMenu(anchorKey) {
      const picked = await Menu.OpenAsync({ anchorKey, label: "View options", align: "end", items: actions.viewMenu() })
      if (picked === "density") actions.toggleDensity()
      else if (picked === "bulk") actions.setBulk(!state.bulk)
      else if (picked && picked.indexOf("lane:") === 0) actions.setSwimlane(picked.slice(5))
    },
    /** The header's More menu. `board`: this chat shows one board, so its hooks apply. */
    async openMoreMenu(anchorKey, board) {
      const picked = await Menu.OpenAsync({ anchorKey, label: "More", align: "end", items: [
        { id: "find", title: "Find card", icon: "magnifying-glass", keybind: "opencode-kanban.find" },
        board ? { id: "hooks", title: "Hooks", icon: "branch-out" } : null,
        { id: "settings", title: "Board settings", icon: "settings-gear" },
      ].filter(Boolean) })
      if (picked === "find") actions.openFind()
      else if (picked === "hooks") actions.openHooks()
      else if (picked === "settings") actions.openSettings()
    },
    toggleDensity() {
      setPrefs((p) => Object.assign({}, p, { density: p.density === "compact" ? "rich" : "compact" }))
    },
    setBulk(on) {
      state.bulk = !!on
      state.selected = new Set()
      state.bulkColumn = undefined
      state.bulkPriority = undefined
      state.bulkAssignee.SetText("")
      bump()
    },
    sort(key) {
      setPrefs((p) => Object.assign({}, p, { sortKey: key, sortDir: p.sortKey === key && p.sortDir === "asc" ? "desc" : "asc" }))
    },
    filterCount() {
      const f = state.filters
      return (f.priorities || []).length + (f.types || []).length + (f.assignees || []).length
    },
    /** The legacy Filter menu (panel.tsx `filterItems`), with check marks instead of a ✓ prefix. */
    filterMenu() {
      const f = state.filters
      const p = prefs.get()
      const has = (list, value) => (list || []).indexOf(value) >= 0
      const items = []
      if (state.view === "board" && p.swimlane !== "epic") {
        items.push({ id: "subtasks", title: "Show subtasks", checked: p.subtasks }, { kind: "separator" })
      }
      items.push({ kind: "group", title: "Priority" })
      for (const value of core.PRIORITIES) items.push({ id: `priority:${value}`, title: core.PRIORITY_LABEL[value], checked: has(f.priorities, value) })
      items.push({ kind: "group", title: "Type" })
      for (const value of core.ISSUE_TYPES) items.push({ id: `type:${value}`, title: core.ISSUE_TYPE_LABEL[value], checked: has(f.types, value) })
      items.push({ kind: "group", title: "Assignee" })
      for (const value of core.assignees(board()).concat([""])) {
        items.push({ id: `assignee:${value}`, title: value || "Unassigned", checked: has(f.assignees, value) })
      }
      items.push({ kind: "separator" }, { id: "clear", title: "Clear filters", enabled: actions.filterCount() > 0 })
      return items
    },
    pickFilter(id) {
      if (!id) return
      if (id === "subtasks") {
        setPrefs((p) => Object.assign({}, p, { subtasks: !p.subtasks }))
        return
      }
      if (id === "clear") {
        state.filters = {}
        bump()
        return
      }
      const split = id.indexOf(":")
      const group = id.slice(0, split)
      const value = id.slice(split + 1)
      const field = { priority: "priorities", type: "types", assignee: "assignees" }[group]
      if (!field) return
      state.filters = Object.assign({}, state.filters, { [field]: toggleIn(state.filters[field] || [], value) })
      bump()
    },
    async openFilterMenu(anchorKey) {
      const picked = await Menu.OpenAsync({ anchorKey, label: "Filter", align: "end", items: actions.filterMenu() })
      actions.pickFilter(picked)
    },

    // ── Cards ──
    move,
    step,
    toggleSelect(id) {
      const next = new Set(state.selected)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      state.selected = next
      bump()
    },
    clearSelection() {
      state.selected = new Set()
      bump()
    },
    /** Enter opens; Alt+Arrow moves within the column (up, down) or to the neighbouring column's end. */
    cardKey(cardId, keyName) {
      if (keyName === "Enter") {
        actions.open(cardId)
        return Promise.resolve(undefined)
      }
      const direction = { "alt+ArrowUp": "up", "alt+ArrowDown": "down", "alt+ArrowLeft": "left", "alt+ArrowRight": "right" }[keyName]
      if (!direction) return Promise.resolve(undefined)
      // The keyboard stays on the moved card in its new place (legacy board.tsx 233).
      return step(cardId, direction).then((saved) => {
        if (saved && options.focus) (options.defer || ((run) => run()))(() => options.focus(`card:${cardId}`))
        return saved
      })
    },
    /** The card menu (board.tsx `cardMenu`). */
    cardMenu(cardId) {
      const b = board()
      const card = core.getCard(b, cardId)
      if (!card) return []
      const at = layout().drawn.get(cardId)
      return [
        { id: "open", title: "Open", icon: "square-arrow-top-right" },
        {
          id: "move-to",
          title: "Move to",
          children: b.columns.filter((column) => column.id !== card.columnId).map((column) => ({ id: `move:${column.id}`, title: column.name })),
        },
        { kind: "separator" },
        { id: "up", title: "Move up", icon: "arrow-up", keys: "alt+ArrowUp", enabled: !!at && at.index > 0 },
        { id: "down", title: "Move down", icon: "chevron-down", keys: "alt+ArrowDown", enabled: !!at && at.index < at.ids.length - 1 },
        { kind: "separator" },
        // Start session (src/ui/session-link.tsx) and the copy entries (src/ui/copy-card.ts).
        actions.canStartSession() ? { id: "start-session", title: "Start session", icon: "bubble-5" } : null,
        { id: "copy-id", title: "Copy card ID", icon: "copy" },
        { id: "copy-goal", title: "Copy goal", icon: "copy" },
        { kind: "separator" },
        { id: "delete", title: "Delete", icon: "trash", danger: true },
      ].filter(Boolean)
    },
    pickCardMenu(cardId, id) {
      const card = core.getCard(board(), cardId)
      if (!card || !id) return Promise.resolve(undefined)
      if (id === "open") {
        actions.open(cardId)
        return Promise.resolve(undefined)
      }
      if (id === "up" || id === "down") return step(cardId, id)
      if (id === "delete") return actions.confirmDelete(cardId)
      if (id === "copy-id") return Promise.resolve(actions.copyCardId(cardId))
      if (id === "copy-goal") return Promise.resolve(actions.copyGoal(cardId))
      if (id === "start-session") return Promise.resolve(actions.startSession(cardId))
      if (id.indexOf("move:") === 0) {
        const columnId = id.slice(5)
        return move(cardId, columnId, core.columnCards(board(), columnId).length)
      }
      return Promise.resolve(undefined)
    },
    async openCardMenu(cardId, anchorKey) {
      const card = core.getCard(board(), cardId)
      if (!card) return undefined
      const picked = await Menu.OpenAsync({ anchorKey, label: `Actions for ${card.title}`, items: actions.cardMenu(cardId) })
      return actions.pickCardMenu(cardId, picked)
    },
    /** board.tsx `confirmDelete`: a danger confirmation naming the card, then delete with an Undo toast. */
    async confirmDelete(cardId) {
      const card = core.getCard(board(), cardId)
      if (!card) return undefined
      const ok = await Dialog.ConfirmAsync({
        title: "Delete card?",
        body: `“${card.title}” will be removed with its comments, links and activity.`,
        confirmLabel: "Delete",
        destructive: true,
      })
      if (!ok) return undefined
      return session.commit({ kind: "delete", id: cardId }, { undo: "Card deleted" })
    },

    // ── Drag and drop (ui.dragItem / ui.dropZone) ──
    dragStart(cardId) {
      state.dragging = cardId
      state.target = undefined
      bump()
    },
    dragOver(laneKey, columnId, targetId, placement, data) {
      const cardId = data || state.dragging
      if (!cardId) return
      const next = dropTarget(layout(), cardId, laneKey, columnId, targetId, placement)
      const same = (a, b) => (!a && !b) || (a && b && a.lane === b.lane && a.columnId === b.columnId && a.index === b.index)
      if (same(state.target, next)) return
      state.target = next
      bump()
    },
    dragEnd() {
      if (!state.dragging && !state.target) return
      state.dragging = undefined
      state.target = undefined
      bump()
    },
    drop(data, laneKey, columnId, targetId, placement) {
      const cardId = data || state.dragging
      state.dragging = undefined
      state.target = undefined
      bump()
      if (!cardId || state.bulk) return Promise.resolve(undefined)
      const args = dropMove(board(), layout(), cardId, dropTarget(layout(), cardId, laneKey, columnId, targetId, placement))
      return args ? move(args.cardId, args.columnId, args.index) : Promise.resolve(undefined)
    },

    // ── Inline add (board.tsx `addInline`) ──
    startAdd(laneKey, columnId) {
      state.adding = `${laneKey}\n${columnId}`
      state.addTitle.SetText("")
      state.addTitle.Focus()
      bump()
    },
    cancelAdd() {
      if (state.adding === undefined) return
      state.adding = undefined
      bump()
    },
    async submitAdd(columnId) {
      const title = state.addTitle.Text().trim()
      if (!title) return undefined
      const saved = await session.commit({ kind: "create", input: { title, columnId } }, { success: "Card added" })
      if (saved && state.addTitle.Text().trim() === title) state.addTitle.SetText("")
      return saved
    },

    // ── Bulk edit (board.tsx `applyBulk`) ──
    selection,
    setBulkColumn(value) {
      state.bulkColumn = value || undefined
      bump()
    },
    setBulkPriority(value) {
      state.bulkPriority = value || undefined
      bump()
    },
    async applyBulk() {
      const ids = selection()
      if (!ids.length) return undefined
      const column = state.bulkColumn
      const priority = state.bulkPriority
      const assignee = state.bulkAssignee.Text().trim()
      if (!column && !priority && !assignee) {
        toast.error("Choose a column, priority or assignee to apply")
        return undefined
      }
      const change = { kind: "bulk", ids }
      if (column) change.columnId = column
      if (priority) change.priority = priority
      if (assignee) change.assignee = assignee
      const saved = await session.commit(change, { undo: `Updated ${plural(ids.length, "card")}` })
      if (saved) {
        state.selected = new Set()
        state.bulkColumn = undefined
        state.bulkPriority = undefined
        state.bulkAssignee.SetText("")
        bump()
      }
      return saved
    },

    // ── Subtask folds (subtasks.tsx): both folds start open on the board ──
    flipFold(key) {
      const next = new Set(state.folds)
      if (!next.delete(key)) next.add(key)
      state.folds = next
      bump()
    },

    // ── List view inline edits (list.tsx) ──
    editCell(cardId, key) {
      const card = core.getCard(board(), cardId)
      if (!card) return
      state.editing = { id: cardId, key }
      state.edit.SetText(card[key] || "")
      state.edit.Focus()
      bump()
    },
    commitEdit() {
      const editing = state.editing
      if (!editing) return Promise.resolve(undefined)
      state.editing = undefined
      bump()
      const card = core.getCard(board(), editing.id)
      const next = state.edit.Text().trim()
      if (!card || card[editing.key] === next) return Promise.resolve(undefined)
      return session.commit({ kind: "update", id: card.id, patch: { [editing.key]: next } }, { success: "Saved" })
    },
    cancelEdit() {
      if (!state.editing) return
      state.editing = undefined
      bump()
    },
    setPriority(cardId, priority) {
      const card = core.getCard(board(), cardId)
      if (!card || !priority || card.priority === priority) return Promise.resolve(undefined)
      return session.commit({ kind: "update", id: cardId, patch: { priority } }, { success: "Saved" })
    },
    async openPriorityMenu(cardId, anchorKey) {
      const card = core.getCard(board(), cardId)
      if (!card) return undefined
      const picked = await Menu.OpenAsync({
        anchorKey,
        label: `Priority of ${card.title}`,
        items: core.PRIORITIES.map((value) => ({ id: value, title: core.PRIORITY_LABEL[value], checked: card.priority === value })),
      })
      return actions.setPriority(cardId, picked)
    },
  }

  // Board settings (src/ui/settings.tsx): its form fields are made here, with the controller, never while drawing.
  const hooks = hookController(options, state, bump)
  actions.openHooks = hooks.open
  const settings = createSettingsActions({
    session,
    Dialog,
    toast,
    files: options.files,
    createEditor: options.createEditor,
    bump,
  })
  Object.assign(actions, settings.actions, {
    openSettings() {
      state.screen = { kind: "settings" }
      bump()
    },
  })

  // The card detail (src/ui/detail.tsx): its fields are made here, with the controller, never while drawing.
  const detail = createDetail({
    session,
    Dialog,
    toast,
    createEditor: options.createEditor,
    defer: options.defer,
    bump,
    loadAgents: options.loadAgents,
    openCard: (cardId) => actions.open(cardId),
    back: () => actions.back(),
  })
  Object.assign(actions, {
    /** The detail header's card actions (detail.tsx 245-253): Start session, the copy items, then Delete. */
    async openDetailMenu(cardId, anchorKey) {
      const card = core.getCard(board(), cardId)
      if (!card) return undefined
      const items = []
      if (actions.canStartSession()) items.push({ id: "start-session", title: "Start session", icon: "bubble-5" })
      items.push(
        { id: "copy-id", title: "Copy card ID", icon: "copy" },
        { id: "copy-goal", title: "Copy goal", icon: "copy" },
        { kind: "separator" },
        { id: "delete", title: "Delete", icon: "trash", danger: true },
      )
      const picked = await Menu.OpenAsync({ anchorKey, label: `Actions for ${card.title}`, items })
      if (picked === "start-session") return actions.startSession(cardId)
      if (picked === "copy-id") return actions.copyCardId(cardId)
      if (picked === "copy-goal") return actions.copyGoal(cardId)
      if (picked === "delete") {
        const deleted = await actions.confirmDelete(cardId)
        if (deleted) actions.back()
        return deleted
      }
      return undefined
    },
    /** A subtask's status select in the detail: move it with Undo (subtasks.tsx `full`). */
    moveSubtask(cardId, columnId) {
      const card = core.getCard(board(), cardId)
      if (!card || !columnId || card.columnId === columnId) return Promise.resolve(undefined)
      return session.commit({ kind: "move", id: cardId, columnId }, { undo: "Subtask moved" })
    },
    openExternal(url) {
      if (options.openExternal) options.openExternal(url)
    },
    /** A linked chat's Open chat: its tab, focused (session-link.tsx `openLinkedChat`). */
    /** A linked chat's live title from the host's sessions (detail.tsx 725), else the title stored with the link. */
    chatTitle(link) {
      const live = options.sessionTitle ? options.sessionTitle(link) : undefined
      return live || link.title || link.sessionID
    },
    /** Redraws after something drawn from outside the board changed (a linked chat's title). */
    touch: () => bump(),

    // ── The header's GitHub Sync control (github-sync.tsx `GitHubSyncControl`) ──
    /** This board's sync status: the first `syncStatus` read, then `syncChanged` events. */
    setSyncStatus(status) {
      if (!status) return
      state.sync = { status, unavailable: false }
      bump()
    },
    setSyncUnavailable() {
      state.sync = { status: undefined, unavailable: true }
      bump()
    },
    openSyncSettings() {
      if (options.openSyncSettings) options.openSyncSettings()
    },
    openLinkedChat(link) {
      if (options.openChat) options.openChat({ server: link.server, sessionId: link.sessionID })
    },
    // ── The error screen (panel.tsx 426-471, 671-693) ──
    /** The server's read-only diagnostic in an alert (controller.ts `diagnose`). */
    async diagnose() {
      if (!options.diagnose) return undefined
      let body
      try {
        const report = await options.diagnose()
        body = report && typeof report.report === "string" ? report.report : "The server returned no report."
      } catch (error) {
        body = `Diagnostic unavailable: ${errorText(error)}`
      }
      if (session.disposed) return undefined
      await Dialog.AlertAsync({ title: "Kanban diagnostic", body })
      return body
    },
    /** Saves the unreadable document as it is; without a downloads folder, copies it (panel.tsx `exportRaw`). */
    async exportRaw() {
      const raw = session.raw()
      if (!raw) return undefined
      const files = options.files
      if (files) {
        try {
          const result = await files.save("kanban-board.json", raw)
          if (result && !result.error) {
            toast.success("Board exported")
            return result
          }
        } catch (error) {
          // Fall back to the clipboard below.
        }
      }
      try {
        if (!copyText) throw new Error("no clipboard")
        copyText(raw)
        toast.success("Copied the raw board")
        return true
      } catch (error) {
        toast.error("Could not export the board")
        return undefined
      }
    },
    /**
     * Replaces the unreadable board with an empty one after a destructive confirmation bound to the board on screen
     * now: a different document, version or board while it is open refuses (panel.tsx `resetBoard`).
     */
    async resetBoard() {
      if (session.disposed || !session.raw()) return undefined
      const target = { projectID: session.projectID(), version: session.version(), raw: session.raw() }
      const isStale = () => session.disposed || session.projectID() !== target.projectID ||
        session.version() !== target.version || session.raw() !== target.raw
      const label = core.projectName(session.directory) || "this project"
      const ok = await Dialog.ConfirmAsync({
        title: "Replace the unreadable board?",
        body: `Export it first: this starts an empty board for ${label}.`,
        confirmLabel: "Replace",
        destructive: true,
      })
      if (!ok) return undefined
      if (isStale()) {
        toast.error("Board was not reset", "The board changed while confirmation was open, so nothing was replaced.")
        return undefined
      }
      return session.commit({ kind: "reset" }, { success: "Empty board started", canCommit: () => !isStale() })
    },

    // Start session (the window's `start` dialog); without it the button and menu items are not shown.
    canStartSession: () => typeof options.startSession === "function",
    startSession(cardId) {
      if (options.startSession) return options.startSession(cardId)
      return undefined
    },
  })

  return {
    state,
    settings: settings.state,
    hooks,
    detail,
    actions,
    filters,
    layout,
    /** Changes whenever what the panel draws from this state changes; part of the panel's memo version. */
    version: () => `${revision}.${state.search.Version()}.${settings.state.newColumn.Version()}.${settings.state.fieldName.Version()}.${detail.version()}.${hooks.version()}`,
  }
}

module.exports = { createPanelController }
