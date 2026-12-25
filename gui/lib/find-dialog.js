// Quick find (port of src/ui/quickfind.tsx): a large dialog with a search field over the board's titles and
// descriptions, 200 ms debounce, ArrowUp/Down wrapping through the results, Enter or a press opens the card.
// `createFinder` holds the dialog's state with no host inside; `findView` draws it.
const ui = require("@opencode/ui")
const { cardDialog } = require("./card-dialog")
const core = require("./core")
const { label } = require("./theme")

const DEBOUNCE_SECONDS = 0.2
const LIMIT = 20

/**
 * options: editor (the dialog's search field, made in setup), schedule(seconds, fn) -> { cancel() }, changed().
 * The window passes the board to read and the card to open each time it draws or a key arrives.
 */
function createFinder(options) {
  const editor = options.editor
  const changed = options.changed || (() => {})
  let query = ""
  let active = 0
  let revision = 0
  let timer
  const bump = () => {
    revision++
    changed()
  }
  editor.Changed.Connect(() => {
    if (timer) timer.cancel()
    timer = options.schedule(DEBOUNCE_SECONDS, () => {
      timer = undefined
      query = editor.Text()
      active = 0
      bump()
    })
  })
  const results = (board) => core.quickFind(board.cards, query, LIMIT)
  return {
    editor,
    query: () => query,
    active: () => active,
    results,
    /** ArrowDown and ArrowUp wrap through the results. */
    step(board, delta) {
      const list = results(board)
      if (!list.length) return
      active = (active + delta + list.length) % list.length
      bump()
    },
    hover(index) {
      if (index === active) return
      active = index
      bump()
    },
    /** The card Enter opens, if any. */
    chosen(board) {
      const list = results(board)
      return list.length ? list[Math.min(active, list.length - 1)] : undefined
    },
    /** A fresh dialog: empty field, no results. */
    reset() {
      if (timer) timer.cancel()
      timer = undefined
      query = ""
      active = 0
      editor.SetText("")
      bump()
    },
    version: () => `${revision}`,
  }
}

function marked(text, query, role, color) {
  const parts = core.highlight(text, query).map((part) =>
    part.match ? { text: part.text, bold: true, color: "text-strong" } : { text: part.text })
  return ui.rich(parts, { size: role === "title" ? 13 : 11, weight: 440, color, wrap: true })
}

/** finder: createFinder; board: the panel's board; open(cardId): closes the dialog and opens the card. */
function findView(finder, board, open) {
  const query = finder.query()
  const trimmed = query.trim()
  const list = finder.results(board)
  let body
  if (!trimmed) body = label("Type to search titles and descriptions.", "body", { key: "prompt", color: "text-weaker", pad: 8 })
  else if (!list.length) body = label("No tasks found.", "body", { key: "none", color: "text-weak", pad: 8 })
  else {
    body = ui.listbox({ key: "results", gap: 2, maxH: 320, scrollY: true, label: "Task search results" }, list.map((card, index) => {
      const column = core.findColumn(board, card.columnId)
      const showExcerpt = card.description.toLowerCase().indexOf(trimmed.toLowerCase()) >= 0
      return ui.option({
        key: `result:${card.id}`,
        selected: index === finder.active(),
        px: 8,
        py: 6,
        radius: 6,
        hover: "surface-hover",
        label: card.title,
        onHover: (event) => { if (!event || event.entered !== false) finder.hover(index) },
        onPress: () => open(card.id),
      }, [
        ui.row({ key: "line", gap: 8, align: "end" }, [
          ui.box({ key: "title", grow: 1, minW: 0 }, [marked(card.title, query, "title", "text-base")]),
          label(`${core.ISSUE_TYPE_LABEL[card.issueType]} · ${column ? column.name : ""}`, "meta", { key: "meta", color: "text-weaker", noWrap: true }),
        ]),
        showExcerpt ? ui.box({ key: "excerpt" }, [marked(core.excerpt(card.description, query), query, "meta", "text-weak")]) : null,
      ])
    }))
  }
  return cardDialog("find", "Find card", [
    ui.field({
      key: "find-field",
      editor: finder.editor,
      label: "Search tasks",
      placeholder: "Search tasks...",
      icon: "magnifying-glass",
      keys: ["ArrowUp", "ArrowDown"],
      onSubmit: () => {
        const card = finder.chosen(board)
        if (card) open(card.id)
      },
    }),
    body,
  ])
}

module.exports = { DEBOUNCE_SECONDS, createFinder, findView }
