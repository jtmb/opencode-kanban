// The board panel's screens (port of the Switch in src/ui/panel.tsx 624-705): no project, loading, the error
// notice, the card detail (lib/detail-view.js), the notifications screen, the Board
// settings screen, and the main screen: one header row (the project, GitHub Sync, Inbox, More, New card), one toolbar row
// and the board, list or timeline view.
//
// Board settings is lib/settings-view.js. With Swarm's contract in use the project's name opens the Project menu, and the
// toolbar has an All boards tab (lib/all-boards-view.js), and a pinned board its opening and not-available screens
// (lib/projects.js chooses the board).
const ui = require("@opencode/ui")
const core = require("./core")
const { FONT, emptyState, label } = require("./theme")
const { countedIcon, syncControl, toolbar } = require("./toolbar")
const { allBoardsView } = require("./all-boards-view")
const { boardView } = require("./board-view")
const { listView } = require("./list-view")
const { timelineView } = require("./timeline-view")
const { inboxView } = require("./inbox-view")
const { hooksView } = require("./hooks-view")
const { settingsView } = require("./settings-view")
const { detailView } = require("./detail-view")

/**
 * The header's actions. One style: small muted icon buttons with their name on hover (a count beside the icon where one
 * matters), then the one filled button. What is used rarely is named in the More menu (owner, 2026-12-22: "buttons and
 * icons and text buttons ??? simplify it").
 */
function headerActions(m) {
  const count = core.unread(m.board).length
  const allBoards = !!(m.shown && m.shown.allBoards)
  const inboxName = count ? `Inbox, ${count} unread` : "Inbox"
  return [
    // All boards has no sync control (panel.tsx 488-490).
    allBoards ? null : syncControl(m),
    countedIcon("inbox", { icon: "speech-bubble", label: inboxName, onPress: () => m.actions.openInbox() }, count),
    ui.iconButton({ key: "more", icon: "outline-dots", size: "small", variant: "ghost-muted", label: "More", help: "More", menuTrigger: true, onPress: () => m.actions.openMoreMenu("more", !allBoards) }),
    m.mode.tight
      ? ui.iconButton({ key: "new-card", icon: "plus", size: "small", variant: "contrast", label: "New card", help: "New card", ml: 4, onPress: () => m.actions.openCreate() })
      : ui.button({ key: "new-card", text: "New card", icon: "plus", size: "small", variant: "contrast", ml: 4, onPress: () => m.actions.openCreate() }),
  ]
}

/**
 * The board's name: the project first, its machine after it. With Swarm it is the project switcher, as the name of what
 * a screen shows is where people look to change it. Every box from the row down to the texts may shrink: one that may not
 * keeps its full width and runs under the actions (owner, 2026-12-24). A narrow panel leaves the machine to the hover text.
 */
function boardName(title, m) {
  const swarmOn = !!(m && m.swarm && m.swarm.active() && m.projects && m.home)
  const where = m && m.mode.shortTabs ? "" : title.where
  const parts = [
    ui.text("{1}", Object.assign({ key: "name", color: "text-strong", truncate: true, shrink: true }, FONT.title), title.name),
    where ? label(where, "meta", { key: "where", color: "text-weak", truncate: true, shrink: true }) : null,
  ]
  const line = { key: "meta", gap: 6, align: "center", minW: 0, shrink: true, label: title.full || title.name, help: title.full || title.name }
  if (!swarmOn) return ui.row(line, parts)
  return ui.frame({
    key: "project-menu", direction: "row", gap: 4, align: "center", h: 24, px: 6, ml: -6, minW: 0, shrink: true, radius: 4, hover: "surface-hover",
    focusable: true, role: "button", label: `Project: ${title.full}`, help: `${title.full} — switch project`, keys: ["Enter"],
    onKey: () => m.openProjectMenu("project-menu"), onPress: () => m.openProjectMenu("project-menu"),
  }, [ui.row(line, parts), ui.icon("chevron-down", { key: "chevron", size: 12, color: "icon-weak" })])
}

/** title: { name, where?, full? }. One row at every width. */
function header(title, m) {
  return ui.col({ key: "header" }, [
    ui.row({ key: "header-content", gap: 12, align: "center", px: 12, py: 8 }, [
      ui.row({ key: "heading", minW: 0, grow: 1, align: "center" }, [boardName(title, m)]),
      m ? ui.row({ key: "header-actions", gap: 4, align: "center", shrink: false }, headerActions(m)) : null,
    ]),
    ui.divider({ key: "header-rule" }),
  ])
}

function errorNotice(message, buttons) {
  return ui.col({ key: "error", gap: 8, pad: 12, radius: 6, fill: "status-danger-bg", border: "status-danger", borderWidth: 0.5, role: "alert" }, [
    label(message, "body", { key: "message", color: "text-base", wrap: true, selectable: true }),
    ui.row({ key: "error-actions", gap: 8, wrap: true }, buttons),
  ])
}

/**
 * A pinned board that is opening, or that is not available (panel.tsx 628-662). It never falls back to this chat's
 * board on its own: the owner chooses Try again, Back to this chat's project or Stop pinning.
 */
