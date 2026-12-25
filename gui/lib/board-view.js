// The board view (port of src/ui/board.tsx): swimlanes of columns, cards with their metadata and subtasks, drag and
// drop through ui.dragItem / ui.dropZone, Alt+Arrow moves, the card menu, the inline add form and bulk edit.
// It only draws: every change goes through the panel controller's actions.
const ui = require("@opencode/ui")
const core = require("./core")
const { PIE_TONE, PRIORITY_TONE, avatar, columnTone, dot, emptyState, label, metaItem } = require("./theme")
const { subtaskList } = require("./subtasks")

/** The drag group every card and drop zone shares, so a card drops only on the board. */
const DRAG_GROUP = "opencode-kanban.card"
const CARD_KEYS = ["Enter", "alt+ArrowUp", "alt+ArrowDown", "alt+ArrowLeft", "alt+ArrowRight"]

function cardAriaLabel(card, bulk, selected) {
  const tail = bulk ? (selected ? " Selected." : " Not selected.") : ""
  return `${card.title}. ${core.PRIORITY_LABEL[card.priority]}. ${core.ISSUE_TYPE_LABEL[card.issueType]}.${tail}`
}

/** The rich metadata row (board.tsx 386-460). */
function metaRow(m, card, meta, subtasks, total) {
  const board = m.board
  const items = []
  if (card.priority !== "none") {
    items.push(ui.row({ key: "priority", gap: 4, align: "center" }, [
      dot(PRIORITY_TONE[card.priority]),
      label(core.PRIORITY_LABEL[card.priority], "meta", { color: "text-base" }),
    ]))
  }
  items.push(label(core.ISSUE_TYPE_LABEL[card.issueType], "meta", { key: "type", color: "text-base" }))
  if (card.dueDate) {
    const overdue = core.isOverdue(card.dueDate) && !card.completedAt
    items.push(label(`${overdue ? "Overdue" : "Due"} ${core.shortDate(card.dueDate)}`, "meta", { key: "due", color: overdue ? "status-danger" : "text-base" }))
  }
  const estimate = card.estimateMinutes || 0
  if (estimate > 0) {
    const pie = core.timePie(estimate, card.spentMinutes)
    items.push(ui.progressCircle({
      key: "time",
      percentage: Math.round(pie.pct * 100),
      size: 18,
      strokeWidth: 4,
      progress: PIE_TONE[pie.tone],
      label: `${card.spentMinutes} minutes spent, ${card.estimateMinutes} minutes estimated`,
    }))
  }
  if (meta.comments) items.push(metaItem("comments", "speech-bubble", meta.comments, `${meta.comments} comments`))
  if (meta.links) items.push(metaItem("links", "link", meta.links, `${meta.links} links`))
  if (meta.children && !subtasks.length) items.push(subtaskCount(board, total))
  if (card.sessions.length) items.push(metaItem("sessions", "bubble-5", card.sessions.length, `${card.sessions.length} linked sessions`))
  items.push(ui.spacer({ key: "gap" }))
  if (card.assignee) items.push(avatar(card.assignee, "assignee"))
  return ui.row({ key: "meta", gap: 10, wrap: true, align: "center" }, items)
}

/** Swarm session states (legacy src/ui/swarm.tsx `status`): label and dot tone. */
const SESSION_STATE = {
  running: ["Running", "status-info"], idle: ["Idle", "text-weaker"], "needs-input": ["Needs input", "status-warning"],
  offline: ["Offline", "text-weaker"], unknown: ["Unknown", "text-weaker"], error: ["Error", "status-danger"],
}
/** This computer's own server: legacy never showed a state for it (2.5 "sidecar"; 2.6 "local" or the window's ""). */
const OWN_SERVER = new Set(["", "local", "sidecar"])

