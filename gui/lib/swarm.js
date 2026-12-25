// Swarm's optional `opencode-swarm.nodes` contract, version 2 (plugins/swarm/docs/CONTRACT.md), read by the board.
// Kanban never depends on Swarm: with Swarm absent, off or on another version every reader returns "nothing", and the
// board keeps its Swarm-absent behaviour (legacy src/swarm-contract.ts `useSwarm`). Host-free: the window passes in
// its Contracts and Server services, so tests drive it with fakes.
//
// Version 2 is plain data. Swarm picks how it is delivered at startup:
// - `signal: "live"`: follow `Contracts.Use(id)`; `signal: "event"`: re-read `nodesSnapshot` on the local server
//   whenever `rpc.opencode-swarm.jobs.nodes` fires (always `{ server: "local" }`).
// - `ops: "functions"`: refreshProjects, match and track are functions in the value; `ops: "rpc"`: they are
//   `opencode-swarm.jobs` methods with JSON text in `{ json }`.
const CONTRACT_ID = "opencode-swarm.nodes"
const JOBS_RPC = "opencode-swarm.jobs"
const LOCAL = { server: "local" }
/** Session states the contract reports (legacy src/ui/swarm.tsx). */
const STATES = ["running", "idle", "needs-input", "error", "offline", "unknown"]

const isV2 = (value) => !!value && typeof value === "object" && value.version === 2 && Array.isArray(value.nodes)
/** Swarm follows at most this many chats (plugins/swarm TRACK_LIMIT); the board never asks for more. */
const TRACK_LIMIT = 20
/** A refused follow is asked again only after this long. */
const RETRY_MS = 60000

/**
 * What the board draws from a value: node names, projects and session states. Swarm republishes on every heartbeat
 * and status change (`at`, `executor`), so only a change here may redraw the board. Redrawing on every publish, and
 * clearing the follows with it, made a loop with `track` (each follow republishes) that ran the live panel out of
 * its 64 MB memory limit (owner screenshot, 2026-12-19: "Execution exceeded its memory limit of 67108864 bytes").
 */
function fingerprint(value) {
  if (!isV2(value)) return ""
  return JSON.stringify([
    value.nodes.map((n) => [n.id, n.name]),
    (value.projects || []).map((p) => [p.node, p.nodeName, p.id, p.name, p.worktree]),
    (value.sessions || []).map((s) => [s.server, s.sessionID, s.state]),
  ])
}

/** The output of an `opencode-swarm.jobs` call: `{ json: "<text>" }`, possibly wrapped in the protocol's `{ output }`. */
function jsonOutput(response) {
  if (!response || !response.ok) throw new Error((response && (response.error || (response.json && response.json.message))) || "Swarm did not answer")
  const body = response.json && typeof response.json === "object" ? response.json : {}
  const out = body.output && typeof body.output === "object" ? body.output : body
  return typeof out.json === "string" && out.json ? JSON.parse(out.json) : undefined
}

/**
 * options: { Contracts, Server, changed() } where changed asks the window to redraw.
 * Returns the reader; `version()` changes whenever anything it returns may have changed (for memo versions).
 */
