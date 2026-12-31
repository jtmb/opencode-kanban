// The card detail screen (port of the drawing in src/ui/detail.tsx): header with Back, the card actions and Save; the
// changed-elsewhere notice; the parent trail; the fields; subtasks; description with Edit and Preview; time tracking;
// custom fields; links; linked sessions; threaded comments with reactions; and the activity log. State and actions
// are in detail.js. Text the user wrote is always drawn through theme.label (a `{1}` argument).
const ui = require("@opencode/ui")
const core = require("./core")
const { FONT, PIE_TONE, emptyState, formColumn, inputField, label } = require("./theme")
const { detailSubtaskList } = require("./subtasks")

const TEXT_TYPES = { text: true, paragraph: true, number: true, date: true, datetime: true, url: true }

function section(key, title, children, actions) {
  return ui.col({ key, gap: 8, pt: 16 }, [
    ui.row({ key: "section-head", gap: 8, align: "center" }, [
      ui.box({ key: "section-title-box", grow: 1 }, [ui.text(title, Object.assign({ key: "section-title", color: "text-strong", role: "heading" }, FONT.title))]),
      actions || null,
    ]),
  ].concat(children))
}

function field(key, text, control, error) {
  return ui.col({ key, gap: 4, grow: 1, minW: 160 }, [
    label(text, "meta", { key: "label", color: "text-weak" }),
    control,
    error ? label(error, "meta", { key: "error", color: "status-danger", wrap: true, role: "alert" }) : null,
  ])
}

const pair = (key, a, b) => ui.row({ key, gap: 12, wrap: true }, [a, b || ui.box({ key: "empty", grow: 1, minW: 160 })])

/** @mention suggestions under a text field (mention-input.tsx): a button per matching agent. */
function mentions(d, editor, key) {
  const names = d.actions.mentionsFor(editor)
  if (!names.length) return null
  return ui.row({ key, gap: 4, wrap: true, role: "list", label: "Agent mentions" }, names.map((name) =>
    ui.button({ key: `mention:${name}`, text: `@${name}`, size: "small", variant: "ghost-muted", label: `Mention ${name}`, onPress: () => d.actions.insertMention(editor, name) })))
}

function header(m, d, card) {
  const dirty = d.actions.dirty()
  const saving = d.state.saving
  const conflict = !saving && d.actions.conflict()
  const meta = `${core.ISSUE_TYPE_LABEL[card.issueType]} · created ${core.relativeTime(card.createdAt, m.now)}${dirty ? " · unsaved changes" : ""}`
  return ui.row({ key: "detail-header", gap: 8, align: "center", px: 12, pt: 12, pb: 8 }, [
    ui.iconButton({ key: "back", icon: "arrow-left", size: "small", variant: "ghost-muted", label: "Back to the board", help: "Back to the board", onPress: () => d.actions.back() }),
    ui.col({ key: "detail-heading", grow: 1, minW: 0 }, [
      label(card.title, "screen", { key: "detail-title", color: "text-strong", truncate: true, role: "heading" }),
      label(meta, "meta", { key: "detail-meta", color: "text-weaker", truncate: true }),
    ]),
    ui.iconButton({ key: "card-actions", icon: "sliders", size: "small", label: "Card actions", help: "Card actions", onPress: () => m.actions.openDetailMenu(card.id, "card-actions") }),
    ui.button({ key: "save", text: saving ? "Saving…" : "Save", size: "small", variant: "contrast", disabled: !dirty || conflict || saving, onPress: () => d.actions.save() }),
  ])
}

function trail(m, d, card) {
  const parents = core.ancestors(m.board, card).slice().reverse()
  if (!parents.length) return null
  const items = []
  // Each parent, then ›, as the legacy trail; the card itself is the screen's title.
  parents.forEach((parent) => {
    items.push(ui.button({ key: `parent:${parent.id}`, text: parent.title, size: "small", variant: "ghost-muted", label: `Open ${parent.title}`, onPress: () => d.actions.openOther(parent.id) }))
    items.push(label("›", "meta", { key: `sep:${parent.id}`, color: "text-weaker" }))
  })
  return ui.row({ key: "trail", gap: 4, align: "center", wrap: true, role: "list", label: "Parents" }, items)
}