/**
 * The state of each chat linked on another machine, while Swarm's contract is in use (legacy board.tsx 471,
 * swarm.tsx `LinkedStatuses`). Each draw asks Swarm to follow the chat; Swarm keeps one follow per chat.
 */
function linkedStatuses(m, card) {
  const swarm = m.swarm
  if (!swarm || !swarm.active()) return null
  const links = (card.sessions || []).filter((link) => link.server && !OWN_SERVER.has(link.server))
  if (!links.length) return null
  return ui.row({ key: "session-states", gap: 10, wrap: true, align: "center" }, links.map((link) => {
    swarm.track(link.server, link.sessionID, link.title)
    const state = swarm.sessionState(link.server, link.sessionID)
    const [text, tone] = SESSION_STATE[state] || SESSION_STATE.unknown
    const name = `${link.title || "Linked session"}: ${text}`
    return ui.row({ key: `session-state:${link.server}:${link.sessionID}`, gap: 4, align: "center", label: name, help: name }, [
      dot(tone),
      label(text, "meta", { color: "text-base" }),
    ])
  }))
}

function subtaskCount(board, total) {
  const done = total.filter((row) => core.isDoneColumn(board, row.card.columnId)).length
  return metaItem("subtask-count", "bullet-list", `${done}/${total.length} done`, `${done} of ${total.length} subtasks done`)
}

function cardNode(m, card, lane, column, below, tallies) {
  const { state, actions, prefs } = m
  const compact = prefs.density === "compact"
  const bulk = state.bulk
  const selected = state.selected.has(card.id)
  const meta = core.counts(m.board, card.id, tallies)
  if (m.board.commentCounts) meta.comments = m.board.commentCounts.get(card.id) || 0
  // The epic swimlane draws subtasks as cards, so it does not list them again.
  const subtasks = prefs.subtasks && prefs.swimlane !== "epic" ? core.descendants(m.board, card.id, below) : []
  const total = meta.children ? core.descendants(m.board, card.id, below) : []
  const menuKey = `menu:${card.id}`

  // A frame, not ui.col: in contract 1.22 only ui.frame takes `keys`/`onKey`, and 2.6.4 stops drawing the whole panel
  // on an unknown prop ("unknown prop `keys`", seen live 2026-12-19). direction "col" lays out as ui.col did.
  const body = ui.frame({
    key: `card:${card.id}`,
    direction: "col",
    gap: 6,
    px: compact ? 8 : 10,
    py: compact ? 6 : 8,
    fill: "surface-2",
    hover: "surface-hover",
    radius: 6,
    border: selected ? "border-focus" : "border-weak",
    borderWidth: selected ? 1 : 0.5,
    // Dimmed while dragged, and a little while its move is saved (legacy theme.tsx 66, board.tsx 349-350).
    opacity: state.dragging === card.id ? 0.4 : m.saving && m.saving(card.id) ? 0.72 : 1,
    focusable: true,
    role: "button",
    label: `${cardAriaLabel(card, bulk, selected)}${m.saving && m.saving(card.id) ? " Saving." : ""}`,
    keys: CARD_KEYS,
    onKey: (event) => actions.cardKey(card.id, event && event.keyName),
    onPress: () => (bulk ? actions.toggleSelect(card.id) : actions.open(card.id)),
  }, [
    ui.row({ key: "head", gap: 6, align: "start" }, [
      bulk
        ? ui.checkbox({ key: `select:${card.id}`, text: "", label: `Select task ${card.title}`, checked: selected, onChange: () => actions.toggleSelect(card.id) })
        : null,
      // Legacy board.tsx: the title is near-white (#e8e8e8); on 2.6.4 that is text-strong (text-base draws grey).
      ui.box({ key: "title", grow: 1, minW: 0 }, [label(card.title, "title", { color: "text-strong", wrap: true, shrink: true })]),
      bulk
        ? null
        // Legacy pulled the menu button into the title line (margin-top -3px, margin-right -4px), so a card is one
        // text line plus its meta row; without it the button's height pushes the meta row down.
        : ui.box({ key: "menu-box", mt: -4, mb: -4, mr: -4 }, [ui.iconButton({
          key: menuKey,
          icon: "outline-dots",
          label: `Actions for ${card.title}`, help: `Actions for ${card.title}`,
          size: "small",
          variant: "ghost-muted",
          menuTrigger: true,
          onPress: () => actions.openCardMenu(card.id, menuKey),
        })]),
    ]),
    compact ? null : metaRow(m, card, meta, subtasks, total),
    compact && meta.children && !subtasks.length ? subtaskCount(m.board, total) : null,
    linkedStatuses(m, card),
    subtasks.length ? subtaskList(m, card, subtasks) : null,
  ])

  return ui.dropZone({
    key: `drop:${lane.key}:${card.id}`,
    group: DRAG_GROUP,
    label: `Drop on ${card.title}`,
    disabled: bulk,
    onDragOver: (event) => actions.dragOver(lane.key, column.id, card.id, event && event.placement, event && event.data),
    onDrop: (event) => actions.drop(event && event.data, lane.key, column.id, card.id, event && event.placement),
  }, [
    ui.dragItem({
      key: `drag:${card.id}`,
      group: DRAG_GROUP,
      data: card.id,
      disabled: bulk,
      label: `Move ${card.title}`,
      onDragStart: () => actions.dragStart(card.id),
      onDragEnd: () => actions.dragEnd(),
    }, [body]),
  ])
}

