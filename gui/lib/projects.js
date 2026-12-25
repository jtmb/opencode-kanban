// Choosing which project's board a chat's panel shows (port of src/ui/panel.tsx 50-329): the Project menu, pins and
// All boards. Each chat's panel starts on its own project's board; with Swarm's contract in use (lib/swarm.js) the
// owner can open another listed project's board, on this computer or another Swarm machine, and pin one per project.
//
// A board is always read through a chat that belongs to its project: the server half answers only for its own
// project's chats (src/index.ts `resolve`). So opening another project borrows that project's newest chat on that
// server, as legacy did, and says "Open a session in that project before opening its board." when it has none.
// Host-free: the window passes Sessions, the Swarm reader, preferences, toasts and a scheduler.
const core = require("./core")

/** The visible name of a location: the verified Swarm project name, else the folder name, with its machine. */
function projectParts(swarm, location) {
  const projects = swarm && swarm.active() ? swarm.projects() : []
  const matched = projects.find((p) => core.locationKey({ server: p.node, directory: p.worktree }) === core.locationKey(location))
  const name = matched && typeof matched.name === "string" ? matched.name.trim() : ""
  // A matched name that looks like a path, URL or account is never shown (legacy projectLabel).
  const display = name && !/[/\\]/.test(name) && !name.includes("://") && !name.includes("@") ? name : core.projectName(location.directory)
  const node = matched ? matched.nodeName : (swarm && swarm.active() ? (swarm.nodes().find((n) => n.id === location.server) || {}).name : undefined)
  return { node: node || "", name: display }
}
const projectLabel = (swarm, location) => {
  const { node, name } = projectParts(swarm, location)
  return [node, name].filter(Boolean).join(" · ")
}

/**
 * options:
 * - swarm: the lib/swarm.js reader;
 * - Sessions: the host's Sessions service (List({ server, directory }));
 * - prefs: { get(), set(next) } (legacy prefs, with `pins`);
 * - toast: { success(title), error(title, description) };
 * - changed(): asks for a redraw; defer(fn): runs fn after the current draw;
 * - ownServer(): the key Swarm lists the machine this window works with under ("local" for this computer).
 */
