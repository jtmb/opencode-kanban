// A card's subtasks on the board (port of src/ui/subtasks.tsx, board variant): a fold with the done count, a
// progress bar, the open rows, then a fold of finished rows. On the board both folds start open; the folds the
// user flips live in the panel state, outside the rows, because rows are rebuilt on every board change.
// The card-detail variant (detailSubtaskList, K5): the done count, the finished fold closed until opened, the priority
// instead of the status tag, and a status select per row.
const ui = require("@opencode/ui")
const core = require("./core")
const { PRIORITY_TONE, avatar, columnTone, dot, label } = require("./theme")

function rowNode(m, row, parent) {
  const board = m.board
  const card = row.card
  const index = board.columns.findIndex((column) => column.id === card.columnId)
  const column = board.columns[index]
  const tone = columnTone(index, board.columns.length, !!(column && column.done))
  const done = core.isDoneColumn(board, card.columnId)
  const parentCard = core.getCard(board, card.parentId || "")
  const title = core.shortTitle(card.title, parentCard ? parentCard.title : "")
  // Match the old 280px container query after panel, column and card padding.
  const columns = m.mode.stackBoard ? 1 : Math.max(1, board.columns.length)
  const columnWidth = ((m.width || 0) - 24 - (columns - 1) * core.BOARD_COLUMN_GAP) / columns
  const wide = column && columnWidth >= 280 + 16 + (m.prefs.density === "compact" ? 16 : 20)
  const accessible = [
    card.title,
    core.ISSUE_TYPE_LABEL[card.issueType],
    card.priority !== "none" && `${core.PRIORITY_LABEL[card.priority]} priority`,
    column && column.name,
    row.under && `under ${row.under}`,
    card.assignee && `assigned to ${card.assignee}`,
  ].filter(Boolean).join(", ")
  return ui.row({
    key: `subtask:${card.id}`,
    gap: 6,
    align: "center",
    pl: 8 + Math.min(row.depth, 4) * 12,
    pr: 8,
    py: 5,
    minW: 0,
    radius: 6,
    fill: "surface-1",
    border: "border-weak",
    borderWidth: 0.5,
    hover: "surface-hover",
    role: "listitem",
    label: accessible,
    help: accessible,
    onPress: () => m.actions.open(card.id),
  }, [
    ui.icon("task", { size: 12, color: "icon-weak" }),
    ui.box({ key: "title", grow: 1, minW: 0 }, [
      label(row.under ? `${title} · under ${row.under}` : title, "body", { color: done ? "text-base" : "text-strong", truncate: true }),
    ]),
    wide
      ? label(column.name, "meta", { key: "status", color: index === 0 ? "text-base" : tone, maxW: 100, truncate: true })
      : dot(tone, "status-dot"),
    card.assignee ? avatar(card.assignee, "assignee", 16) : null,
  ])
}

function fold(m, key, open, text, count) {
  return ui.row({
    key: `fold:${key}`,
    gap: 4,
    align: "center",
    minH: 24,
    px: 2,
    radius: 6,
    hover: "surface-hover",
    label: `${text}, ${open ? "expanded" : "collapsed"}`,
    onPress: () => m.actions.flipFold(key),
  }, [
    ui.icon(open ? "chevron-down" : "chevron-right", { size: 12, color: "icon-weak" }),
    ui.box({ key: "text", grow: 1 }, [label(text, "meta", { color: "text-base" })]),
    count === undefined ? null : label(count, "meta", { key: "count", color: "text-base" }),
  ])
}

/** rows: core.descendants(board, parent.id) — every level under the card. */
function subtaskList(m, parent, rows) {
  const board = m.board
  const done = (row) => core.isDoneColumn(board, row.card.columnId)
  const part = (finished) => core.nestRows(board, parent.id, rows.filter((row) => done(row) === finished).map((row) => row.card))
  const open = part(false)
  const finished = part(true)
  const key = (name) => `${parent.id}:board:${name}`
  const folded = m.state.folds.has(key("all"))
  const showDone = !m.state.folds.has(key("done"))
  const percent = rows.length ? Math.round((finished.length / rows.length) * 100) : 0
  const children = [
    ui.divider({ key: "subtask-rule" }),
    fold(m, key("all"), !folded, "Subtasks", `${finished.length}/${rows.length}`),
    ui.box({
      key: "progress",
      h: 4,
      radius: 2,
      fill: "border-weak",
      clip: true,
      label: `${finished.length} of ${rows.length} subtasks done`,
    }, [ui.box({ key: "done", h: 4, w: `${percent}%`, fill: "status-success" })]),
  ]
  if (!folded) {
    if (open.length) children.push(ui.col({ key: "open", gap: 4, role: "list", label: `Subtasks of ${parent.title}` }, open.map((row) => rowNode(m, row, parent))))
    if (finished.length) {
      children.push(fold(m, key("done"), showDone, `${finished.length} done`))
      if (showDone) {
        children.push(ui.col({ key: "finished", gap: 4, role: "list", label: `Finished subtasks of ${parent.title}` }, finished.map((row) => rowNode(m, row, parent))))
      }
    }
  }
  return ui.col({ key: `subtasks:${parent.id}`, gap: 4 }, children)
}