function fields(m, d, card) {
  const s = d.state.selects
  const e = d.editors
  const errors = d.state.errors
  const parents = [{ value: "__none", label: "No parent" }].concat(core.parentCandidates(m.board, card.id).map((p) => ({ value: p.id, label: `${core.ISSUE_TYPE_LABEL[p.issueType]}: ${p.title}` })))
  return ui.col({ key: "fields", gap: 12 }, [
      field("title", "Title", inputField({ key: "title-field", editor: e.title, label: "Title", invalid: !!errors.title, onSubmit: () => d.actions.save() }), errors.title),
    pair("row-1",
      field("status", "Status", ui.select({ key: "status-select", label: "Status", value: s.columnId, options: m.board.columns.map((col) => ({ value: col.id, label: col.name })), onChange: (ev) => d.actions.setSelect("columnId", ev && ev.value) })),
      field("priority", "Priority", ui.select({ key: "priority-select", label: "Priority", value: s.priority, options: core.PRIORITIES.map((p) => ({ value: p, label: core.PRIORITY_LABEL[p] })), onChange: (ev) => d.actions.setSelect("priority", ev && ev.value) }))),
    pair("row-2",
      field("type", "Type", ui.select({ key: "type-select", label: "Type", value: s.issueType, options: core.ISSUE_TYPES.map((t) => ({ value: t, label: core.ISSUE_TYPE_LABEL[t] })), onChange: (ev) => d.actions.setSelect("issueType", ev && ev.value) })),
      field("assignee", "Assignee", inputField({ key: "assignee-field", editor: e.assignee, label: "Assignee", placeholder: "Unassigned" }))),
    pair("row-3",
      field("parent", "Parent", ui.select({ key: "parent-select", label: "Parent", value: s.parentId || "__none", options: parents, onChange: (ev) => d.actions.setSelect("parentId", ev && ev.value === "__none" ? "" : ev && ev.value) })),
      field("start", "Start date", inputField({ key: "start-field", editor: e.startDate, label: "Start date", placeholder: "YYYY-MM-DD", invalid: !!errors.startDate }), errors.startDate)),
    pair("row-4",
      field("due", "Due date", inputField({ key: "due-field", editor: e.dueDate, label: "Due date", placeholder: "YYYY-MM-DD", invalid: !!errors.dueDate }), errors.dueDate)),
  ])
}

function subtasks(m, d, card) {
  const rows = core.descendants(m.board, card.id)
  if (!rows.length && card.issueType !== "epic" && card.issueType !== "story") return null
  return section("subtasks", "Subtasks", [
    rows.length
      ? detailSubtaskList(m, card, rows, (id) => d.actions.openOther(id))
      : label("No subtasks. Set another card's parent to this one.", "body", { key: "no-subtasks", color: "text-weaker" }),
  ])
}

function description(d) {
  const preview = d.state.preview
  const text = d.editors.description.Text()
  const tabs = ui.row({ key: "description-mode", gap: 4, role: "tablist", label: "Description mode" }, [
    ui.button({ key: "edit-tab", text: "Edit", size: "small", role: "tab", variant: preview ? "ghost-muted" : "ghost", pressed: !preview, onPress: () => d.actions.setPreview(false) }),
    ui.button({ key: "preview-tab", text: "Preview", size: "small", role: "tab", variant: preview ? "ghost" : "ghost-muted", pressed: preview, onPress: () => d.actions.setPreview(true) }),
  ])
  const body = preview
    ? (text.trim()
      ? ui.markdown({ key: "description-preview", source: text, size: 13, selectable: true })
      : label("No description. Choose Edit to add one.", "body", { key: "no-description", color: "text-weaker" }))
    : ui.col({ key: "description-edit", gap: 4 }, [
      inputField({
        key: "description-field",
        editor: d.editors.description,
        label: "Description",
        multiline: true,
        minH: 120,
        placeholder: "Task description... Supports **bold**, *italic*, `code`, ```blocks```, - [ ] checklists, @mentions",
      }),
      mentions(d, d.editors.description, "description-mentions"),
    ])
  return section("description", "Description", [body], tabs)
}

