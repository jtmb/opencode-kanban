// The board panel's views, host-free. The legacy GUI kept the same three (src/store.ts `View`) as text tabs.
// `ui.segmented` items need an icon. These names are in the installed OpenCode icon list
// (node_modules/@opencode/plugin/dist/gui/icon-name.d.ts, checked by scripts/design-check.mjs); K9 and M0.5 confirm
// they render on 2.6 and replace any that do not.

const VIEWS = Object.freeze([
  Object.freeze({ id: "board", label: "Board", icon: "dot-grid" }),
  Object.freeze({ id: "list", label: "List", icon: "bullet-list" }),
  Object.freeze({ id: "timeline", label: "Timeline", icon: "outline-list-changelog" }),
])

/** A known view id, or the board view for anything else (an old store value, a stray event). */
function viewOf(value) {
  return VIEWS.some((view) => view.id === value) ? value : "board"
}

module.exports = { VIEWS, viewOf }