function createProjects(options) {
  const { swarm, Sessions, prefs, toast } = options
  const changed = options.changed || (() => {})
  const defer = options.defer || ((fn) => Promise.resolve().then(fn))
  const ownServer = options.ownServer || (() => "local")
  /**
   * The server a board is read through: "" for this window's own server, as a chat's own board is, so a project on
   * this computer has one board session, one index entry and its file actions however it was opened (review
   * 2026-12-19: "local" made it a second machine and a second copy).
   */
  const boardServer = (server) => (!server || server === ownServer() ? "" : server)
  /** Per chat (its board key): { override?, pinState?, settled, failedAt, ticket, allBoards }. */
  const homes = new Map()
  let refreshing = false
  /** Swarm's project list has been refreshed once (legacy projectsReady): an empty list then means "not listed". */
  let projectsReady = false
  /** The running refresh, shared by every caller until it settles. */
  let refreshRun = null
  let firstRefresh = false
  /** The project list as a pin resolution sees it, one line per project. */
  const projectPrint = () => (swarm.active() ? swarm.projects() : []).map((p) => `${p.node}\u0000${p.worktree}\u0000${p.id}`).join("\n")
  /**
   * What a failed pin depended on: Swarm arriving, the first refresh, and the project list itself. A refresh's
   * answer is not the list (the executor republishes it 500 ms later, and the board redraws on that), so a failed pin
   * resolves again once per new list, not when the refresh's promise resolves (review 2 note 1, 2026-12-19).
   */
  const swarmState = () => `${swarm.active() ? 1 : 0}|${projectsReady ? 1 : 0}|${projectPrint()}`
  let version = 0
  const bump = () => {
    version++
    changed()
  }
  const stateOf = (home) => {
    let st = homes.get(home.key)
    if (!st) homes.set(home.key, (st = { override: undefined, pinState: undefined, settled: "", ticket: 0, allBoards: false }))
    return st
  }
  const pinOf = (home) => core.pinnedBoard(prefs.get(), home.location)
  const pinKey = (home) => {
    const target = pinOf(home)
    return target ? `${core.locationKey(home.location)}\n${core.locationKey(target)}` : ""
  }

  /** The newest top-level chat of a listed project on its server; throws the reason it cannot be opened. */
  function projectSession(location) {
    if (!swarm.active()) throw new Error("Swarm is not available in this window.")
    const project = swarm.projects(location.server).find((p) => core.locationKey({ server: p.node, directory: p.worktree }) === core.locationKey(location))
    if (!project) throw new Error("That project is no longer listed.")
    const listed = Sessions && typeof Sessions.List === "function" ? Sessions.List({ server: location.server, directory: location.directory }) || [] : []
    const fits = (s) => s && s.id && !s.parentId && (project.id === "global"
      ? core.locationKey({ server: location.server, directory: s.directory || "" }) === core.locationKey(location)
      : s.projectId === project.id)
    const session = listed.filter(fits).sort((a, b) => (b.updated || 0) - (a.updated || 0))[0]
    if (!session) throw new Error("Open a session in that project before opening its board.")
    return { location, sessionId: session.id, directory: session.directory || location.directory, server: boardServer(location.server) }
  }

  function selectBoard(home, next) {
    const st = stateOf(home)
    st.ticket++
    st.override = next
    st.pinState = undefined
    st.allBoards = false
    bump()
  }

  function resolvePin(home) {
    const st = stateOf(home)
    const target = pinOf(home)
    const key = pinKey(home)
    st.ticket++
    if (!target || core.locationKey(home.location) === core.locationKey(target)) {
      st.settled = key
      st.pinState = undefined
      return
    }
    try {
      st.override = Object.assign(projectSession(target), { pinned: true })
      st.pinState = undefined
      st.settled = key
    } catch (error) {
      st.override = undefined
      st.pinState = { status: "failed", target, reason: error && error.message ? error.message : String(error) }
      st.settled = key
      st.failedAt = swarmState()
    }
  }

  const api = {
    version: () => `${version}|${swarm.version()}|${refreshing ? 1 : 0}`,
    refreshing: () => refreshing,
    label: (location) => projectLabel(swarm, location),

    /**
     * What one chat's panel shows now: { board: { sessionId, directory, server }, override?, pinState?, allBoards }.
     * Applies the chat's pin once per pin (legacy panel.tsx 226-267); a pin waits for Swarm's first project list.
     */
    view(home) {
      const st = stateOf(home)
      const target = pinOf(home)
      const key = pinKey(home)
      if (!target) {
        st.pinState = undefined
        if (st.override && st.override.pinned) {
          // Removed in another window: the old board is no longer remembered.
          st.override = undefined
          st.settled = ""
        }
      } else if (st.settled !== key || (st.pinState && st.pinState.status === "failed" && st.failedAt !== swarmState())) {
        st.settled = "" // a failed pin is resolved afresh
        if (st.override && !st.override.pinned) {
          st.settled = key // a board chosen by hand is not changed by a later pin
        } else if (!swarm.active()) {
          // Fails closed at once, "Swarm is not available in this window." (legacy panel.tsx 240-243); it is tried
          // again when Swarm arrives.
          resolvePin(home)
        } else if (!projectsReady && !swarm.projects().length) {
          // Waits for the first project refresh instead of reporting a valid pin as missing (legacy 261-265).
          st.override = undefined
          st.pinState = { status: "opening", target }
          if (!firstRefresh) {
            firstRefresh = true
            defer(() => void api.refresh())
          }
        } else {
          const at = key
          defer(() => {
            if (pinKey(home) !== at || stateOf(home).settled === at) return
            resolvePin(home)
            bump()
          })
          st.pinState = { status: "opening", target }
        }
      }
      // A Swarm that goes away takes its boards with it (legacy panel.tsx 111-123).
      if (!swarm.active() && st.override) {
        const pinned = st.override.pinned
        st.override = undefined
        st.allBoards = false
        if (pinned && target) {
          st.pinState = { status: "failed", target, reason: "Swarm is not available in this window." }
          st.settled = key
          st.failedAt = swarmState()
        }
      }
      const board = st.override
        ? { sessionId: st.override.sessionId, directory: st.override.directory, server: st.override.server }
        : { sessionId: home.sessionId, directory: home.location.directory, server: "" }
      return { board, override: st.override, pinState: st.pinState, allBoards: st.allBoards && swarm.active(), location: st.override ? st.override.location : home.location }
    },

    /** The header's label for the board on screen, with "pinned" when it is the remembered one. */
    /** The same board in parts, for a header that puts the project first and its machine after it. */
    boardParts(home) {
      const st = stateOf(home)
      const parts = projectParts(swarm, st.override ? st.override.location : home.location)
      return { name: parts.name, where: [parts.node, st.override && st.override.pinned ? "pinned" : ""].filter(Boolean).join(" · "), full: api.boardLabel(home) }
    },
    boardLabel(home) {
      const st = stateOf(home)
      const shown = st.override ? st.override.location : home.location
      return [projectLabel(swarm, shown), st.override && st.override.pinned ? "pinned" : ""].filter(Boolean).join(" · ")
    },

    /** Opens a listed project's board, or this chat's own when it is this chat's project. */
    select(home, location) {
      if (core.locationKey(home.location) === core.locationKey(location)) {
        stateOf(home).settled = pinKey(home)
        selectBoard(home, undefined)
        return true
      }
      try {
        const next = projectSession(location)
        stateOf(home).settled = pinKey(home)
        selectBoard(home, next)
        return true
      } catch (error) {
        toast.error("Could not open that project's board", error && error.message ? error.message : String(error))
        return false
      }
    },
    back(home) {
      stateOf(home).settled = pinKey(home)
      selectBoard(home, undefined)
    },
    pin(home) {
      const st = stateOf(home)
      if (!st.override) return
      prefs.set(core.pinBoard(prefs.get(), home.location, st.override.location))
      st.override = Object.assign({}, st.override, { pinned: true })
      st.settled = pinKey(home)
      toast.success(`Pinned ${core.projectName(st.override.location.directory)}`)
      bump()
    },
    unpin(home) {
      const st = stateOf(home)
      prefs.set(core.pinBoard(prefs.get(), home.location))
      st.settled = ""
      if (st.pinState || (st.override && st.override.pinned)) selectBoard(home, undefined)
      toast.success("Stopped pinning")
      bump()
    },
    retryPin(home) {
      void api.refresh()
      stateOf(home).settled = ""
      resolvePin(home)
      bump()
      // The project may be listed only by the refresh this press started. That list reaches the window later, and
      // view() resolves the failed pin again once per new list (swarmState), so one press is enough (legacy re-ran its
      // pin effect after every refresh; review 2 note 1, 2026-12-19).
    },
    setAllBoards(home, on) {
      const st = stateOf(home)
      st.allBoards = !!on && swarm.active()
      bump()
    },
    /** Refreshes Swarm's project list; a call while one runs shares it. Always resolves (a failure is a toast). */
    refresh() {
      if (refreshRun) return refreshRun
      if (!swarm.active()) return Promise.resolve()
      refreshing = true
      bump()
      const run = (async () => {
        try {
          await swarm.refreshProjects()
        } catch (error) {
          toast.error("Could not refresh projects", error && error.message ? error.message : String(error))
        } finally {
          refreshing = false
          projectsReady = true
          bump()
        }
      })()
      // Cleared after it settles, by identity: a refresh that fails synchronously settles before this line runs.
      refreshRun = run
      void run.then(() => {
        if (refreshRun === run) refreshRun = null
      })
      return run
    },

    /** The Project menu's items (legacy panel.tsx 289-308), for Menu.OpenAsync. */
    menuItems(home) {
      const st = stateOf(home)
      const pinned = pinOf(home)
      const items = [
        // Menu.OpenAsync items take `enabled`, as the card and filter menus do (controller.js).
        { id: "back", title: "Back to this chat's project", enabled: !!st.override },
        {
          id: pinned ? "unpin" : "pin",
          title: pinned ? `Stop pinning ${core.projectName(pinned.directory)}` : `Pin this board for ${core.projectName(home.location.directory)}`,
          enabled: !!pinned || !!st.override,
        },
        { id: "refresh", title: refreshing ? "Refreshing projects…" : "Refresh projects", enabled: !refreshing },
      ]
      const projects = swarm.projects()
      const nodes = []
      for (const p of projects) if (nodes.indexOf(p.node) < 0) nodes.push(p.node)
      for (const node of nodes) {
        const group = projects.filter((p) => p.node === node)
        items.push({ kind: "group", title: group[0].nodeName })
        for (const p of group) items.push({ id: `project:${core.locationKey({ server: p.node, directory: p.worktree })}`, title: `${p.name} — ${p.worktree}` })
      }
      return items
    },
    /** Runs a picked Project menu item. */
    pick(home, id) {
      if (!id) return
      if (id === "back") return api.back(home)
      if (id === "pin") return api.pin(home)
      if (id === "unpin") return api.unpin(home)
      if (id === "refresh") return void api.refresh()
      if (id.startsWith("project:")) {
        const key = id.slice("project:".length)
        const project = swarm.projects().find((p) => core.locationKey({ server: p.node, directory: p.worktree }) === key)
        if (project) api.select(home, { server: project.node, directory: project.worktree })
      }
    },
  }
  return api
}

module.exports = { createProjects, projectLabel }