/** What the card's last passing delivery_check recorded about documentation and memory. An older server sends no `check`. */
function docsAndMemory(m, d, card) {
  const data = d.state.history && d.state.history.data
  if (!data || data.check === undefined) return null
  const check = data.check
  if (!check) {
    const column = m.board.columns.find((c) => c.id === card.columnId)
    return section("records", "Docs and memory", [
      label(column && column.done
        ? "No delivery check is on record for this card."
        : "Not checked yet. The agent doing the work updates both. The board requires a passing check before Review.", "body", { key: "no-check", color: "text-weaker", wrap: true }),
    ])
  }
  const part = (key, title, items, reason) => ui.col({ key, gap: 2 }, [
    label(title, "meta", { key: "label", color: "text-weak" }),
  ].concat(items && items.length
    ? items.map((item, i) => label(item, "body", { key: `item:${i}`, color: "text-base", wrap: true, selectable: true }))
    : [label(reason ? `None: ${reason}` : "None recorded.", "body", { key: "reason", color: "text-base", wrap: true, selectable: true })]))
  return section("records", "Docs and memory", [
    part("docs", "Documentation updated", check.docs, check.docsReason),
    part("notes", "Memory notes saved", check.decisions, check.decisionsReason),
    check.behaviour ? part("change", "What changed", [check.behaviour]) : null,
  ], label(`Check passed ${core.relativeTime(new Date(check.at).toISOString(), m.now)}`, "meta", { key: "checked", color: "status-success", noWrap: true }))
}

function timeTracking(d) {
  const draft = d.actions.current()
  const n = (value) => {
    const parsed = Number(value)
    return String(value).trim() && isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : 0
  }
  const donut = core.timeDonut(n(draft.spent), n(draft.remaining), n(draft.estimate))
  const errors = d.state.errors
  const minutesField = (key, text, editor) => field(key, text, inputField({ key: `${key}-field`, editor, label: text, placeholder: "min", invalid: !!errors[key] }), errors[key])
  return section("time", "Time tracking", [
    ui.row({ key: "time-row", gap: 16, align: "start", wrap: true }, [
      ui.row({ key: "donut", gap: 12, align: "center" }, [
        ui.progressCircle({
          key: "pie",
          size: 44,
          strokeWidth: 6,
          percentage: donut.label === "--" ? 0 : Math.round(Math.min(1, donut.pct) * 100),
          progress: PIE_TONE[donut.tone] || "status-success",
          label: donut.label === "--" ? "No time tracked" : `${donut.label}% of the time used`,
        }),
        ui.col({ key: "time-facts", gap: 2 }, [
          label(`Spent: ${draft.spent || 0}m`, "meta", { key: "spent-fact", color: "text-weak" }),
          label(`Remaining: ${draft.remaining || 0}m`, "meta", { key: "remaining-fact", color: "text-weak" }),
          draft.estimate ? label(`Est: ${draft.estimate}m`, "meta", { key: "estimate-fact", color: donut.over ? "status-danger" : "text-weak" }) : null,
        ]),
      ]),
      ui.row({ key: "time-fields", gap: 12, grow: 1, minW: 240, wrap: true }, [
        minutesField("estimate", "Estimate", d.editors.estimate),
        minutesField("spent", "Spent", d.editors.spent),
        minutesField("remaining", "Remaining", d.editors.remaining),
      ]),
    ]),
  ])
}