const indicator = (key) => ui.box({ key, h: 2, radius: 1, fill: "border-focus" })

function columnNode(m, lane, column, laneIndex, counted, below, tallies) {
  const { state, actions, prefs, board, layout } = m
  const cards = layout.cardsIn(lane.key, column.id)
  const wip = core.wipState(board, column.id, counted)
  const columnIndex = board.columns.indexOf(column)
  const addKey = `${lane.key}\n${column.id}`
  const adding = state.adding === addKey
  const target = state.target && state.target.lane === lane.key && state.target.columnId === column.id ? state.target.index : undefined
  const others = cards.filter((card) => card.id !== state.dragging)
  const showHeader = m.mode.stackBoard || prefs.swimlane === "none" || laneIndex === 0
  const kind = prefs.swimlane === "epic" ? "card" : "top-level card"
  const groupLabel = `${column.name}${lane.label ? `, ${lane.label}` : ""}, ${cards.length} ${kind}${cards.length === 1 ? "" : "s"} shown, ` +
    `${wip.count} card${wip.count === 1 ? "" : "s"} counted in this column`

  // Stacked columns put an empty column on one line: its name, why nothing shows, the count and the add button.
  const empty = !cards.length && target === undefined && !adding
  const f = m.filters
  const filtered = (f.query && f.query.trim()) || (f.priorities || []).length || (f.types || []).length || (f.assignees || []).length
  // Only explain nesting when the whole column would otherwise show every top-level card.
  const nested = !filtered && prefs.swimlane === "none" && prefs.subtasks && wip.count > 0
  const inline = empty && m.mode.stackBoard

  const children = []
  if (showHeader) {
    const wipText = wip.limit ? `${wip.count}/${wip.limit}` : String(wip.count)
    const wipLabel = wip.limit ? `${wip.count} of ${wip.limit} cards${wip.over ? ", over the WIP limit" : ""}` : `${wip.count} cards`
    children.push(ui.row({ key: "header", gap: 6, align: "center", minH: 24 }, [
      dot(columnTone(columnIndex, board.columns.length, column.done)),
      inline
        ? label(column.name, "title", { key: "name", color: "text-strong", truncate: true })
        : ui.box({ key: "name", grow: 1, minW: 0 }, [label(column.name, "title", { color: "text-strong", wrap: true, shrink: true })]),
      inline ? ui.box({ key: "empty", grow: 1, minW: 0 }, [label(nested ? "In subtasks only" : wip.count ? "No matches" : "Empty", "meta", { color: "text-weaker", truncate: true })]) : null,
      ui.row({ key: "wip", gap: 4, align: "center", label: wipLabel }, [
        wip.over ? ui.icon("warning", { size: 12, color: "status-warning" }) : null,
        label(wipText, "meta", { color: wip.over ? "status-warning" : "text-base" }),
      ]),
      ui.iconButton({
        key: "add",
        icon: "plus",
        size: "small",
        variant: "ghost-muted",
        label: `Add card to ${column.name}`, help: `Add card to ${column.name}`,
        onPress: () => actions.startAdd(lane.key, column.id),
      }),
    ]))
  }
  others.forEach((card, index) => {
    if (target === index) children.push(indicator(`indicator:${index}`))
    children.push(cardNode(m, card, lane, column, below, tallies))
  })
  if (target !== undefined && target >= others.length) children.push(indicator("indicator:end"))
  if (empty && !inline) {
    const text = nested ? "No top-level cards here. Subtasks are listed under their parent cards." : "No cards shown here."
    children.push(label(text, "meta", { key: "empty", color: "text-base", wrap: true }))
  }
  if (adding) {
    children.push(ui.col({ key: "add-form", gap: 6 }, [
      ui.field({
        key: "add-title",
        editor: state.addTitle,
        label: `New card in ${column.name}`,
        placeholder: "Task title...",
        size: "small",
        keys: ["Escape"],
        onSubmit: () => actions.submitAdd(column.id),
      }),
      ui.row({ key: "add-buttons", gap: 6, justify: "end" }, [
        ui.button({ key: "add-cancel", text: "Cancel", size: "small", variant: "ghost", onPress: () => actions.cancelAdd() }),
        ui.button({ key: "add-submit", text: "Add", size: "small", onPress: () => actions.submitAdd(column.id) }),
      ]),
    ]))
  }

  return ui.dropZone({
    key: `column:${lane.key}:${column.id}`,
    group: DRAG_GROUP,
    label: `Drop at the end of ${column.name}`,
    disabled: state.bulk,
    grow: m.mode.stackBoard ? 0 : 1,
    minW: m.mode.stackBoard ? 0 : core.BOARD_COLUMN_MIN,
    // Scrolling containers measure their children unconstrained. Keep the
    // entire drop target inside the two 12-point panel gutters when stacked.
    w: m.mode.stackBoard ? Math.max(1, m.width - 24) : core.BOARD_COLUMN_MIN,
    onDragOver: (event) => actions.dragOver(lane.key, column.id, null, "inside", event && event.data),
    onDrop: (event) => actions.drop(event && event.data, lane.key, column.id, null, "inside"),
  }, [
    ui.col({
      key: "column",
      gap: 8,
      px: 8,
      py: inline ? 4 : 8,
      fill: "surface-1",
      radius: 8,
      border: target !== undefined ? "border-focus" : "border-weak",
      borderWidth: target !== undefined ? 1 : 0.5,
      minH: inline ? 0 : 64,
      minW: 0,
      role: "group",
      label: groupLabel,
    }, children),
  ])
}

