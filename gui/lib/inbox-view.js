// The notifications screen (port of src/ui/inbox.tsx): assignments and @mentions, unread first. A row press marks it
// read and opens its card; `Mark read` and `Mark all read` change only the read state, through `mutate`.
const ui = require("@opencode/ui")
const core = require("./core")
const { FONT, emptyState, label } = require("./theme")

function rowNode(m, n) {
  const unread = !n.readAt
  return ui.row({ key: `notification:${n.id}`, gap: 8, align: "center", px: 8, py: 6, radius: 6, hover: "surface-hover", role: "listitem" }, [
    unread
      ? ui.box({ key: "dot", w: 6, h: 6, radius: 3, fill: "border-focus", shrink: false, label: "Unread" })
      : ui.box({ key: "dot", w: 6, h: 6, shrink: false }),
    // A real button, as the legacy row's <button>: it takes focus, and the list's focus group presses it with Space or
    // Return (contract 1.7 `focusGroup`).
    ui.frame({
      key: "open",
      grow: 1,
      minW: 0,
      radius: 4,
      role: "button",
      focusable: true,
      label: core.describeNotification(m.board, n),
      onPress: () => m.actions.openNotification(n.id, n.cardId),
    }, [label(core.describeNotification(m.board, n), "body", { color: unread ? "text-base" : "text-weak", wrap: true })]),
    label(core.relativeTime(n.at, m.now), "meta", { key: "time", color: "text-weaker", noWrap: true }),
    unread
      ? ui.button({ key: "mark-read", text: "Mark read", icon: "check", size: "small", variant: "ghost-muted", onPress: () => m.actions.markRead(n.id) })
      : null,
  ])
}

/** m: { board, actions, now } (panel.js). */
function inboxView(m) {
  const list = core.sortedNotifications(m.board)
  const count = core.unread(m.board).length
  return ui.col({ key: "inbox", grow: 1, minH: 0 }, [
    ui.row({ key: "inbox-header", gap: 8, align: "center", px: 12, pt: 12, pb: 8 }, [
      ui.iconButton({ key: "back", icon: "arrow-left", size: "small", variant: "ghost-muted", label: "Back to the board", help: "Back to the board", onPress: () => m.actions.back() }),
      ui.text("Notifications", Object.assign({ key: "title", color: "text-strong" }, FONT.screen)),
      label(`${count} unread`, "meta", { key: "meta", color: "text-weaker" }),
      ui.spacer({ key: "gap" }),
      ui.button({ key: "mark-all", text: "Mark all read", size: "small", variant: "contrast", disabled: !count, onPress: () => m.actions.markAllRead() }),
    ]),
    // One Tab stop for the rows; Up and Down move between their controls. The empty state stays inside the list
    // region, as in the legacy fallback.
    ui.frame({ key: "notifications", direction: "col", grow: 1, minH: 0, scrollY: true, px: 12, pb: 8, role: "list", label: "Notifications", focusGroup: true },
      list.length
        ? list.map((n) => rowNode(m, n))
        : [emptyState("inbox-empty", "No notifications", "Assignments and @mentions on cards appear here.")]),
  ])
}

module.exports = { inboxView }