function customControl(m, d, card, def) {
  const id = def.id
  if (def.formula) {
    const draft = d.actions.current()
    const values = core.fieldValuesByName(m.board, Object.assign({}, card, { startDate: draft.startDate || null, dueDate: draft.dueDate || null, customFields: draft.custom }))
    // No value is said in words (design rule 22): which date the formula still needs, or that it cannot be read.
    const parsed = core.parseFormula(def.formula)
    const result = core.evaluateFormula(def.formula, values) || (parsed ? `No date yet: set ${parsed.field}` : "Formula not readable")
    return ui.row({ key: "formula", gap: 8, align: "center" }, [
      label(result, "body", { key: "value", color: "text-weak", selectable: true }),
      label(`= ${def.formula}`, "meta", { key: "formula-text", color: "text-weaker" }),
    ])
  }
  const error = d.state.errors[`custom:${id}`]
  if (TEXT_TYPES[def.type]) {
    const editor = d.customEditor(id)
    if (!editor) return label("Loading…", "meta", { key: "loading", color: "text-weaker" })
    const placeholder = { date: "YYYY-MM-DD", datetime: "YYYY-MM-DDTHH:MM", url: "https://...", number: "0" }[def.type]
    const input = inputField({ key: "input", editor, label: def.name, placeholder, multiline: def.type === "paragraph", minH: def.type === "paragraph" ? 72 : undefined, invalid: !!error })
    if (def.type !== "url") return input
    const url = editor.Text().trim()
    const openable = url && !core.validateField(def, url)
    return ui.row({ key: "url", gap: 6, align: "center" }, [
      ui.box({ key: "url-input", grow: 1 }, [input]),
      openable ? ui.iconButton({ key: "open-url", icon: "square-arrow-top-right", size: "small", label: `Open ${def.name}`, help: `Open ${def.name}`, onPress: () => m.actions.openExternal(url) }) : null,
    ])
  }
  const value = d.state.choices[id]
  const options = def.options || []
  if (def.type === "single_select") {
    return ui.select({
      key: "select",
      label: def.name,
      placeholder: "Choose…",
      value: value || "__clear",
      options: [{ value: "__clear", label: "None" }].concat(options.map((o) => ({ value: o, label: o }))),
      onChange: (ev) => d.actions.setChoice(id, ev && ev.value === "__clear" ? "" : (ev && ev.value) || ""),
    })
  }
  if (def.type === "radio") {
    return ui.row({ key: "radios", gap: 12, wrap: true, role: "group", label: def.name }, options.map((option) =>
      ui.radio({ key: `radio:${option}`, text: option, checked: value === option, onChange: () => d.actions.setChoice(id, option) })))
  }
  const list = Array.isArray(value) ? value : []
  return ui.row({ key: "checks", gap: 12, wrap: true, role: "group", label: def.name }, options.map((option) =>
    ui.checkbox({ key: `check:${option}`, text: option, checked: list.indexOf(option) >= 0, onChange: (ev) => d.actions.toggleChoice(id, option, ev && typeof ev.checked === "boolean" ? ev.checked : list.indexOf(option) < 0) })))
}

function customFields(m, d, card) {
  const defs = m.board.customFieldDefs
  if (!defs.length) return null
  return section("custom", "Custom fields", [
    ui.row({ key: "custom-grid", gap: 12, wrap: true }, defs.map((def) =>
      ui.col({ key: `custom:${def.id}`, gap: 4, grow: 1, minW: 200 }, [
        label(def.name, "meta", { key: "label", color: "text-weak" }),
        customControl(m, d, card, def),
        d.state.errors[`custom:${def.id}`] ? label(d.state.errors[`custom:${def.id}`], "meta", { key: "error", color: "status-danger", wrap: true, role: "alert" }) : null,
      ]))),
  ])
}

