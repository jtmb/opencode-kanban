---
{"updated":"2026-12-20","id":"kanban-sidebar-board-up-top","kind":"decision","origin":"user-instruction","version":1,"sources":["gui/init.js","gui/lib/sidebar-rows.js","gui/plugin.toml"],"tags":["sidebar","desktop"],"owner":"opencode-memory","scope":"repo","verified":"2026-12-20","title":"Sidebar shortcuts continue built-in actions"}
---

# Desktop sidebar shortcuts continue the built-in actions below Automations

The owner chose three separate rows, draggable into order, not a detached group. Desktop 2.6.6 lays sidebar.header out horizontally and sidebar.footer below sessions. Use sidebar.section below Automations, matching the host action spacing (31 points between row starts), text and icon insets. Reveal the drag grip only on hover. Keep the action and grip siblings: a nested drag target consumes the click. Each package can run alone. The first active renderer (Kanban, Secrets, Assistant) owns its own global sidebar-order value; only the three plugin shortcuts participate.
