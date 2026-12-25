// The Start session dialog (port of src/ui/session-link.tsx openStartSessionDialog): agent, model and effort choices,
// "Start with goal", an editable prompt, and the start. The server half creates the chat (`startSession`) in the
// calling chat's directory and sends the prompt or the goal; this window then links the chat to the card and opens
// its tab. `createStarter` holds the dialog's state with the host services passed in; `startView` draws it.
//
// With Swarm's contract in use, "Run on" and "Project on node" (legacy NodePicker / ProjectPicker, session-link.tsx
// 475-484) choose another node and one of its listed projects. The choices are then that project's and the chat is still
// linked to the card. A goal there is the prompt itself: that machine's agent cannot read this board's card.
// "Start with goal" is always drawn. When it cannot be used it is off and says why (owner report, 2026-12-21). A goal
// picked while the choices load is turned off by an answer that rules it out, and the reason says so.
const ui = require("@opencode/ui")
const core = require("./core")
const { label } = require("./theme")
const { errorText } = require("./rpc")

const DEFAULT = "default"
const MIN_RUN = 8
const grouped = (value) => String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ",")

/** The words the user added to the default prompt, which the goal carries (session-link.tsx `goalExtra`). */
function goalExtra(card, prompt) {
  const base = core.sessionPrompt(card).trim()
  const edited = prompt.trim()
  if (!edited || edited === base) return ""
  if (!base) return edited
  let prefix = 0
  while (prefix < base.length && prefix < edited.length && base[prefix] === edited[prefix]) prefix++
  let suffix = 0
  while (suffix < base.length - prefix && suffix < edited.length - prefix &&
    base[base.length - 1 - suffix] === edited[edited.length - 1 - suffix]) suffix++
  const cut = prefix >= MIN_RUN ? prefix : 0
  const tail = suffix >= MIN_RUN ? Math.min(suffix, edited.length - cut) : 0
  return edited.slice(cut, edited.length - tail).trim()
}

const modelKey = (m) => `${m.providerID}/${m.id}`

/**
 * options:
 * - editor: the prompt field (a host editor made in setup).
 * - Dialog: SelectAsync for the model list.
 * - changed(): asks the window to redraw.
 * - swarm: the lib/swarm.js reader, optional; the node and project choices show only while it is active.
 */