function links(m, d, card) {
  const list = core.linksFor(m.board, card.id)
  const query = d.linkQuery.Text()
  const results = d.actions.linkResults()
  const rows = list.length
    ? ui.col({ key: "link-rows", gap: 2, role: "list", label: "Links" }, list.map((link) => {
      const linked = core.getCard(m.board, link.linkedId)
      const title = linked ? linked.title : "Deleted card"
      return ui.row({ key: `link:${link.id}`, gap: 8, align: "center", role: "listitem" }, [
        label(core.LINK_LABEL[link.type], "meta", { key: "type", color: "text-weaker", w: 72 }),
        ui.box({ key: "title", grow: 1, minW: 0 }, [
          linked
            ? ui.button({ key: "open", text: title, size: "small", variant: "ghost-muted", label: `Open ${title}`, onPress: () => d.actions.openOther(link.linkedId) })
            : label(title, "body", { color: "text-weaker" }),
        ]),
        ui.iconButton({ key: "remove", icon: "close", size: "small", label: "Remove link", help: "Remove link", onPress: () => d.actions.removeLink(link.id) }),
      ])
    }))
    : label("No links.", "body", { key: "no-links", color: "text-weaker" })
  const resultList = query.trim()
    ? (results.length
      ? ui.listbox({ key: "link-results", gap: 2, maxH: 180, scrollY: true, label: "Dependency search results" }, results.map((result, index) =>
        ui.option({
          key: `result:${result.id}`,
          selected: index === d.state.linkActive,
          px: 8,
          py: 4,
          radius: 4,
          hover: "surface-hover",
          label: result.title,
          onHover: (event) => { if (!event || event.entered !== false) d.actions.hoverLink(index) },
          onPress: () => d.actions.addLink(result.id),
        }, [label(result.title, "body", { color: "text-base", truncate: true })])))
      : label("No tasks found.", "body", { key: "no-results", color: "text-weak" }))
    : null
  return section("links", "Links", [
    rows,
    ui.row({ key: "add-link", gap: 8, align: "start" }, [
      ui.select({
        key: "link-type",
        w: 130,
        label: "Link type",
        value: d.state.linkType,
        options: ["blocks", "blocked_by", "relates_to"].map((t) => ({ value: t, label: core.LINK_LABEL[t] })),
        onChange: (ev) => d.actions.setLinkType(ev && ev.value),
      }),
      ui.col({ key: "link-search", grow: 1, gap: 4 }, [
        inputField({ key: "link-field", editor: d.linkQuery, label: "Search tasks to link", placeholder: "Search tasks to link...", keys: ["ArrowUp", "ArrowDown", "Escape"], onSubmit: () => d.actions.addActiveLink() }),
        resultList,
      ]),
    ]),
  ])
}

function sessions(m, d, card) {
  const list = card.sessions || []
  const start = m.actions.canStartSession && m.actions.canStartSession()
    ? ui.button({ key: "start-session", text: "Start session", icon: "bubble-5", size: "small", variant: "ghost", onPress: () => m.actions.startSession(card.id) })
    : null
  return section("sessions", "Sessions", [
    list.length
      ? ui.col({ key: "session-rows", gap: 2, role: "list", label: "Linked chats" }, list.map((link) => ui.row({ key: `session:${link.server}:${link.sessionID}`, gap: 8, align: "center", role: "listitem" }, [
        ui.icon("bubble-5", { size: 12, color: "icon-weak" }),
        ui.box({ key: "title", grow: 1, minW: 0 }, [label(m.actions.chatTitle(link), "body", { color: "text-base", truncate: true })]),
        label(core.relativeTime(link.createdAt, m.now), "meta", { key: "time", color: "text-weaker", noWrap: true }),
        ui.button({ key: "open-chat", text: "Open chat", size: "small", variant: "ghost", label: `Open chat ${m.actions.chatTitle(link)}`, onPress: () => m.actions.openLinkedChat(link) }),
      ])))
      : label("No linked chats. Start a session to work on this card with an agent.", "body", { key: "no-sessions", color: "text-weaker", wrap: true }),
  ], start)
}