function grid(m, lane, laneIndex, counted, below, tallies) {
  const columns = m.board.columns.map((column) => columnNode(m, lane, column, laneIndex, counted, below, tallies))
  return m.mode.stackBoard
    ? ui.col({ key: "grid", gap: 8 }, columns)
    : ui.row({ key: "grid", gap: core.BOARD_COLUMN_GAP, align: "start" }, columns)
}

function bulkBar(m) {
  const { state, actions, board } = m
  const count = actions.selection().length
  return ui.col({ key: "bulk" }, [
    ui.divider({ key: "bulk-divider" }),
    ui.row({ key: "bulk-bar", gap: 8, align: "center", wrap: true, px: 12, py: 8, fill: "surface-1", label: "Bulk edit" }, [
      label(`${count} selected`, "meta", { key: "bulk-count", color: "text-weak" }),
      ui.select({
        key: "bulk-column",
        label: "Move selected tasks to status",
        placeholder: "Move to…",
        value: state.bulkColumn,
        w: 150,
        options: board.columns.map((column) => ({ value: column.id, label: column.name })),
        onChange: (event) => actions.setBulkColumn(event && event.value),
      }),
      ui.select({
        key: "bulk-priority",
        label: "Set selected task priority",
        placeholder: "Priority…",
        value: state.bulkPriority,
        w: 130,
        options: core.PRIORITIES.map((value) => ({ value, label: core.PRIORITY_LABEL[value] })),
        onChange: (event) => actions.setBulkPriority(event && event.value),
      }),
      ui.field({ key: "bulk-assignee", editor: state.bulkAssignee, label: "Assign selected tasks to", placeholder: "Assign to...", size: "small", w: 150 }),
      ui.spacer({ key: "bulk-gap" }),
      ui.button({ key: "bulk-done", text: "Done", size: "small", variant: "ghost", onPress: () => actions.setBulk(false) }),
      ui.button({ key: "bulk-clear", text: "Clear", size: "small", variant: "ghost", onPress: () => actions.clearSelection() }),
      ui.button({ key: "bulk-apply", text: "Apply", size: "small", disabled: !count, onPress: () => actions.applyBulk() }),
    ]),
  ])
}