function createStarter(options) {
  const editor = options.editor
  const changed = options.changed || (() => {})
  const swarm = options.swarm
  let revision = 0
  let token = 0
  /** Bumped by every target change, so a late choices or match answer for an older target is dropped. */
  let targetToken = 0
  let state = { key: undefined, card: undefined, choices: undefined, loading: false, failed: false }
  let picks = { agent: undefined, model: undefined, variant: undefined, goal: false }
  /** The goal was on when the choices ruled it out. */
  let goalDropped = false
  /** The board's own place ({ server, directory }), where the chat to run on, and the choices' loader. */
  let source
  let target
  let loadFor = () => Promise.reject(new Error("no loader"))
  let error
  let busy = false
  let launched = false
  const bump = () => {
    revision++
    changed()
  }
  editor.Changed.Connect(() => {
    if (error) {
      error = undefined
      bump()
    }
  })

  const agents = () => (state.choices ? state.choices.agents : [])
  const models = () => (state.choices ? state.choices.models : [])
  /** The agent shown: the pick, else the host's first primary agent (its default). */
  const agentShown = () => picks.agent || (agents()[0] && agents()[0].id) || ""
  /** The model shown: the pick, else the shown agent's model, else the host default (session-link.tsx 128). */
  function modelShown() {
    const key = picks.model
    if (key) return models().find((m) => modelKey(m) === key)
    const agent = agents().find((a) => a.id === agentShown())
    const fallback = (agent && agent.model) || (state.choices && state.choices.defaultModel)
    return fallback ? models().find((m) => m.providerID === fallback.providerID && m.id === fallback.id) : undefined
  }
  const swarmOn = () => !!(swarm && swarm.active())
  /** The chat starts on the board's own node (and so in the board's own project). */
  const here = () => !target || !source || target.server === source.server
  /**
   * Why the goal cannot be used, or undefined. While the choices load, and when they fail, it can be: the server says so
   * if it cannot run. Only a 404 means that no Kanban answers in that project.
   */
  function goalBlocked() {
    if (state.choices) {
      if (state.choices.goal) return undefined
      return here() ? "This OpenCode has no /goal command." : "Update Kanban on that machine to start with a goal there."
    }
    return state.missing && !here() ? "That project has no Kanban to start a goal with." : undefined
  }
  const goalAvailable = () => !goalBlocked()
  const withGoal = () => picks.goal && goalAvailable()
  function dropBlockedGoal() {
    if (!picks.goal || !goalBlocked()) return
    picks = Object.assign({}, picks, { goal: false })
    goalDropped = true
  }

  /** Loads the choices for the current target; agent, model and effort belong to one target, so they start over. */
  function reload() {
    const mine = token
    const at = ++targetToken
    picks = { agent: undefined, model: undefined, variant: undefined, goal: picks.goal }
    goalDropped = false
    const wanted = target
    if (!wanted || !wanted.directory) {
      state = Object.assign({}, state, { choices: undefined, loading: false, failed: false, missing: false })
      bump()
      return
    }
    state = Object.assign({}, state, { choices: undefined, loading: true, failed: false, missing: false })
    bump()
    Promise.resolve().then(() => loadFor(wanted)).then((choices) => {
      if (mine !== token || at !== targetToken) return
      state = Object.assign({}, state, { choices, loading: false })
      dropBlockedGoal()
      bump()
    }, (reason) => {
      if (mine !== token || at !== targetToken) return
      state = Object.assign({}, state, { loading: false, failed: true, missing: !!reason && reason.status === 404 })
      dropBlockedGoal()
      bump()
    })
  }

  const api = {
    editor,
    /**
     * A fresh dialog for one card of the board `key`. `load(target)` resolves to the server's choices for a target
     * ({ server, directory }); `place` is the board's own ({ server, directory }), where the chat starts by default.
     */
    begin(key, card, load, place) {
      ++token
      state = { key, card, choices: undefined, loading: true, failed: false }
      error = undefined
      busy = false
      launched = false
      source = { server: place.server, directory: place.directory }
      target = { server: place.server, directory: place.directory }
      loadFor = load
      picks = Object.assign({}, picks, { goal: false })
      editor.SetText(core.sessionPrompt(card))
      reload()
    },
    swarmOn,
    here,
    target: () => target,
    source: () => source,
    /** "Run on": the board's own node takes the board's project; another node its best match, until one is chosen. */
    setNode(node) {
      if (!source || typeof node !== "string" || !target || node === target.server) return
      error = undefined
      target = { server: node, directory: node === source.server ? source.directory : "" }
      reload()
      if (node === source.server || !swarm || typeof swarm.match !== "function") return
      const at = targetToken
      const mine = token
      Promise.resolve().then(() => swarm.match(node, source)).then((answer) => {
        const best = answer && answer.best
        if (mine !== token || at !== targetToken || !target || target.directory || !best || best.node !== node) return
        api.setProject(best.worktree)
      }, () => { /* the person can still pick a project */ })
    },
    /** "Project on node": one of the chosen node's listed projects. */
    setProject(directory) {
      if (!target || here() || typeof directory !== "string" || directory === target.directory) return
      if (!api.projects().some((p) => p.worktree === directory)) return
      error = undefined
      target = { server: target.server, directory }
      reload()
    },
    /** The nodes Swarm lists, and the chosen node's projects. */
    nodes: () => (swarmOn() ? swarm.nodes() : []),
    projects: () => (swarmOn() && target ? swarm.projects(target.server) : []),
    key: () => state.key,
    card: () => state.card,
    state: () => state,
    picks: () => picks,
    error: () => error,
    busy: () => busy,
    agents,
    agentShown,
    modelShown,
    goalAvailable,
    goalBlocked,
    goalDropped: () => goalDropped,
    withGoal,
    setAgent(value) {
      if (typeof value !== "string" || value === agentShown()) return
      // Reselecting the host's default agent clears the pick, so the default is never sent as an override.
      const fallback = agents()[0] && agents()[0].id
      // An effort chosen for the agent's model no longer applies once the agent (and so its model) changes.
      if (!picks.model) picks = Object.assign({}, picks, { variant: undefined })
      picks = Object.assign({}, picks, { agent: value === fallback ? undefined : value })
      bump()
    },
    /** The model list (a searchable select with provider groups), then the pick; "Host default" clears it. */
    async pickModel(Dialog) {
      const mine = token
      const shown = modelShown()
      const fallback = state.choices && state.choices.defaultModel
      const picked = await Dialog.SelectAsync({
        title: "Model",
        placeholder: "Search models",
        value: shown ? modelKey(shown) : DEFAULT,
        options: [{
          value: DEFAULT,
          label: "Host default",
          description: fallback ? `${fallback.providerID}/${fallback.id}` : "The server did not report a default model.",
        }].concat(models().map((m) => ({ value: modelKey(m), label: m.name, group: m.providerID, description: modelKey(m) }))),
      })
      if (mine !== token || !picked) return
      if (picked === DEFAULT) picks = Object.assign({}, picks, { model: undefined, variant: undefined })
      else if (models().some((m) => modelKey(m) === picked)) {
        picks = Object.assign({}, picks, { model: picked, variant: shown && modelKey(shown) === picked ? picks.variant : undefined })
      }
      bump()
    },
    setVariant(value) {
      const shown = modelShown()
      if (!shown) return
      // Choosing an effort pins the shown model, so a late default can never move it (session-link.tsx 520-526).
      picks = Object.assign({}, picks, { model: modelKey(shown), variant: value === DEFAULT ? undefined : value })
      bump()
    },
    setGoal(on) {
      if (on && goalBlocked()) return
      picks = Object.assign({}, picks, { goal: !!on })
      bump()
    },
    preview() {
      if (here()) return core.cardGoalPreview(state.card, goalExtra(state.card, editor.Text()))
      const length = editor.Text().trim().length
      return { length, limit: core.GOAL_LIMIT, over: length - core.GOAL_LIMIT, clipped: false }
    },
    clearPrompt() {
      editor.SetText("")
      bump()
    },

    /**
     * Starts the chat (session-link.tsx `start`). `run(input, target)` is the server's startSession, or the target
     * project's targetStart; it resolves to { sessionID, goalError? }, or { draft: true } when it could only open a
     * draft there. `link(sessionID, target)` links the chat to the card and resolves true when linked;
     * `open(sessionID, target)` opens its tab. Resolves to the toast to show, or undefined when an error stays in the
     * dialog or the dialog was replaced meanwhile (nothing to close or report).
     */
    async start(run, link, open, close) {
      if (busy || launched || !state.card) return undefined
      const card = state.card
      const where = target
      // Another node needs one of its listed projects (legacy: "Choose a project on the selected node first.").
      if (where && !here() && (!where.directory || !api.projects().some((p) => p.worktree === where.directory))) {
        error = "Choose a project on the selected node first."
        bump()
        return undefined
      }
      const prompt = editor.Text().trim()
      if (!prompt && !(withGoal() && here())) {
        error = "Write a prompt first."
        bump()
        return undefined
      }
      const goal = !withGoal() ? undefined : here() ? core.cardGoal(card, goalExtra(card, editor.Text())) : prompt
      if (goal && goal.length > core.GOAL_LIMIT) {
        error = `The goal is ${goal.length} characters${here() ? " with its Kanban rules" : ""}; the limit is ${core.GOAL_LIMIT}. Shorten the prompt${here() ? " or the card title" : ""}.`
        bump()
        return undefined
      }
      const mine = token
      busy = true
      error = undefined
      bump()
      try {
        const shown = modelShown()
        // Displayed defaults never become overrides; picking an effort alone pins the displayed model.
        const model = (picks.model !== undefined || picks.variant !== undefined) && shown
          ? Object.assign({ providerID: shown.providerID, id: shown.id }, picks.variant ? { variant: picks.variant } : {})
          : undefined
        const input = { title: card.title, text: goal || prompt, goal: !!goal }
        if (picks.agent) input.agent = picks.agent
        if (model) input.model = model
        const result = await run(input, where)
        // Once a chat exists, even an old button callback must not launch it again.
        if (mine === token) launched = true
        // A draft cannot be linked: say so, and send nothing more (legacy startSession's draft fallback).
        if (result && result.draft) {
          return mine === token ? { variant: "default", title: "Opened a draft", description: "Send it yourself; a draft cannot be linked to the card." } : undefined
        }
        let linked = false
        let opened = false
        if (mine === token && close) close()
        try { opened = open(result.sessionID, where) !== false } catch { /* report below */ }
        try { linked = await link(result.sessionID, where) } catch { /* offer link-only retry */ }
        // A dialog dismissed and reopened (or replaced) meanwhile is not closed or toasted by this older start.
        if (mine !== token) return undefined
        if (!linked || !opened) return {
          variant: "error", title: "Session started",
          description: [
            !opened && "Could not open its tab.",
            !linked && "Could not confirm the link to the original card.",
            result.goalError && `Goal not set: ${result.goalError}`,
          ].filter(Boolean).join(" "),
          ...(!linked ? { actions: [{ label: "Retry link", run: () => link(result.sessionID, where, true) }] } : {}),
        }
        return result.goalError
          ? { variant: "error", title: "The chat opened without its goal", description: result.goalError }
          : { variant: "success", title: "Session started", description: card.title }
      } catch (failure) {
        if (mine !== token) return undefined
        error = errorText(failure)
        throw failure
      } finally {
        if (mine === token) {
          busy = launched
          bump()
        }
      }
    },
    version: () => `${revision}`,
  }
  return api
}

