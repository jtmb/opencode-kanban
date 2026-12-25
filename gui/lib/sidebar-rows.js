// Vendored in Kanban, Secrets and Assistant. Each plugin can run alone.
// Desktop lays header contributions out horizontally. One section owns the
// vertical stack so drag sources and targets share the same plugin boundary.
const ui = require("@opencode/ui")
const rows = [
  { id: "opencode-kanban", key: "sidebar-board", name: "Board", icon: "task" },
  { id: "opencode-secrets", key: "sidebar-secrets", name: "Secrets", icon: "lock" },
  { id: "opencode-assistant", key: "assistant", name: "Assistant", icon: "brain" },
]
const group = "veyra-sidebar"

function sidebarRows(ctx, id, open) {
  const saved = ctx.GetService("Store").Value("sidebar-order", [])
  const contracts = ctx.GetService("Contracts")
  const own = { open }
  const peers = {}
  let slot
  const refresh = () => { if (slot) slot.Refresh() }
  saved.Changed.Connect(refresh)
  if (contracts && typeof contracts.Provide === "function" && typeof contracts.Use === "function") {
    contracts.Provide(id + ".sidebarRow", own)
    for (const row of rows) {
      if (row.id === id) continue
      const peer = contracts.Use(row.id + ".sidebarRow")
      if (!peer || typeof peer.Get !== "function") continue
      peers[row.id] = peer
      peer.Changed.Connect(refresh)
    }
  }
  function action(key) {
    const source = key === id ? own : peers[key] && peers[key].Get()
    return source && typeof source.open === "function" ? source : null
  }
  function active() {
    return rows.filter(row => action(row.id))
  }
  function order() {
    const value = saved.Get()
    const keys = rows.map(row => row.id)
    const valid = Array.isArray(value) ? value.filter((k, i) => keys.includes(k) && value.indexOf(k) === i) : []
    return valid.concat(keys.filter(k => !valid.includes(k)))
  }
  function drop(event, target) {
    const list = active()
    if (!event || event.group !== group || list[0].id !== id || event.data === target ||
        !list.some(row => row.id === event.data) || !list.some(row => row.id === target)) return
    const keys = order()
    const from = keys.indexOf(event.data)
    const to = keys.indexOf(target)
    const after = event.placement === "after" || (event.placement !== "before" && from < to)
    keys.splice(from, 1)
    keys.splice(keys.indexOf(target) + (after ? 1 : 0), 0, event.data)
    saved.Set(keys)
  }
  function render() {
    const list = active()
    // A fixed priority, independent of the user's display order, keeps the
    // owner of the preference stable when the first row is moved.
    if (list[0].id !== id) return null
    const keys = order()
    list.sort((a, b) => keys.indexOf(a.id) - keys.indexOf(b.id))
    // Desktop 2.6.6 puts 10pt before the section vs 3pt between actions.
    return ui.col({ key: "shortcuts", w: "full", mt: -7, gap: 3 }, list.map(row => {
      const single = list.length === 1
      const button = ui.frame({
        key: row.key, grow: 1, direction: "row", h: 28, px: 8, gap: 8, align: "center",
        role: "button", focusable: true, radius: 6, press: "surface-press",
        label: row.name, help: row.name,
        onPress: () => {
          const current = action(row.id)
          if (current) return current.open()
        },
      }, [
        ui.icon(row.icon, { size: 16, color: "text-faint" }),
        ui.text(row.name, { size: 13, weight: 440, lineHeight: 16, color: "text-faint" }),
      ])
      // Desktop gives pointer-down to the innermost interactive node. Keep
      // the hover-only grip beside the action so a click is never swallowed.
      const line = ui.frame({ key: "line-" + row.key, direction: "row", w: "full", h: 28,
        radius: 6, hoverGroup: true, hover: "surface-hover" }, [
        button,
        single ? null : ui.dragItem({
          key: "move-" + row.key, group, w: 32, h: 28, data: row.id,
          label: "Move " + row.name, help: "Drag to reorder " + row.name,
        }, [ui.row({ w: 32, h: 28, align: "center", justify: "center", revealOnHover: true }, [
          ui.icon("chevron-grabber-vertical", { size: 16, color: "text-faint" }),
        ])]),
      ])
      if (single) return line
      return ui.dropZone({
        key: "drop-" + row.key, group, w: "full", label: "Drop at " + row.name,
        onDrop: event => drop(event, row.id),
      }, [line])
    }))
  }
  slot = ctx.AddSlot({ id: "sidebar", at: "sidebar.section", order: 21, render })
}
module.exports = { sidebarRows }