/** m: { board, prefs, state, actions, layout, filters, mode } (panel.js). */
function boardView(m) {
  const { board, prefs, layout } = m
  const below = core.childMap(board)
  // Every card's comment, link and subtask counts in one pass. A scan of the whole board per drawn card stopped a
  // busy board's panel at the window engine's 250 ms run limit ("ran longer than 250ms without awaiting").
  const tallies = core.countsMap(board)
  // Column counts ignore the filters and include subtasks, so the header counts every synced card in the column.
  // With subtasks hidden, counts fall back to the drawn top-level cards.
  const counted = prefs.subtasks ? board.cards : core.boardCards(board, {}, prefs.swimlane)
  const lanes = layout.lanes
  let content
  if (!layout.visible.length && board.cards.length) {
    content = emptyState("no-match", "No cards match", "Clear the search or filters to see every card.")
  } else {
    const rows = lanes.map((lane, index) => ui.col({ key: `lane:${lane.key}`, gap: 8, minW: 0 }, [
      prefs.swimlane !== "none"
        ? ui.row({ key: "lane-header", gap: 8, align: "end" }, [
          label(lane.label, "title", { color: "text-weak", wrap: true }),
          label(lane.cards.length, "meta", { color: "text-weaker" }),
        ])
        : null,
      grid(m, lane, index, counted, below, tallies),
    ]))
    if (!lanes.length) rows.push(ui.col({ key: "lane:all", gap: 8 }, [grid(m, { key: "all", label: "", cards: [] }, 0, counted, below, tallies)]))
    content = ui.col({ key: "lanes", gap: 16, minW: m.mode.stackBoard ? 0 : core.boardMinWidth(board.columns.length) }, rows)
  }
  return ui.col({ key: "board-view", grow: 1, minH: 0 }, [
    // A column, not a box: with vertical scrolling only, a box stretches its one child to its own height, so nothing is
    // left to scroll (narrow board, owner report 2026-12-21; tests/gui_views.test.mjs).
    ui.col({
      key: "board-scroll",
      grow: 1,
      minH: 0,
      scrollY: true,
      scrollX: !m.mode.stackBoard,
      pad: 12,
      focusable: true,
      role: "region",
      label: "Kanban board",
    }, [content]),
    m.state.bulk ? bulkBar(m) : null,
  ])
}

module.exports = { DRAG_GROUP, boardView, cardAriaLabel }
