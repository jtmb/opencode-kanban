const ui = require("@opencode/ui")
const core = require("./core")
const { label, inputField } = require("./theme")

const triggers = {
  "card.created": "Card created", "card.moved": "Card moved", "card.done": "Card completed",
  "card.reopened": "Card reopened", "card.assigned": "Assignment changed", "card.commented": "Comment added",
  "subtask.added": "Child added", "epic.childrenDone": "All epic children done", "card.due": "Due date reached",
}
const fields = { type: "Card type", priority: "Priority", assignee: "Assignee", label: "Label",
  column: "Column", "has-parent": "Has parent", "parent-type": "Parent type" }
const actions = { webhook: "HTTPS webhook", "run-agent": "Run agent", comment: "Add comment", move: "Move to", "create-subtask": "Create subtask",
  notify: "Notify", "set-field": "Set field" }
const keys = { webhook: "url", "run-agent": "prompt", comment: "body", move: "column", "create-subtask": "title", notify: "text", "set-field": "value" }
const names = { "review-gate": "Review gate", memory: "Project memory", docs: "Documentation", tidy: "Docs and memory maintenance",
  "delivery-check": "Delivery check", "reviewer-approval": "Reviewer approval" }
// What Add default hooks restores. Project memory and Documentation are for boards that still have those hooks on.
const defaultIDs = ["review-gate", "tidy"]
// The board's own gates: nobody can switch them off here, so they have no controls.
const gates = [
  { id: "delivery-check", at: ["review", "done"], text: "Blocks the card until its tests, documentation and memory notes are recorded, or a reason is given. Open the card to see the result.",
    off: "Off: planning is turned off in this plugin's options." },
  { id: "reviewer-approval", at: ["done"], text: "Blocks the card until the Reviewer accepts its latest delivery.",
    off: "Off: Review gate is off, removed or not allowed to run, so no verdict can arrive." },
]
const values = { priority: ["critical", "high", "medium", "low", "none"], type: ["epic", "story", "task", "subtask"],
  "has-parent": ["true", "false"] }
values["parent-type"] = values.type
// A Reviewer checks somebody else's work, so it is never the main agent.
// Maintenance opens a card instead of starting an agent.
const canRunAsMain = a => (a.type === "run-agent" || (a.type === "starter" && a.agent !== "Tidy")) && !/^reviewer$/i.test(a.agent.trim())
// The default Docs and Memories hooks are the main agent's until somebody chooses; an added hook runs a subagent.
const isMain = a => canRunAsMain(a) && (a.runner || (a.type === "starter" ? "main" : "subagent")) === "main"
const runners = { subagent: "Subagent", main: "Main agent" }
function hookController(options, state, bump) {
  const h = { busy: false, data: null, error: "", draft: null, bump }
  const editor = text => options.createEditor(String(text == null ? "" : text))
  h.request = async op => {
    if (h.busy) return
    h.busy = true
    h.testing = op.kind === "test"
    h.preview = null
    h.error = ""
    bump()
    try {
      const response = await options.hooks(Object.assign({ revision: h.data ? h.data.revision : 0 }, op))
      if (op.kind === "test") {
        if (!response.preview) throw Error("Preview unavailable. Refresh the hooks list.")
        if (op.cardID === h.cardID) h.preview = response.preview
        return
      }
      h.data = response
      h.testID = null
      h.draft = null
    } catch (error) { h.error = error.message || "Could not load board hooks." }
    finally { h.busy = false; h.testing = false; bump() }
  }
  h.open = () => {
    state.screen = { kind: "hooks" }
    h.data = null
    h.draft = null
    return h.request({ kind: "read" })
  }
  h.edit = rule => {
    if (h.busy) return
    h.preview = null
    h.testID = null
    const r = rule || { enabled: true, trigger: { type: "card.created" }, conditions: [], actions: [{ type: "comment" }] }
    h.draft = { id: r.id, name: editor(r.name), enabled: r.enabled, trigger: Object.assign({}, r.trigger),
      conditions: r.conditions.map(c => ({ field: c.field, value: editor(c.value) })),
      actions: r.actions.map(a => ({ type: a.type, field: a.field, agent: editor(a.agent), target: a.target || "new", runner: a.runner || "subagent", value: editor(a[keys[a.type]]) })) }
    h.error = ""
    bump()
  }
  h.add = condition => {
    if (condition) h.draft.conditions.push({ field: "assignee", value: editor("") })
    else h.draft.actions.push({ type: "comment", agent: editor(""), target: "new", runner: "subagent", value: editor("") })
    bump()
  }
  h.version = () => h.draft ? [h.draft.name.Version()].concat(h.draft.conditions.concat(h.draft.actions).map(r => r.value.Version()),
    h.draft.actions.map(a => a.agent.Version())).join(".") : ""
  h.save = () => {
    const d = h.draft
    const hook = { name: d.name.Text(), enabled: d.enabled, trigger: d.trigger,
      conditions: d.conditions.map(c => ({ field: c.field, value: c.field === "has-parent" ? c.value.Text() === "true" : c.value.Text() })),
      actions: d.actions.map(a => Object.assign({ type: a.type, [keys[a.type]]: a.value.Text() },
        a.type === "run-agent" ? Object.assign({ agent: a.agent.Text(), target: a.target }, a.runner === "main" ? { runner: "main" } : {}) : a.type === "set-field" ? { field: a.field } : {})) }
    return h.request({ kind: "save", hookID: d.id, hook })
  }
  h.remove = async rule => {
    const data = h.data
    const yes = await options.Dialog.ConfirmAsync({ title: "Delete hook?", body: rule.name || names[rule.id],
      destructive: true, confirmLabel: "Delete" })
    if (yes && data === h.data) return h.request({ kind: "delete", hookID: rule.id })
  }
  return h
}

