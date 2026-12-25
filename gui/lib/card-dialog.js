const ui = require("@opencode/ui")

// Desktop's large frame supplies neither a visible heading nor content padding.
// Keep the native close control outside the form's scrollable area.
function cardDialog(key, title, rows, options = {}) {
  const header = { key: "header", title }
  if (options.description) header.description = options.description
  return ui.col({ key, h: "full", minH: 0 }, [
    ui.dialogHeader(header),
    ui.col({
      key: "body", px: 16, pt: 8, pb: 16, gap: options.gap || 8,
      grow: 1, minH: 0, scrollY: !!options.scroll,
    }, rows),
  ])
}

module.exports = { cardDialog }
