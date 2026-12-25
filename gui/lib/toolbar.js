// The board panel's toolbar: one row at every width. The views on the left; search, filter and (on the board) view options
// on the right, all as small icon buttons with their name on hover. A wide panel shows the search field itself; in a
// narrower one the search icon opens it in place of the views. Group by, card density and bulk edit are in View options.
const ui = require("@opencode/ui")
const core = require("./core")
const { VIEWS } = require("./views")

const { label } = require("./theme")

/** The All boards tab, shown while Swarm's contract is in use (panel.tsx 530). */
const ALL_BOARDS = Object.freeze({ id: "all", label: "All boards", icon: "folder" })
/** The sync control's fixed slot: a small icon button's size, so the spinner and the icon take the same room. */
const SYNC_SLOT = 24
const SYNC_LABEL = { off: "Not connected", connected: "Connected", syncing: "Syncing", paused: "Paused", "needs-attention": "Needs attention", error: "Error" }

/**
 * The GitHub Sync control (github-sync.tsx `GitHubSyncControl`): a muted GitHub mark when idle, a spinner while
 * syncing, a warning mark plus the conflict count when a person is needed; it always opens GitHub Sync settings.
 * It sits in the header at every width.
 */
function syncControl(m) {
  const sync = m.state.sync || {}
  const status = sync.status
  const conflicts = status ? status.conflicts : 0
  const warning = status ? status.state === "needs-attention" || status.state === "error" || conflicts > 0 : !!sync.unavailable
  const state = status ? SYNC_LABEL[status.state] : sync.unavailable ? "Unavailable" : "Checking"
  const name = `GitHub Sync settings — ${state}${conflicts > 0 ? ` — ${conflicts} ${conflicts === 1 ? "conflict" : "conflicts"}` : ""}`
  const syncing = !!status && status.state === "syncing"
  const open = () => m.actions.openSyncSettings()
  return ui.row({ key: "sync-control", gap: 2, align: "center" }, [
    // Always one 24 pt button that opens the settings. While a sync runs the spinner takes the icon's place in that
    // same slot, as legacy (github-sync.tsx: Loader instead of the Icon): a spinner beside the icon widened the
    // header on every sync and shifted the whole panel (owner, 2026-12-19).
    syncing
      ? ui.frame({
        key: "sync", w: SYNC_SLOT, h: SYNC_SLOT, shrink: false, align: "center", justify: "center", radius: 4,
        hover: "surface-hover", focusable: true, role: "button", label: name, help: name, keys: ["Enter"], onKey: open, onPress: open,
      }, [ui.loader({ key: "sync-busy", label: "Syncing" })])
      : ui.box({ key: "sync-slot", w: SYNC_SLOT, h: SYNC_SLOT, shrink: false, align: "center", justify: "center" }, [
        ui.iconButton({ key: "sync", icon: warning ? "warning" : "github", size: "small", variant: "ghost-muted", label: name, help: name, onPress: open }),
      ]),
    conflicts > 0 ? label(conflicts, "meta", { key: "sync-conflicts", color: "status-warning" }) : null,
  ])
}

/** An icon button with an optional count beside it, for the Inbox and the filter. */
function countedIcon(key, props, count) {
  return ui.row({ key: `${key}-control`, gap: 2, align: "center", shrink: false }, [
    ui.iconButton(Object.assign({ key, size: "small", variant: "ghost-muted", help: props.label }, props)),
    // The full number is in the button's name; three digits beside an icon say nothing more.
    count ? label(count > 99 ? "99+" : count, "meta", { key: `${key}-count`, color: "text-weak" }) : null,
  ])
}

/** The strip's 32 points and the 4 above it, so opening the search moves nothing. */
const TOOLBAR_H = 36