function labelled(key, text, control) {
  return ui.col({ key, gap: 4, minW: 0 }, [label(text, "meta", { key: "label", color: "text-weak" }), control])
}

/** starter: createStarter; actions: { start(), cancel(), pickModel() }. */
function startView(starter, actions) {
  const state = starter.state()
  const picks = starter.picks()
  const card = starter.card()
  const agents = starter.agents()
  const shown = starter.modelShown()
  const fallback = state.choices && state.choices.defaultModel
  const busy = starter.busy()
  const error = starter.error()
  const preview = starter.withGoal() ? starter.preview() : undefined
  const blocked = starter.goalBlocked()
  const swarmOn = starter.swarmOn()
  const target = starter.target()
  const nodes = swarmOn ? starter.nodes() : []
  const nodeProjects = swarmOn && !starter.here() ? starter.projects() : []
  // Where the chat runs (legacy NodePicker "Run on" and ProjectPicker "Project on node").
  const where = swarmOn && target && nodes.length ? [
    labelled("node", "Run on", ui.select({
      key: "node-select",
      label: "Run on",
      value: target.server,
      disabled: busy,
      // The board's own node may be missing from an older snapshot; it is still where the board's chat runs.
      options: (nodes.some((n) => n.id === starter.source().server) ? [] : [{ value: starter.source().server, label: "This computer" }])
        .concat(nodes.map((n) => ({ value: n.id, label: n.healthy === false ? `${n.name} (not responding)` : n.name }))),
      onChange: (event) => starter.setNode(event && event.value),
    })),
    starter.here()
      ? null
      : labelled("project", "Project on node", nodeProjects.length
        ? ui.select({
          key: "project-select",
          label: "Project on node",
          value: target.directory || DEFAULT,
          disabled: busy,
          options: (target.directory ? [] : [{ value: DEFAULT, label: "Choose a project" }])
            // An option has only value and label: a name shared by two projects is told apart by its folder.
            .concat(nodeProjects.map((p) => ({ value: p.worktree, label: nodeProjects.filter((q) => q.name === p.name).length > 1 || !p.name ? p.worktree : p.name }))),
          onChange: (event) => { if (event && event.value !== DEFAULT) starter.setProject(event.value) },
        })
        : label("Swarm lists no projects on this node.", "meta", { key: "no-projects", color: "text-weak", role: "status" })),
  ] : []
  const controls = [
    ...where,
    labelled("agent", "Agent", ui.select({
      key: "agent-select",
      label: "Agent",
      value: starter.agentShown() || DEFAULT,
      disabled: !agents.length,
      options: agents.length ? agents.map((a) => ({ value: a.id, label: a.name })) : [{ value: DEFAULT, label: "Host default agent" }],
      onChange: (event) => starter.setAgent(event && event.value),
    })),
    // A button opens the searchable model list. Neutral, so it reads as a control beside the selects; a leading
    // chevron (the only icon place a button has) read as "⌄ Swift 2".
    labelled("model", "Model", ui.button({
      key: "model-button",
      text: shown ? shown.name : fallback ? `${fallback.providerID}/${fallback.id}` : "Host default",
      variant: "neutral",
      size: "small",
      label: `Model: ${shown ? shown.name : "Host default"}`,
      disabled: !state.choices || !state.choices.models.length,
      onPress: () => actions.pickModel(),
    })),
    shown && shown.variants.length
      ? labelled("effort", "Effort", ui.select({
        key: "effort-select",
        label: "Effort",
        value: picks.variant || DEFAULT,
        options: [{ value: DEFAULT, label: "Default" }].concat(shown.variants.map((v) => ({ value: v, label: v }))),
        onChange: (event) => starter.setVariant(event && event.value),
      }))
      : null,
    labelled("goal", "Goal", ui.row({ key: "goal-row", gap: 6, align: "center" }, [
        ui.switch({ key: "goal-switch", label: "Start with goal", checked: picks.goal, disabled: busy || !!blocked, onChange: (event) => starter.setGoal(event && typeof event.checked === "boolean" ? event.checked : !picks.goal) }),
        label("Start with goal", "meta", { key: "goal-text", color: "text-weak" }),
      ])),
  ]
  // The host's large dialog frame draws only the body: the app's dialog header gives the title, the description and
  // the close button, 16 in from the frame, and the body keeps the same 16 (Desktop 2.6.4 capture, 2026-12-19).
  return ui.col({ key: "start", h: "full", minH: 0 }, [
    ui.dialogHeader({
      key: "header",
      title: "Start a session from this card",
      description: swarmOn && nodes.length
        ? "Choose where to start the chat. It receives the prompt below and is linked to this card."
        : "A new chat opens in this project and receives the prompt below. It is linked to the card.",
      wrapTitle: true,
    }),
    // What does not fit scrolls; the message, Cancel and Start session stay in view below it.
    ui.col({ key: "body", px: 16, pt: 8, pb: 8, gap: 12, grow: 1, minH: 0, scrollY: true }, startBody()),
    ui.col({ key: "foot", px: 16, pt: 4, pb: 16, gap: 12, shrink: false }, startFoot()),
  ])

  function startBody() {
    return [
    // Top-aligned, so every label sits on one line whatever the height of its control.
    ui.row({ key: "choices", gap: 16, wrap: true, align: "start" }, controls),
    preview
      ? ui.col({ key: "goal-info", gap: 4 }, [
        label(starter.here()
          ? `The goal is card ${card.id}, with the Kanban goal rules for this card and its subtasks. The prompt below is added only if you change it.`
          : "The goal is the prompt below. The agent on that machine cannot read this board, so it gets no card rules.", "meta", { key: "goal-explain", color: "text-weak", wrap: true }),
        ui.row({ key: "goal-meter", gap: 8, align: "center", wrap: true }, [
          label(`Goal ${grouped(preview.length)} / ${grouped(preview.limit)} characters${preview.clipped ? ` · ${grouped(preview.shortened)} shortened from ${grouped(preview.raw)}` : ""}`, "meta", { key: "meter", color: preview.over > 0 ? "status-danger" : "text-weak" }),
          preview.over > 0 && starter.here() ? ui.button({ key: "reference-card", text: "Reference the card instead", size: "small", variant: "ghost", onPress: () => starter.clearPrompt() }) : null,
        ]),
      ])
      : null,
    blocked ? label(`Start with goal ${starter.goalDropped() ? "was turned off: it cannot" : "cannot"} be used here. ${blocked}`, "meta", { key: "goal-blocked", color: "text-weak", wrap: true, role: "status" }) : null,
    state.loading ? label("Loading agents and models…", "meta", { key: "loading", color: "text-weaker", role: "status" }) : null,
    state.failed ? label("Some choices could not be loaded. You can still start with the defaults.", "meta", { key: "failed", color: "text-weak", role: "status" }) : null,
    // The prompt takes the dialog's width and the height left over.
    ui.col({ key: "prompt", gap: 4, w: "full", grow: 1, minH: 184, shrink: false }, [
      label("Prompt", "meta", { key: "label", color: "text-weak" }),
      ui.field({ key: "prompt-field", editor: starter.editor, label: "Prompt", multiline: true, w: "full", grow: 1, minH: 160 }),
    ]),
    ]
  }

  function startFoot() {
    return [
    error
      ? label(error, "meta", { key: "error", color: "status-danger", wrap: true, role: "alert" })
      : label("The chat's title is the card's title.", "meta", { key: "help", color: "text-weaker" }),
    ui.row({ key: "footer", gap: 8, justify: "end" }, [
      ui.button({ key: "cancel", text: "Cancel", variant: "ghost", disabled: busy, onPress: () => actions.cancel() }),
      ui.button({ key: "start-session", text: busy ? "Starting…" : "Start session", variant: "contrast", disabled: busy, onPress: () => actions.start() }),
    ]),
    ]
  }
}

module.exports = { createStarter, goalExtra, startView }