function commentNode(m, d, comment, reply) {
  const editing = d.state.editing === comment.id
  const actor = m.actor
  return ui.col({ key: `comment:${comment.id}`, gap: 4, pl: reply ? 20 : 0, py: 8 }, [
    ui.divider({ key: "rule" }),
    ui.row({ key: "byline", gap: 8, align: "end" }, [
      label(comment.author || "Anonymous", "title", { key: "author", color: "text-base" }),
      label(core.relativeTime(comment.createdAt, m.now), "meta", { key: "time", color: "text-weaker" }),
      comment.editedAt ? label("edited", "meta", { key: "edited", color: "text-weaker" }) : null,
    ]),
    editing
      ? ui.col({ key: "edit", gap: 6 }, [
        inputField({ key: "edit-field", editor: d.edit, label: "Edit comment", multiline: true, minH: 64 }),
        mentions(d, d.edit, "edit-mentions"),
        ui.row({ key: "edit-actions", gap: 6, justify: "end" }, [
          ui.button({ key: "cancel-edit", text: "Cancel", size: "small", variant: "ghost", onPress: () => d.actions.cancelEdit() }),
          ui.button({ key: "save-edit", text: "Save comment", size: "small", onPress: () => d.actions.saveEdit() }),
        ]),
      ])
      : ui.markdown({ key: "body", source: comment.body, size: 13, selectable: true }),
    ui.row({ key: "comment-actions", gap: 4, align: "center", wrap: true }, core.REACTIONS.map((glyph) => {
      const who = (comment.reactions && comment.reactions[glyph]) || []
      const mine = who.indexOf(actor) >= 0
      return ui.button({
        key: `react:${glyph}`,
        text: who.length ? `${glyph} ${who.length}` : glyph,
        size: "small",
        variant: mine ? "neutral" : "ghost-muted",
        pressed: mine,
        label: `${mine ? "Remove" : "Add"} reaction ${glyph}${who.length ? `, ${who.length}` : ""}`,
        onPress: () => d.actions.react(comment.id, glyph),
      })
    }).concat([
      reply ? null : ui.button({ key: "reply", text: "Reply", icon: "arrow-undo-down", size: "small", variant: "ghost-muted", onPress: () => d.actions.startReply(comment.id) }),
      ui.button({ key: "edit-comment", text: "Edit", icon: "pencil-line", size: "small", variant: "ghost-muted", onPress: () => d.actions.startEdit(comment.id) }),
    ])),
  ])
}

function comments(m, d, card) {
  const threads = core.threads(m.board, card.id)
  const body = d.comment.Text()
  const children = threads.length
    ? threads.map((thread) => ui.col({ key: `thread:${thread.comment.id}`, gap: 0 }, [
      commentNode(m, d, thread.comment, false),
    ].concat(thread.replies.map((r) => commentNode(m, d, r, true))).concat([
      d.state.replyTo === thread.comment.id
        ? ui.col({ key: "reply-form", gap: 6, pl: 20, pb: 8 }, [
          inputField({ key: "reply-field", editor: d.reply, label: "Reply", placeholder: "Write a reply...", multiline: true, minH: 64 }),
          mentions(d, d.reply, "reply-mentions"),
          ui.row({ key: "reply-actions", gap: 6, justify: "end" }, [
            ui.button({ key: "cancel-reply", text: "Cancel", size: "small", variant: "ghost", onPress: () => d.actions.cancelReply() }),
            ui.button({ key: "send-reply", text: "Reply", size: "small", disabled: !d.reply.Text().trim(), onPress: () => d.actions.post(thread.comment.id) }),
          ]),
        ])
        : null,
    ])))
    : [label("No comments yet.", "body", { key: "no-comments", color: "text-weaker" })]
  return section("comments", "Comments", children.concat([
    ui.col({ key: "new-comment", gap: 6, pt: 8 }, [
      inputField({ key: "comment-field", editor: d.comment, label: "Add a comment", placeholder: "Add a comment... (supports markdown)", multiline: true, minH: 64 }),
      mentions(d, d.comment, "comment-mentions"),
      ui.row({ key: "comment-actions", justify: "end" }, [
        ui.button({ key: "post-comment", text: "Comment", size: "small", disabled: !body.trim(), onPress: () => d.actions.post(null) }),
      ]),
    ]),
  ]))
}