function toolbar(m) {
  const { state, actions, mode } = m
  const allBoards = !!(m.shown && m.shown.allBoards)
  const swarmOn = !!(m.swarm && m.swarm.active() && m.projects && m.home)
  const board = state.view === "board"
  const filters = actions.filterCount()
  const views = swarmOn ? VIEWS.concat([mode.shortTabs ? { ...ALL_BOARDS, label: "All" } : ALL_BOARDS]) : VIEWS
  const selection = {
    key: "views",
    label: "Board views",
    value: allBoards ? ALL_BOARDS.id : state.view,
    onChange: (event) => {
      const value = event && event.value
      if (value === ALL_BOARDS.id) return m.projects.setAllBoards(m.home, true)
      if (swarmOn) m.projects.setAllBoards(m.home, false)
      actions.setView(value)
    },
  }
  // Text tabs arrived in contract 1.22. Keep 1.21's keyboard-accessible switch.
  const tabs = typeof ui.tabs === "function"
    ? ui.tabs({ ...selection, w: "full", minW: 0, variant: "underline", items: views.map(({ id, label: text }) => ({ id, label: text })) })
    : ui.segmented({ ...selection, items: views.map(({ id, icon, label: text }) => ({ id, icon, label: text })) })
  // All boards has no search, filter or board controls (panel.tsx 533-534).
  // The same row as the board's toolbar, so the tabs do not move when All boards opens.
  if (allBoards) return ui.box({ key: "toolbar", w: "full", px: 12, pt: 4 }, [tabs])
  // Words in the field keep it on screen, so a filtered board never hides why.
  const folded = mode.stackToolbar
  const searching = !folded || state.searching || !!state.search.Text()
  const field = searching
    ? ui.field({
      key: "search",
      editor: state.search,
      label: "Search tasks",
      placeholder: "Search tasks...",
      size: "small",
      icon: "magnifying-glass",
      // Folded, the Close search button beside the field clears it; two crosses side by side say the same thing.
      clearable: !folded && !!state.search.Text(),
      keys: folded ? ["Escape"] : undefined,
      grow: folded ? 1 : 0,
      w: folded ? undefined : 200,
      minW: folded ? 0 : 200,
    })
    : null
  const filterName = filters ? `Filter, ${filters} on` : "Filter"
  const controls = ui.row({ key: "controls", gap: 4, align: "center", shrink: false }, [
    folded
      ? ui.iconButton({
        key: "search-toggle", icon: searching ? "close" : "magnifying-glass", size: "small", variant: "ghost-muted",
        label: searching ? "Close search" : "Search tasks", help: searching ? "Close search" : "Search tasks",
        onPress: () => actions.setSearching(!searching),
      })
      : null,
    countedIcon("filter", { icon: "sliders", label: filterName, pressed: filters > 0, menuTrigger: true, onPress: () => actions.openFilterMenu("filter") }, filters),
    board
      ? ui.iconButton({
        key: "view-options", icon: "eye", size: "small", variant: "ghost-muted", label: "View options", help: "View options",
        menuTrigger: true, onPress: () => actions.openViewMenu("view-options"),
      })
      : null,
  ])
  if (folded && searching) return ui.row({ key: "toolbar", w: "full", h: TOOLBAR_H, gap: 8, align: "center", px: 12 }, [field, controls])
  // Too narrow for both: the tools go under the tabs rather than over them.
  if (mode.tight) return ui.col({ key: "toolbar", w: "full", px: 12, pt: 4 }, [
    tabs,
    ui.row({ key: "tools", h: 32, align: "center", justify: "end" }, [controls]),
  ])
  // The tab strip takes the whole row, so its base line runs to the edge; the tools are pinned over its free end.
  return ui.box({ key: "toolbar", w: "full", px: 12, pt: 4 }, [
    tabs,
    ui.row({ key: "tools", pin: { top: 4, right: 12 }, h: 32, gap: 8, align: "center" }, [field, controls]),
  ])
}

module.exports = { ALL_BOARDS, countedIcon, syncControl, toolbar }
