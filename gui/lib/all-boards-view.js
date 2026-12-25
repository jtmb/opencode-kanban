// All boards (port of src/ui/swarm.tsx `AllBoards`): every project Swarm lists, grouped by machine, each with the
// open, in-progress and done counts from the cross-window index. Choosing one opens its board (lib/projects.js).
// Drawn only while Swarm's contract is in use.
const ui = require("@opencode/ui")
const core = require("./core")
const { emptyState, label } = require("./theme")

function summaryText(summary) {
  if (!summary) return "No board yet"
  const when = new Date(summary.updatedAt)
  const at = isNaN(when.getTime()) ? "" : ` · ${core.monthDay(when)}`
  return `${summary.open} open · ${summary.inProgress} in progress · ${summary.done} done${at}`
}

function allBoardsView(m) {
  const { swarm, projects, home } = m
  // A column: ui.box lays its children out in a row, which put the machines side by side (E-capture 2026-12-19).
  const wrap = (children) => ui.col({ key: "all-boards", grow: 1, minH: 0, scrollY: true, px: 12, pb: 12, role: "region", label: "All boards" }, children)
  if (projects.refreshing()) {
    return wrap([ui.row({ key: "loading", gap: 8, align: "center", py: 12, role: "status" }, [
      ui.loader({ key: "loader", label: "Loading projects" }),
      label("Loading projects", "body", { color: "text-base" }),
    ])])
  }
  const list = swarm.projects()
  if (!list.length) {
    return wrap([emptyState("no-projects", "No projects found", "Check that the servers are connected, then refresh the project list.")])
  }
  const index = m.index ? m.index.read() : {}
  const nodes = []
  for (const p of list) if (nodes.indexOf(p.node) < 0) nodes.push(p.node)
  return wrap(nodes.map((node) => {
    const group = list.filter((p) => p.node === node)
    return ui.col({ key: `node:${node}`, gap: 0, pt: 4, pb: 12 }, [
      label(group[0].nodeName, "title", { key: "node-name", color: "text-strong", wrap: true, shrink: true, pb: 4 }),
      ...group.map((project) => {
        const location = { server: project.node, directory: project.worktree }
        const summary = m.index ? index[m.index.key(project.worktree, project.node)] : undefined
        const text = summaryText(summary)
        const choose = () => projects.select(home, location)
        return ui.frame({
          key: `project:${core.locationKey(location)}`,
          direction: "col",
          gap: 1,
          px: 8,
          py: 8,
          radius: 6,
          hover: "surface-hover",
          focusable: true,
          role: "button",
          label: `Open ${project.name} board, ${text}`,
          // A frame takes the keyboard only through keys/onKey (legacy: a real <button>, swarm.tsx 49).
          keys: ["Enter"],
          onKey: choose,
          onPress: choose,
        }, [
          label(project.name, "title", { key: "name", color: "text-strong", wrap: true, shrink: true }),
          label(project.worktree, "meta", { key: "worktree", color: "text-base", wrap: true, shrink: true }),
          label(text, "meta", { key: "summary", color: "text-weak", wrap: true, shrink: true }),
        ])
      }),
    ])
  }))
}

module.exports = { allBoardsView, summaryText }