function pinScreen(env) {
  const { projects, home, shown } = env
  const pin = shown.pinState
  const meta = { name: `${projects.label(pin.target)} · pinned` }
  const back = ui.button({ key: "back", text: "Back to this chat's project", size: "small", onPress: () => projects.back(home) })
  const retry = ui.button({ key: "retry", text: "Try again", icon: "refresh", size: "small", onPress: () => projects.retryPin(home) })
  if (pin.status === "failed") {
    return ui.col({ key: "kanban-pin", gap: 12, grow: 1 }, [
      header(meta),
      ui.box({ key: "error-wrap", px: 12 }, [
        errorNotice(`The pinned board is not available: ${pin.reason}`, [
          retry, back,
          ui.button({ key: "unpin", text: "Stop pinning", size: "small", onPress: () => projects.unpin(home) }),
        ]),
      ]),
    ])
  }
  return ui.col({ key: "kanban-pin", gap: 12, grow: 1 }, [
    header(meta),
    ui.col({ key: "pin-opening", gap: 8, align: "center", justify: "center", px: 12, py: 24, role: "status" }, [
      ui.row({ key: "pin-status", gap: 8, align: "center" }, [
        ui.loader({ key: "loader", label: "Opening the pinned board" }),
        label("Opening the pinned board", "body", { color: "text-base" }),
      ]),
      ui.row({ key: "pin-actions", gap: 8, wrap: true, justify: "center" }, [retry, back]),
    ]),
  ])
}

function view(m) {
  if (m.shown && m.shown.allBoards) return allBoardsView(m)
  if (m.state.view === "list") return listView(m)
  if (m.state.view === "timeline") return timelineView(m)
  return boardView(m)
}

/**
 * entry: { session, controller }; env: { prefs, now(), actor }.
 * Draws one chat's board panel. Pure: reads the session, controller state and preferences.
 */
function renderPanel(entry, props, env) {
  const { session, controller } = entry
  if (!props || !props.sessionId || !props.directory) {
    return emptyState("no-project", "No project yet", "The board belongs to a project. It appears once this session reports its directory.")
  }
  if (env.shown && env.shown.pinState) return pinScreen(env)
  if (!session.ready()) {
    return ui.row({ key: "loading", gap: 8, align: "center", justify: "center", grow: 1, role: "status" }, [
      ui.loader({ key: "loader", label: "Loading board" }),
      label("Loading board", "body", { color: "text-base" }),
    ])
  }
  // The board really on screen, with its machine and "pinned" (panel.tsx boardLabel); the folder name without Swarm.
  const meta = env.projects && env.home ? env.projects.boardParts(env.home) : { name: core.projectName(props.directory) }
  const error = session.error()
  if (error) {
    return ui.col({ key: "kanban-error", gap: 12, grow: 1 }, [
      header(meta),
      ui.box({ key: "error-wrap", px: 12 }, [
        // panel.tsx 671-693: Diagnose always; with a stored document that does not read, Export raw JSON and Start an
        // empty board (a destructive confirmation). K7 adds Back to this chat's project for a pinned board.
        errorNotice(error, [
          ui.button({ key: "retry", text: "Try again", icon: "refresh", size: "small", onPress: () => controller.actions.retry() }),
          ui.button({ key: "diagnose", text: "Diagnose", size: "small", onPress: () => controller.actions.diagnose() }),
          session.raw() ? ui.button({ key: "export-raw", text: "Export raw JSON", size: "small", onPress: () => controller.actions.exportRaw() }) : null,
          session.raw() ? ui.button({ key: "reset", text: "Start an empty board", size: "small", variant: "danger", onPress: () => controller.actions.resetBoard() }) : null,
          // Another project's board that does not read: return to this chat's own (panel.tsx 671-693).
          env.shown && env.shown.override ? ui.button({ key: "back", text: "Back to this chat's project", size: "small", onPress: () => env.projects.back(env.home) }) : null,
        ]),
      ]),
    ])
  }
  const now = env.now()
  const m = {
    board: session.board(),
    saving: session.saving,
    prefs: env.prefs,
    state: controller.state,
    actions: controller.actions,
    filters: controller.filters(),
    layout: controller.layout(),
    width: props.width,
    mode: core.panelMode(props.width),
    now,
    today: new Date(now),
    swarm: env.swarm,
    projects: env.projects,
    home: env.home,
    shown: env.shown,
    index: env.index,
    openProjectMenu: env.openProjectMenu || (() => {}),
  }
  if (m.state.screen.kind === "detail") return detailView(Object.assign({ detail: controller.detail, actor: env.actor }, m))
  if (m.state.screen.kind === "inbox") return inboxView(m)
  if (m.state.screen.kind === "hooks") return hooksView(m, controller.hooks)
  if (m.state.screen.kind === "settings") return settingsView(Object.assign({ settings: controller.settings }, m))
  return ui.col({ key: "kanban", grow: 1, minH: 0 }, [header(meta, m), toolbar(m), view(m)])
}

/** The memo version for one panel: everything renderPanel reads that can change. */
function panelVersion(entry, props, prefsVersion, now) {
  const mode = core.panelMode(props && props.width)
  const layout = `${mode.tight ? 1 : 0}${mode.shortTabs ? 1 : 0}${mode.stackToolbar ? 1 : 0}${mode.stackBoard ? 1 : 0}:${props && props.width}`
  return [entry.session.revision(), entry.controller.version(), prefsVersion, layout, new Date(now).toDateString()].join("|")
}

module.exports = { panelVersion, renderPanel }
