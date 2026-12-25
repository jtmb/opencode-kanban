// The timeline view (port of src/ui/timeline.tsx): one row per card over a day grid (28 points a day, a 200-point
// label column), bars from start to due in the column's tone, and a line for today. Bars, day labels and the today
// line are placed with `pin`. 2.6 has no sticky positioning, so the header row scrolls with the rows.
const ui = require("@opencode/ui")
const core = require("./core")
const { columnTone, emptyState, label } = require("./theme")

const DAY = 28
const LABEL = 200
const ROW = 32

/** A tone's quiet fill for a bar (legacy mixes the tone 40% into the layer). */
const BAR_FILL = Object.freeze({
  "status-success": "status-success-bg",
  "status-warning": "status-warning-bg",
  "status-info": "status-info-bg",
  "status-danger": "status-danger-bg",
  "text-weaker": "surface-3",
})

function toneOf(board, columnId) {
  const index = board.columns.findIndex((column) => column.id === columnId)
  return columnTone(index, board.columns.length, !!(board.columns[index] && board.columns[index].done))
}

function rowNode(m, row, range) {
  const { board, actions } = m
  const card = row.card
  const bar = core.timelineBar(card, range)
  const tone = toneOf(board, card.columnId)
  const epic = row.kind === "epic"
  const track = bar
    ? ui.box({
      key: "bar",
      pin: { left: bar.offset * DAY + 2, top: 6 },
      w: bar.span * DAY - 4,
      h: 20,
      radius: 4,
      fill: BAR_FILL[tone] || "surface-3",
      border: tone,
      borderWidth: 0.5,
      px: 6,
      clip: true,
      hover: "surface-hover",
      label: `${card.title}: ${card.startDate || card.dueDate} to ${card.dueDate || card.startDate}`,
      onPress: () => actions.open(card.id),
    }, [bar.span > 2 ? label(card.title, "meta", { color: "text-base", truncate: true }) : null])
    : ui.box({ key: "no-dates", pin: { left: 4, top: 8 } }, [label("No dates", "meta", { color: "text-weaker" })])
  return ui.row({ key: `row:${card.id}`, h: ROW, align: "center", border: "border-weak", borderWidth: 0.5 }, [
    ui.box({
      key: "label",
      w: LABEL - row.indent * 16,
      ml: row.indent * 16,
      shrink: false,
      px: 4,
      radius: 4,
      hover: "surface-hover",
      label: card.title,
      onPress: () => actions.open(card.id),
    }, [label(card.title, epic ? "title" : "body", { color: epic ? "text-base" : "text-weak", truncate: true })]),
    ui.box({ key: "track", grow: 1, h: ROW }, [track]),
  ])
}

/** m: { board, actions, filters, today } (panel.js). `today` is a Date, injected so tests are stable. */
function timelineView(m) {
  const cards = core.filterCards(m.board.cards, m.filters)
  const rows = core.timelineRows(m.board, cards)
  if (!rows.length) return emptyState("timeline-empty", "No tasks to display.", "Create tasks to see the timeline.")
  const range = core.timelineRange(cards, m.today)
  const today = core.daysBetween(range.start, m.today)
  const width = LABEL + range.days * DAY
  const header = ui.row({ key: "timeline-header", h: 24 }, [
    ui.box({ key: "card", w: LABEL, shrink: false }, [label("Card", "meta", { color: "text-weaker" })]),
    ui.box({ key: "days", grow: 1, h: 24 }, core.dayLabels(range).map((day) =>
      ui.box({ key: `day:${day.index}`, pin: { left: day.index * DAY, top: 0 } }, [label(day.label, "meta", { color: "text-weaker", noWrap: true })]))),
  ])
  const body = [header, ui.divider({ key: "header-rule" })].concat(rows.map((row) => rowNode(m, row, range)))
  if (today >= 0 && today < range.days) {
    body.push(ui.box({ key: "today", pin: { left: LABEL + today * DAY + DAY / 2, top: 24, bottom: 0 }, w: 1, fill: "border-focus", opacity: 0.6 }))
  }
  return ui.box({ key: "timeline-view", grow: 1, minH: 0, scrollY: true, scrollX: true, pad: 12, focusable: true, role: "region", label: "Timeline" }, [
    ui.col({ key: "timeline", w: width, minW: width }, body),
  ])
}

module.exports = { DAY, LABEL, timelineView }