function hooksView(m, h) {
  const d = h.draft
  const btn = (key, text, onPress, primary) => ui.button({ key, text, size: "small", disabled: h.busy,
    variant: primary ? "contrast" : "ghost-muted", onPress })
  const line = (key, text, role, color) => label(text, role || "body", { key, wrap: true, color: color || "text-base" })
  const group = (key, children) => ui.col({ key, gap: 8, minW: 0 }, children)
  const row = (key, children) => ui.row({ key, gap: 8, align: "center", wrap: true }, children)
  const cols = m.board.columns.map(c => ({ value: c.id, label: c.name }))
  const column = id => (cols.find(c => c.value === id) || {}).label || id || "Any column"
  const choices = map => Object.keys(map).map(value => ({ value, label: map[value] }))
  const select = (key, title, value, list, change) => ui.select({ key, label: title, value, options: list,
    onChange: e => { change(e.value); h.bump() } })
  const heading = (key, title, control) => group(key, [line("title", title, "title"), control])
  const transition = t => t.type === "card.moved" ? `${column(t.from)} → ${column(t.to)}` : triggers[t.type]
  const chip = (key, text) => ui.col({ key, px: 8, py: 4, radius: 6, fill: "surface-2", minW: 0 }, [
    line("caption", text, "body", "text-strong"),
  ])
  function testControls(id) {
    const cards = m.board.cards
    if (!cards.length) return line("no-sample", "Add a card to test this hook.", "meta")
    const cardID = h.cardID || cards[0].id
    const p = h.preview
    return group("test-controls", [
      line("saved", "Test the saved hook only. No actions will run.", "meta"),
      select("sample-card", "Sample card", cardID, cards.map(c => ({ value: c.id, label: c.title })),
        v => { h.cardID = v; h.preview = null }),
      btn("test-hook", h.testing ? "Testing…" : "Test", () => {
        h.cardID = cardID
        return h.request({ kind: "test", hookID: id, cardID })
      }),
      p && p.execution === "skipped" ? line("skip", `Skipped: ${p.reason || "No match"}`) :
        p ? group("result", [
          line("match", "Trigger matched. No actions ran.", "body", "text-strong"),
          p.blockedActions.length ? line("blocked", `Blocked: ${p.blockedActions.map(a => a === "move" ? "Move" : actions[a] || a).join(", ")}`) : null,
          p.missingGrants.length ? line("grants", `Missing approval: ${p.missingGrants.join(", ")}`) : null,
          p.runtimeChecks.length ? line("unchecked", `Unchecked: ${p.runtimeChecks.join(", ")} (checked only when running)`) : null,
        ]) : null,
    ])
  }
  function gate(rule) {
    const on = h.data.gates[rule.id]
    return group(`gate:${rule.id}`, [
      row("heading", [line("name", names[rule.id], "title", "text-strong"),
        line("status", on ? "Always on" : "Off", "meta", on ? "status-success" : "text-weak")]),
      chip("does", `→ ${rule.text}`),
      on ? null : line("why", rule.off, "meta", "text-weak"),
    ])
  }
  function stage(rule) {
    const starter = rule.actions.some(a => a.type === "starter")
    const work = rule.actions.filter(canRunAsMain)
    const filter = rule.conditions.map(c => `${fields[c.field]}: ${c.field === "column" ? column(c.value) : c.value}`).join(" · ")
    return group(`rule:${rule.id}`, [
      row("heading", [line("name", rule.name || names[rule.id], "title", "text-strong"),
        line("status", rule.enabled ? "Enabled" : "Disabled", "meta", rule.enabled ? "status-success" : "text-weak")]),
      chip("when", transition(rule.trigger)),
      filter ? chip("if", `If ${filter}`) : null,
      ...rule.actions.map((a, i) => chip(`then:${i}`, a.type === "starter" && a.agent === "Tidy" ? "→ Create a maintenance card when an epic is completed or the memory index exceeds 6,000 bytes" :
        a.type === "starter" ? `→ ${h.data.runners && isMain(a) ? `Main agent does ${a.agent}` : `Run ${a.agent}`}` :
        a.type === "run-agent" ? `→ ${a.runner === "main" ? "Main agent follows the prompt" : `Run ${a.agent} ${a.target === "new" ? "as a subagent" : "in the linked chat"}`}` :
        `→ ${actions[a.type]} ${a.field ? a.field + ": " : ""}${a.type === "move" ? column(a.column) : a[keys[a.type]]}`)),
      // A server older than this window has no such choice.
      h.data.runners && work.length ? row("runner", [
        line("runner-label", "Who does it", "meta", "text-weak"),
        ui.select({ key: `runner:${rule.id}`, label: `Who does ${rule.name || names[rule.id]}`, disabled: h.busy,
          value: work.every(isMain) ? "main" : "subagent", options: choices(runners),
          onChange: e => {
            if (e.value === "main" || work.every(a => a.agent)) return h.request({ kind: "runner", hookID: rule.id, value: e.value })
            // It never named an agent, so ask which one.
            h.edit(rule)
            for (const a of h.draft.actions) a.runner = "subagent"
            h.bump()
          } }),
      ]) : null,
      row("controls", [
        btn(`test:${rule.id}`, h.testID === rule.id ? "Hide test" : "Test", () => {
          h.testID = h.testID === rule.id ? null : rule.id
          h.preview = null
          h.bump()
        }),
        !starter ? btn(`edit:${rule.id}`, "Edit", () => h.edit(rule)) : null,
        btn(`toggle:${rule.id}`, rule.enabled ? "Disable" : "Enable", () => h.request({ kind: "enable", hookID: rule.id, enabled: !rule.enabled })),
        ui.iconButton({ key: `delete:${rule.id}`, icon: "trash", size: "small", label: "Delete hook", help: "Delete hook", onPress: () => h.remove(rule) }),
      ]),
      h.testID === rule.id ? testControls(rule.id) : null,
    ])
  }
  function item(r, i, condition) {
    const key = condition ? "condition" : "action"
    const list = condition ? d.conditions : d.actions
    const field = condition ? r.field : r.type === "move" ? "column" : r.type === "set-field" ? r.field : ""
    const options = field === "column" ? cols : values[field] && values[field].map(value => ({ value, label: value }))
    const title = condition ? fields[r.field] : actions[r.type]
    function reset(type) {
      r.value.SetText(type === "column" ? cols[0].value : values[type] ? values[type][0] : "")
    }
    return group(`${key}:${i}`, [
      row("kind", [
        select("choose", condition ? "Condition" : "Action", condition ? r.field : r.type, choices(condition ? fields : actions), value => {
          if (condition) { r.field = value; reset(value) }
          else { r.type = value; r.field = "assignee"; reset(value === "move" ? "column" : "") }
        }),
        condition || list.length > 1 ? btn("remove", "Remove", () => { list.splice(i, 1); h.bump() }) : null,
      ]),
      !condition && r.type === "set-field" ? select("field", "Field", r.field,
        choices({ assignee: "Assignee", priority: "Priority", title: "Title", description: "Description" }),
        value => { r.field = value; reset(value) }) : null,
      !condition && r.type === "run-agent" ? group("agent-settings", [
        h.data.runners ? heading("who", "Who does it", select(`runner:${i}`, "Who does it", r.runner, choices(runners), v => { r.runner = v })) : null,
        r.runner === "main" ? line("main-note", "The chat that delivered the card does it. If there is none: the card's linked chat, then the chat you saved this hook from.", "meta", "text-weak") : null,
        r.runner !== "main" ? heading("agent", "Agent", inputField({ key: `agent:${i}`, editor: r.agent, label: "Agent", placeholder: "Agent name" })) : null,
        r.runner !== "main" ? heading("chat", "Chat", select(`target:${i}`, "Chat", r.target, choices({ new: "New subagent", linked: "Linked chat" }), v => { r.target = v })) : null,
        line("prompt-label", "Prompt", "title"),
      ]) : null,
      r.type === "webhook" ? line("destination", "HTTPS URL without credentials or query parameters. Approve the exact address in Kanban settings.", "meta") : null,
      options ? select("value", title, r.value.Text(), options, v => r.value.SetText(v)) :
        inputField({ key: `${key}-value:${i}`, editor: r.value, label: title, placeholder: title }),
    ])
  }
  const body = []
  if (h.busy && !h.testing) body.push(line("progress", h.data ? "Saving…" : "Loading hooks…"))
  if (h.error) body.push(ui.col({ key: "error", gap: 8, pad: 12, radius: 6, fill: "status-danger-bg", role: "alert" }, [
    line("message", h.error, "body", "text-strong"),
    !d ? btn("hook-retry", "Try again", () => h.request({ kind: "read" }), !h.data) : null]))
  if (d) {
    if (d.id) body.push(testControls(d.id))
    body.push(heading("name", "Hook name", inputField({ key: "hook-name", editor: d.name, label: "Hook name", placeholder: "Welcome new cards" })),
      heading("when", "When", select("trigger", "Trigger", d.trigger.type, choices(triggers), type => { d.trigger = { type } })))
    if (d.trigger.type === "card.moved") for (const k of ["from", "to"]) {
      const title = k === "from" ? "From" : "To"
      body.push(heading(k, title, select(`column-${k}`, title, d.trigger[k] || "any", [{ value: "any", label: "Any column" }].concat(cols),
        v => { if (v === "any") delete d.trigger[k]; else d.trigger[k] = v })))
    }
    body.push(group("conditions", [line("heading", "If all conditions match", "title"),
      ...d.conditions.map((r, i) => item(r, i, true)), btn("add-condition", "Add condition", () => h.add(true))]),
    group("actions", [line("heading", "Then", "title"), ...d.actions.map((r, i) => item(r, i, false)),
      btn("add-action", "Add action", () => h.add(false))]),
    line("hint", "Saving a hook does not grant permission to run its actions.", "meta"))
  } else if (h.data) {
    const list = h.data.hooks
    // Absent from a server older than this window: then there is nothing to switch.
    if (typeof h.data.defaults === "boolean") {
      body.push(ui.row({ key: "defaults", gap: 12, align: "center", minW: 0 }, [
        ui.col({ key: "defaults-text", gap: 2, grow: 1, minW: 0 }, [
          line("defaults-title", "Default hooks in new chats", "title", "text-strong"),
          line("defaults-note", "Turns on Review gate and Docs and memory maintenance for every board on this computer whose hooks you have not changed.", "meta", "text-weak"),
        ]),
        ui.switch({ key: "defaults-switch", label: "Default hooks in new chats", checked: h.data.defaults, disabled: h.busy,
          onChange: e => h.request({ kind: "defaults", enabled: e && typeof e.checked === "boolean" ? e.checked : !h.data.defaults }) }),
      ]))
    }
    body.push(row("stages", cols.map((c, i) => chip(c.value, (i ? "→ " : "") + c.label))))
    if (!list.length) body.push(line("empty", "No hooks on this board. Add default hooks starts a Reviewer when a card enters Review, and creates a maintenance card for docs and memory when needed."))
    const destination = rule => rule.trigger.type === "card.moved" && cols.some(c => c.value === rule.trigger.to)
      ? rule.trigger.to : null
    for (const c of cols.concat([{ value: null, label: "Board events" }])) {
      const matching = list.filter(rule => destination(rule) === c.value)
      const place = c.value === "review" ? "review" : (m.board.columns.find(x => x.id === c.value) || {}).done ? "done" : ""
      // A server older than this window sends no gates.
      const own = h.data.gates ? gates.filter(g => g.at.includes(place)) : []
      if (matching.length || own.length) body.push(group(`stage:${c.value}`, [
        line("heading", c.value ? `Entering ${c.label}` : c.label, "title", "text-weak"), ...own.map(gate), ...matching.map(stage),
      ]))
    }
    if (defaultIDs.some(id => !list.some(r => r.id === id))) {
      body.push(btn("restore-hooks", "Add default hooks", () => h.request({ kind: "restore" })))
    }
    body.push(group("history", [line("heading", "Run history", "title", "text-strong"),
      ...h.data.runs.map((r, i) => {
        const rule = list.find(x => x.id === r.hookId)
        return group(`run:${i}`, [
          row("result", [line("rule", (rule && rule.name) || names[r.hookId] || r.hookId, "title"),
            line("status", r.status[0].toUpperCase() + r.status.slice(1), "body", r.status === "success" || r.status === "passed" ? "status-success" : r.status === "blocked" || r.status === "failed" ? "status-danger" : "text-strong")]),
          line("event", `${triggers[r.event] || r.event || "Event"} · ${(m.board.cards.find(c => c.id === r.cardId) || {}).title || r.cardId}`),
          line("timing", [core.relativeTime(r.started, m.now), r.durationMs ? `${r.durationMs} ms` : "", r.tokens != null ? `${r.tokens} tokens` : ""].filter(Boolean).join(" · "), "meta"),
          r.sessionID ? line("session", `Chat: ${r.sessionID}`, "meta") : null,
          r.reason ? line("reason", r.reason) : null,
        ])
      }), !h.data.runs.length ? line("none", "No runs yet.") : null]))
  }
  return ui.col({ key: "hooks-screen", grow: 1, minH: 0 }, [
    ui.row({ key: "header", gap: 8, align: "center", px: 12, py: 8, wrap: true }, [
      d ? btn("discard", "Discard", () => { h.draft = null; h.error = ""; h.bump() }) :
        ui.iconButton({ key: "back", icon: "arrow-left", size: "small", label: "Back to board", help: "Back to board", onPress: () => m.actions.back() }),
      line("title", d ? "Edit hook" : "Hooks", "screen", "text-strong"), ui.spacer({ key: "space" }),
      d ? btn("save-hook", "Save", h.save, true) : h.data ? btn("new-hook", "New hook", () => h.edit(), true) : null,
    ]),
    ui.frame({ key: "scroll", direction: "col", grow: 1, minH: 0, scrollY: true, px: 12, pb: 12 }, [
      ui.col({ key: "body", gap: 16, minW: 0 }, body),
    ]),
  ])
}
module.exports = { hooksView, hookController }