function activity(m, card) {
  const list = core.activityFor(m.board, card.id).slice(0, 50)
  return section("activity", "Activity", [
    list.length
      ? ui.col({ key: "activity-rows", gap: 2, role: "list", label: "Activity" }, list.map((entry, index) => ui.row({ key: `activity:${entry.id || index}`, gap: 8, role: "listitem" }, [
        ui.box({ key: "what", grow: 1, minW: 0 }, [label(core.describeActivity(m.board, entry), "meta", { color: "text-weak", wrap: true })]),
        label(core.relativeTime(entry.at, m.now), "meta", { key: "time", color: "text-weaker", noWrap: true }),
      ])))
      : label("No activity.", "body", { key: "no-activity", color: "text-weaker" }),
  ])
}

/** The card detail screen. m: the panel model with `detail` (detail.js createDetail). */
function detailView(m) {
  const d = m.detail
  const card = d.actions.card()
  if (!card || !d.state.base) {
    return ui.col({ key: "detail", grow: 1 }, [
      ui.row({ key: "detail-header", gap: 8, align: "center", px: 12, pt: 12, pb: 8 }, [
        ui.iconButton({ key: "back", icon: "arrow-left", size: "small", variant: "ghost-muted", label: "Back to the board", help: "Back to the board", onPress: () => m.actions.back() }),
        ui.text("Card", Object.assign({ key: "detail-title", color: "text-strong" }, FONT.screen)),
      ]),
      emptyState("detail-missing", "That card is not in this project's board.", "It may have been deleted."),
    ])
  }
  d.actions.sync()
  const history = m.board.commentCounts && d.state.history
  const loaded = history && history.data ? Object.assign({}, m, { board: Object.assign({}, m.board, history.data) }) : m
  const conflict = !d.state.saving && d.actions.conflict()
  return ui.col({ key: "detail", grow: 1, minH: 0 }, [
    header(m, d, card),
    // A column: see board-view.js.
    ui.col({ key: "detail-body", grow: 1, minH: 0, scrollY: true, px: 12, pb: 12, pt: 4 }, [
      formColumn("detail-sections", m.width, [
        conflict
          ? ui.row({ key: "conflict", gap: 8, align: "center", wrap: true, pad: 8, radius: 6, fill: "status-danger-bg", role: "alert" }, [
            ui.box({ key: "conflict-text", grow: 1, minW: 160 }, [label("This card changed elsewhere. Copy your edits before discarding them to see the latest version.", "body", { color: "text-base", wrap: true })]),
            ui.button({ key: "discard-mine", text: "Discard my edits", size: "small", onPress: () => d.actions.discardMine() }),
          ])
          : null,
        trail(m, d, card),
        fields(m, d, card),
        subtasks(m, d, card),
        description(d),
        docsAndMemory(m, d, card),
        timeTracking(d),
        customFields(m, d, card),
        links(m, d, card),
        sessions(m, d, card),
        history && !history.data
          ? history.error
            ? ui.button({ key: "retry-history", text: "Could not load history. Try again", onPress: d.actions.retryHistory })
            : label("Loading comments and activity…", "body", { key: "loading-history", color: "text-weaker" })
          : comments(loaded, d, card),
        history && !history.data ? null : activity(loaded, card),
      ]),
    ]),
  ])
}

module.exports = { detailView }
