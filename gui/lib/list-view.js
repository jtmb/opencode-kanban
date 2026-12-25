// The list view (port of src/ui/list.tsx): seven sortable columns, a row press or Enter opens the card, the title
// and assignee edit in place (Enter or leaving the field saves, Escape cancels), and the priority cell opens a
// priority menu. 2.6 has no table element, so the columns are fixed-width cells in rows.
const ui = require("@opencode/ui")
const core = require("./core")
const { PRIORITY_TONE, dot, emptyState, label } = require("./theme")

const KEYS = Object.freeze(["title", "column", "priority", "type", "assignee", "due", "updated"])
/** Cell widths in points; the title takes the rest (at least 160). */
const WIDTH = Object.freeze({ column: 110, priority: 110, type: 70, assignee: 120, due: 70, updated: 80 })

function cell(key, children, props) {
  const sizing = key === "title" ? { grow: 1, minW: 160 } : { w: WIDTH[key], shrink: false }
  return ui.box(Object.assign({ key: `cell:${key}`, px: 8, py: 6, minW: 0 }, sizing, props || {}), children)
}

function header(m) {
  const { prefs, actions } = m
  return ui.row({ key: "list-header", align: "center", label: "Sort by" }, KEYS.map((key) => {
    const active = prefs.sortKey === key
    const arrow = active ? (prefs.sortDir === "asc" ? " ↑" : " ↓") : ""
    const sorted = active ? (prefs.sortDir === "asc" ? ", sorted ascending" : ", sorted descending") : ""
    return cell(key, [label(`${core.SORT_LABEL[key]}${arrow}`, "meta", { color: active ? "text-base" : "text-weak", noWrap: true })], {
      py: 8,
      radius: 4,
      hover: "surface-hover",
      label: `${core.SORT_LABEL[key]}${sorted}`,
      onPress: () => actions.sort(key),
    })
  }))
}

/** The title or assignee cell: a field while editing, else a press-to-edit label. */
function editable(m, card, key, placeholder) {
  const { state, actions } = m
  const editing = state.editing && state.editing.id === card.id && state.editing.key === key
  if (editing) {
    return cell(key, [ui.field({
      key: "edit",
      editor: state.edit,
      label: `${key === "title" ? "Title" : "Assignee"} of ${card.title}`,
      placeholder,
      size: "small",
      keys: ["Escape"],
      onSubmit: () => actions.commitEdit(),
    })], { py: 2 })
  }
  const value = card[key]
  return cell(key, [label(value || placeholder, "body", { color: value ? "text-base" : "text-weaker", truncate: true })], {
    radius: 4,
    hover: "surface-hover",
    label: `Edit ${key} of ${card.title}`,
    onPress: () => actions.editCell(card.id, key),
  })
}

function row(m, card) {
  const { board, actions } = m
  const column = core.findColumn(board, card.columnId)
  const priorityKey = `priority:${card.id}`
  // A frame, not ui.row: in contract 1.22 only ui.frame takes `keys`/`onKey` (2.6.4 refuses unknown props).
  return ui.frame({
    key: `row:${card.id}`,
    direction: "row",
    align: "center",
    hover: "surface-hover",
    border: "border-weak",
    borderWidth: 0.5,
    focusable: true,
    label: card.title,
    keys: ["Enter"],
    onKey: (event) => { if (event && event.keyName === "Enter") actions.open(card.id) },
    onPress: () => actions.open(card.id),
  }, [
    editable(m, card, "title", "Untitled"),
    cell("column", [label(column ? column.name : "", "body", { color: "text-weak", noWrap: true, truncate: true })]),
    cell("priority", [ui.row({ key: "value", gap: 6, align: "center" }, [
      dot(PRIORITY_TONE[card.priority]),
      label(card.priority === "none" ? "-" : core.PRIORITY_LABEL[card.priority], "body", { color: card.priority === "none" ? "text-weaker" : "text-base", noWrap: true }),
    ])], {
      key: priorityKey,
      radius: 4,
      hover: "surface-hover",
      menuTrigger: true,
      label: `Edit priority of ${card.title}`,
      onPress: () => actions.openPriorityMenu(card.id, priorityKey),
    }),
    cell("type", [label(core.ISSUE_TYPE_LABEL[card.issueType], "body", { color: "text-weak" })]),
    editable(m, card, "assignee", "Unassigned"),
    cell("due", [label(core.shortDate(card.dueDate) || "-", "body", { color: "text-weak", noWrap: true })]),
    cell("updated", [label(core.relativeTime(card.updatedAt, m.now), "meta", { color: "text-weaker", noWrap: true })]),
  ])
}

/** m: { board, prefs, state, actions, filters, now } (panel.js). */
function listView(m) {
  const { board, prefs } = m
  const rows = core.sortCards(board, core.filterCards(board.cards, m.filters), prefs.sortKey, prefs.sortDir)
  const content = rows.length
    ? ui.col({ key: "table", minW: 160 + Object.keys(WIDTH).reduce((sum, key) => sum + WIDTH[key], 0) }, [
      header(m),
      ui.divider({ key: "header-rule" }),
      ui.col({ key: "rows" }, rows.map((card) => row(m, card))),
    ])
    : emptyState("list-empty", board.cards.length ? "No cards match" : "No tasks yet.")
  return ui.box({ key: "list-view", grow: 1, minH: 0, scrollY: true, scrollX: true, px: 12, pb: 12, focusable: true, role: "region", label: "Card list" }, [content])
}

module.exports = { KEYS, listView }