function createSwarm(options) {
  const Contracts = options.Contracts
  const Server = options.Server
  const changed = options.changed || (() => {})
  let live = null
  let snapshot
  let version = 0
  let fetching = false
  let again = false
  let disposed = false
  /** Chats this window asked Swarm to follow: key -> { ok } or { retryAt }. Kept for the window's life. */
  const tracked = new Map()
  let seen = ""
  const bump = () => {
    version++
    changed()
  }
  /** Redraws only when what the board draws changed (see `fingerprint`). */
  const check = () => {
    const next = fingerprint(value())
    if (next === seen) return
    seen = next
    bump()
  }

  try {
    live = Contracts && typeof Contracts.Use === "function" ? Contracts.Use(CONTRACT_ID) : null
  } catch (error) {
    live = null
  }
  const liveValue = () => {
    try {
      if (!live || (typeof live.State === "function" && live.State() !== "active")) return undefined
      const value = live.Get()
      return isV2(value) ? value : undefined
    } catch (error) {
      return undefined
    }
  }

  /** The value in use: the live one when Swarm says to follow it live, else the server snapshot, else the live one. */
  function value() {
    const fromLive = liveValue()
    if (fromLive && fromLive.signal === "live") return fromLive
    if (isV2(snapshot)) return snapshot
    return fromLive
  }

  async function fetchSnapshot() {
    if (disposed || !Server || typeof Server.RpcAsync !== "function") return
    if (fetching) {
      again = true
      return
    }
    fetching = true
    try {
      const next = jsonOutput(await Server.RpcAsync(JOBS_RPC, "nodesSnapshot", {}, LOCAL))
      if (!disposed) {
        snapshot = isV2(next) ? next : undefined
        check()
      }
    } catch (error) {
      // Swarm absent or its server half not loaded: the board stays as it is without Swarm.
    } finally {
      fetching = false
      if (again && !disposed) {
        again = false
        void fetchSnapshot()
      }
    }
  }

  const connections = []
  if (live && live.Changed && typeof live.Changed.Connect === "function") {
    connections.push(live.Changed.Connect(() => {
      const fromLive = liveValue()
      // The event form's live value can be stale: its server snapshot is re-read on the `nodes` event instead.
      if (fromLive && fromLive.signal === "event") return
      check()
    }))
  }
  seen = fingerprint(value())
  if (Server && typeof Server.OnEvent === "function") {
    try {
      const events = Server.OnEvent(`rpc.${JOBS_RPC}.nodes`, LOCAL)
      if (events && typeof events.Connect === "function") connections.push(events.Connect(() => void fetchSnapshot()))
    } catch (error) {
      // No event stream: the first read and the live value still work.
    }
  }
  void fetchSnapshot()

  /** Calls one of the contract's operations in the form the value advertises. */
  async function op(fn, method, args, input) {
    const current = value()
    if (!current) throw new Error("Swarm is not available in this window.")
    if (current.ops === "functions" && typeof current[fn] === "function") return current[fn].apply(current, args)
    const output = jsonOutput(await Server.RpcAsync(JOBS_RPC, method, { json: JSON.stringify(input) }, LOCAL))
    if (output && output.ok === false) throw new Error(output.error || "Swarm refused the request")
    return output
  }

  return {
    /** Whether Swarm's version 2 contract is in use: the project menu, All boards and session states show only then. */
    active: () => !!value(),
    // Never the contract's Generation(): Swarm republishes on every heartbeat, which would redraw the whole board.
    version: () => String(version),
    nodes: () => (value() ? value().nodes : []),
    /** Every listed project, or one node's: { node, nodeName, id, name, worktree }. */
    projects: (node) => {
      const list = value() ? value().projects || [] : []
      return node === undefined ? list : list.filter((project) => project.node === node)
    },
    /** A tracked chat's state; "unknown" is not evidence that it is idle. */
    sessionState: (server, sessionID) => {
      const current = value()
      const found = current && (current.sessions || []).find((s) => s.server === server && s.sessionID === sessionID)
      return found && STATES.includes(found.state) ? found.state : "unknown"
    },
    /**
     * Asks Swarm to follow a linked chat: once per chat for the window's life, at most TRACK_LIMIT chats, and a
     * refused one again only after RETRY_MS. Never redraws by itself (the state arrives in a later value). Never throws.
     */
    track: (server, sessionID, label) => {
      const key = `${server}\n${sessionID}`
      const known = tracked.get(key)
      const now = Date.now()
      if ((known && !(known.retryAt && known.retryAt <= now)) || !value()) return
      if (!known && tracked.size >= TRACK_LIMIT) return
      tracked.set(key, { ok: true })
      Promise.resolve()
        .then(() => op("track", "nodesTrack", [server, sessionID, label], Object.assign({ server, sessionID }, label ? { label } : {})))
        .then((answer) => { if (answer === false) tracked.set(key, { retryAt: Date.now() + RETRY_MS }) },
          () => tracked.set(key, { retryAt: Date.now() + RETRY_MS }))
    },
    /**
     * The node's project that best matches `source` ({ server, directory }), as Swarm judges it: resolves to
     * { best?, by?, candidates } (legacy session-link.tsx 236). Rejects when Swarm is absent or refuses.
     */
    match: (node, source) => op("match", "nodesMatch", [node, source], { node, source }),
    /** Asks Swarm to list projects again. Resolves with the refresh's answer, not with the new list: that reaches the window on the next republish (500 ms). */
    refreshProjects: async (node) => {
      await op("refreshProjects", "nodesRefreshProjects", node === undefined ? [] : [node], node === undefined ? {} : { node })
      await fetchSnapshot()
      check()
    },
    dispose: () => {
      disposed = true
      for (const c of connections) if (c && typeof c.Disconnect === "function") c.Disconnect()
    },
  }
}

module.exports = { CONTRACT_ID, JOBS_RPC, STATES, TRACK_LIMIT, createSwarm, fingerprint, jsonOutput }