/**
 * The card detail's subtasks (subtasks.tsx with `full`): "n of m done", the progress bar, the open rows, then the
 * finished fold, closed until opened. Each row is a focusable button that opens the subtask (through `open`, which
 * asks before dropping unsaved edits) and a status select that moves it with Undo.
 */
function detailSubtaskList(m, parent, rows, open) {
  const board = m.board
  const done = (row) => core.isDoneColumn(board, row.card.columnId)
  const part = (finished) => core.nestRows(board, parent.id, rows.filter((row) => done(row) === finished).map((row) => row.card))
  const openRows = part(false)
  const finished = part(true)
  const doneKey = `${parent.id}:card:done`
  const showDone = m.state.folds.has(doneKey)
  const percent = rows.length ? Math.round((finished.length / rows.length) * 100) : 0
  const row = (r) => {
    const card = r.card
    const column = core.findColumn(board, card.columnId)
    const parentCard = core.getCard(board, card.parentId || "")
    const title = core.shortTitle(card.title, parentCard ? parentCard.title : "")
    const accessible = [
      card.title,
      core.ISSUE_TYPE_LABEL[card.issueType],
      card.priority !== "none" && `${core.PRIORITY_LABEL[card.priority]} priority`,
      column && column.name,
      r.under && `under ${r.under}`,
      card.assignee && `assigned to ${card.assignee}`,
    ].filter(Boolean).join(", ")
    return ui.row({ key: `subtask:${card.id}`, gap: 6, align: "center", pl: Math.min(r.depth, 4) * 12, role: "listitem" }, [
      ui.frame({
        key: "open",
        grow: 1,
        minW: 0,
        py: 2,
        radius: 4,
        hover: "surface-hover",
        role: "button",
        focusable: true,
        label: accessible,
        help: accessible,
        onPress: () => open(card.id),
      }, [
        ui.row({ key: "line", gap: 6, align: "center" }, [
          ui.icon("task", { size: 12, color: "icon-weak" }),
          ui.box({ key: "title", grow: 1, minW: 0 }, [
            label(r.under ? `${title} · under ${r.under}` : title, "body", { color: done(r) ? "text-weak" : "text-base", truncate: true }),
          ]),
          card.priority !== "none"
            ? ui.row({ key: "priority", gap: 4, align: "center" }, [dot(PRIORITY_TONE[card.priority], "priority-dot"), label(core.PRIORITY_LABEL[card.priority], "meta", { color: "text-weak" })])
            : null,
          card.assignee ? avatar(card.assignee, "assignee", 16) : null,
        ]),
      ]),
      ui.select({
        key: "status",
        w: 140,
        label: `Status of ${card.title}`,
        value: card.columnId,
        options: board.columns.map((col) => ({ value: col.id, label: col.name })),
        onChange: (event) => m.actions.moveSubtask(card.id, event && event.value),
      }),
    ])
  }
  const children = [
    label(`${finished.length} of ${rows.length} done`, "meta", { key: "count", color: "text-weak" }),
    ui.box({ key: "progress", h: 4, radius: 2, fill: "border-weak", clip: true, label: `${finished.length} of ${rows.length} subtasks done` }, [
      ui.box({ key: "done", h: 4, w: `${percent}%`, fill: "status-success" }),
    ]),
  ]
  if (openRows.length) children.push(ui.col({ key: "open-rows", gap: 2, role: "list", label: `Subtasks of ${parent.title}` }, openRows.map(row)))
  if (finished.length) {
    children.push(fold(m, doneKey, showDone, `${finished.length} done`))
    if (showDone) children.push(ui.col({ key: "finished", gap: 2, role: "list", label: `Finished subtasks of ${parent.title}` }, finished.map(row)))
  }
  return ui.col({ key: `detail-subtasks:${parent.id}`, gap: 4 }, children)
}
module.exports = { detailSubtaskList, subtaskList }
