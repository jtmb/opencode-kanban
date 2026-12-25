// The card detail's state and actions (port of the logic in src/ui/detail.tsx): the editable draft, its validation
// and save, the unsaved-changes and changed-elsewhere guards, links, comments with replies, edits and reactions, and
// @mention suggestions. Host services come in as options, so tests use fakes; detail-view.js draws it.
//
// Host editors cannot be made while drawing, so every field editor is made here: the fixed fields with the
// controller, and one per text-like custom field when a card is loaded (an action or a deferred step, never a draw).
// A card shown without unsaved edits follows the board: when the saved card changes, the draft reloads in a deferred
// step. With unsaved edits, a change elsewhere is a conflict, as in the legacy view.
const core = require("./core")
const { validDate } = require("./create-dialog")

/** Custom field types edited as text. The choice types keep their value in `choices`. */
const TEXT_TYPES = { text: true, paragraph: true, number: true, date: true, datetime: true, url: true }
const MULTI_TYPES = { multi_select: true, checkboxes: true }
const FIELDS = ["title", "assignee", "startDate", "dueDate", "description", "estimate", "spent", "remaining"]

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

/** Minutes from a field: null when empty, "bad" when not a number of 0 or more (detail.tsx `minutes`). */
function minutes(value) {
  if (!String(value).trim()) return null
  const n = Number(value)
  return isFinite(n) && n >= 0 ? Math.round(n) : "bad"
}

/** The string index that a 0-based UTF-8 byte offset falls on (editor selections are in bytes). */
function indexOfByte(text, byte) {
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    if (bytes >= byte) return i
    const code = text.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      bytes += 4
      i++
    } else bytes += 3
  }
  return text.length
}

/** The UTF-8 byte offset of a string index. */
const byteOf = (text, index) => core.utf8ByteLength(text.slice(0, index))

function customDraft(card, defs) {
  const values = card.customFields || {}
  const out = {}
  for (const def of defs) {
    if (def.formula) continue
    const value = values[def.id]
    if (TEXT_TYPES[def.type]) out[def.id] = value === undefined || value === null ? "" : String(value)
    else if (MULTI_TYPES[def.type]) out[def.id] = Array.isArray(value) ? value.slice() : []
    else out[def.id] = value === undefined || value === null ? "" : String(value)
  }
  return out
}

/** The saved card as the form shows it (detail.tsx `draftOf`). */
function draftOf(card, defs) {
  return {
    title: card.title,
    columnId: card.columnId,
    priority: card.priority,
    issueType: card.issueType,
    assignee: card.assignee,
    parentId: card.parentId || "",
    startDate: card.startDate || "",
    dueDate: card.dueDate || "",
    description: card.description,
    estimate: card.estimateMinutes === null ? "" : String(card.estimateMinutes),
    spent: String(card.spentMinutes),
    remaining: card.remainingMinutes === null ? "" : String(card.remainingMinutes),
    custom: customDraft(card, defs),
  }
}

/**
 * options:
 * - session: the board session (board, commit, revision, disposed).
 * - Dialog, Menu: window services (ConfirmAsync; OpenAsync).
 * - toast: { show, success, error }.
 * - createEditor(text): ctx.CreateEditor; called here and in load, never while drawing.
 * - defer(fn): runs fn after the current draw (task.defer).
 * - bump(): redraws the panel.
 * - actor: the name edits are recorded under (reactions mark it).
 * - loadAgents(): Promise<string[]>, the server's agent names for @mentions.
 * - openCard(id), back(): the controller's screen changes.
 */
function createDetail(options) {
  const session = options.session
  const Dialog = options.Dialog
  const toast = options.toast
  const bump = options.bump
  const defer = options.defer || ((fn) => fn())
  // The saved card is the server-confirmed board: an edit this form is still saving is shown in its fields, not as a
  // change elsewhere in conflict checks. Accepted remote changes arrive on it at once.
  const board = () => (session.confirmedBoard ? session.confirmedBoard() : session.board())
  const make = () => options.createEditor("")
  const editors = {}
  for (const name of FIELDS) editors[name] = make()
  const linkQuery = make()
  const comment = make()
  const reply = make()
  const edit = make()
  const customEditors = new Map()

  const state = {
    cardId: undefined,
    base: undefined,
    selects: { columnId: "", priority: "none", issueType: "task", parentId: "" },
    choices: {},
    errors: {},
    saving: false,
    preview: true,
    linkType: "blocks",
    linkActive: 0,
    replyTo: undefined,
    editing: undefined,
    agents: [],
    agentsLoaded: false,
  }
  let reloading = false
  let revision = 0
  const changed = () => {
    revision++
    bump()
  }

  const defs = () => board().customFieldDefs
  const card = () => (state.cardId ? core.getCard(board(), state.cardId) : undefined)

  /** The form as it is now: the editors' text, the selects and the choice fields. */
  function current() {
    const custom = {}
    for (const def of defs()) {
      if (def.formula) continue
      if (TEXT_TYPES[def.type]) {
        const editor = customEditors.get(def.id)
        custom[def.id] = editor ? editor.Text() : (state.base && state.base.custom[def.id]) || ""
      } else custom[def.id] = state.choices[def.id] !== undefined ? state.choices[def.id] : (MULTI_TYPES[def.type] ? [] : "")
    }
    return {
      title: editors.title.Text(),
      columnId: state.selects.columnId,
      priority: state.selects.priority,
      issueType: state.selects.issueType,
      assignee: editors.assignee.Text(),
      parentId: state.selects.parentId,
      startDate: editors.startDate.Text(),
      dueDate: editors.dueDate.Text(),
      description: editors.description.Text(),
      estimate: editors.estimate.Text(),
      spent: editors.spent.Text(),
      remaining: editors.remaining.Text(),
      custom,
    }
  }

  const missingEditors = () => defs().some((def) => !def.formula && TEXT_TYPES[def.type] && !customEditors.has(def.id))

  /** Fills the form from the saved card. Never called while drawing (it sets editors and may make them). */
  function load(saved) {
    const draft = draftOf(saved, defs())
    for (const name of FIELDS) editors[name].SetText(draft[name])
    state.selects = { columnId: draft.columnId, priority: draft.priority, issueType: draft.issueType, parentId: draft.parentId }
    state.choices = {}
    for (const def of defs()) {
      if (def.formula) continue
      if (TEXT_TYPES[def.type]) {
        if (!customEditors.has(def.id)) customEditors.set(def.id, makeCustom(def.id))
        customEditors.get(def.id).SetText(draft.custom[def.id])
      } else state.choices[def.id] = draft.custom[def.id]
    }
    state.base = draft
    state.errors = {}
    changed()
  }

  /** The editable custom fields now, against those the form was loaded with (a definition added or removed elsewhere). */
  const editableDefs = () => defs().filter((def) => !def.formula)
  function defsChanged() {
    if (!state.base) return false
    const now = editableDefs().map((def) => def.id).sort().join("\n")
    const loaded = Object.keys(state.base.custom).sort().join("\n")
    return now !== loaded || missingEditors()
  }
  /**
   * Brings the form's custom fields in line with the definitions without touching the user's edits: a new definition
   * gets its saved value (and an editor), a removed one leaves the form. Never called while drawing.
   */
  function rebaseDefs() {
    const saved = card()
    if (!saved || !state.base) return
    const live = draftOf(saved, defs())
    const base = Object.assign({}, state.base, { custom: {} })
    const choices = {}
    for (const def of editableDefs()) {
      const known = Object.prototype.hasOwnProperty.call(state.base.custom, def.id)
      base.custom[def.id] = known ? state.base.custom[def.id] : live.custom[def.id]
      if (TEXT_TYPES[def.type]) {
        if (!customEditors.has(def.id)) {
          customEditors.set(def.id, makeCustom(def.id))
          customEditors.get(def.id).SetText(base.custom[def.id])
        }
      } else choices[def.id] = known && state.choices[def.id] !== undefined ? state.choices[def.id] : live.custom[def.id]
    }
    // A removed definition's editor goes too, so a later definition can never reuse its text.
    const live2 = {}
    for (const def of editableDefs()) live2[def.id] = true
    Array.from(customEditors.keys()).forEach((id) => { if (!live2[id]) customEditors.delete(id) })
    state.base = base
    state.choices = choices
    changed()
  }

  /** A draft with only the custom fields both the form and the definitions have, so a definition change alone is no edit. */
  function comparable(draft) {
    const custom = {}
    for (const def of editableDefs()) {
      if (Object.prototype.hasOwnProperty.call(state.base.custom, def.id)) custom[def.id] = draft.custom[def.id]
    }
    return Object.assign({}, draft, { custom })
  }
  const dirty = () => !!state.base && !same(comparable(current()), comparable(state.base))
  /** Unsaved edits while the saved card changed elsewhere (detail.tsx `conflict`). */
  function conflict() {
    const saved = card()
    // Until the form is rebased on changed definitions, the comparison is not meaningful.
    if (!saved || !state.base || defsChanged() || !dirty()) return false
    const live = draftOf(saved, defs())
    return !same(state.base, live) && !same(current(), live)
  }

  function loadAgents() {
    if (state.agentsLoaded || !options.loadAgents) return
    state.agentsLoaded = true
    Promise.resolve(options.loadAgents()).then((names) => {
      state.agents = Array.isArray(names) ? names : []
      changed()
    }, () => {})
  }

  const clearError = (key) => {
    if (!state.errors[key]) return
    const next = Object.assign({}, state.errors)
    delete next[key]
    state.errors = next
  }
  for (const name of FIELDS) editors[name].Changed.Connect(() => clearError(name))
  /** A custom text field's editor; typing clears its error, as the legacy onChange did (detail.tsx 438-444). */
  function makeCustom(defId) {
    const editor = make()
    editor.Changed.Connect(() => clearError(`custom:${defId}`))
    return editor
  }

  // The link search: ArrowDown and ArrowUp wrap through the results, Escape clears (detail.tsx 649-665).
  linkQuery.Changed.Connect(() => { state.linkActive = 0 })
  linkQuery.KeyPressed.Connect((key) => {
    if (key === "Escape") {
      linkQuery.SetText("")
      changed()
      return
    }
    const list = actions.linkResults()
    if (!list.length) return
    if (key === "ArrowDown") state.linkActive = (state.linkActive + 1) % list.length
    else if (key === "ArrowUp") state.linkActive = (state.linkActive - 1 + list.length) % list.length
    else return
    changed()
  })

  /**
   * After a save with keystrokes since (detail.tsx 204-215): the saved card becomes the base, every field the user did
   * not change during the save takes its saved (possibly normalised) value, and only the later keystrokes stay.
   */
  function carryForward(saved, submitted) {
    const base = draftOf(saved, defs())
    const local = current()
    for (const name of FIELDS) {
      if (local[name] === submitted[name] && editors[name].Text() !== base[name]) editors[name].SetText(base[name])
    }
    const selects = Object.assign({}, state.selects)
    for (const name of ["columnId", "priority", "issueType", "parentId"]) {
      if (local[name] === submitted[name]) selects[name] = base[name]
    }
    state.selects = selects
    const choices = Object.assign({}, state.choices)
    for (const def of editableDefs()) {
      if (!same(local.custom[def.id], submitted.custom[def.id])) continue
      if (TEXT_TYPES[def.type]) {
        const editor = customEditors.get(def.id)
        if (editor && editor.Text() !== base.custom[def.id]) editor.SetText(base.custom[def.id])
      } else choices[def.id] = base.custom[def.id]
    }
    state.choices = choices
    state.base = base
    changed()
  }

  /** Asks before dropping unsaved edits (Back, and opening another card). */
  async function leave(then) {
    if (!dirty()) return then()
    const ok = await Dialog.ConfirmAsync({ title: "Discard changes?", body: "Your edits to this card are not saved.", confirmLabel: "Discard", destructive: true })
    if (ok) then()
  }

  // History belongs to this detail, not the project shared by all open tabs.
  function loadHistory() {
    if (!board().commentCounts) return
    const id = state.cardId
    const version = session.version()
    const slot = { version }
    state.history = slot
    defer(async () => {
      if (state.history !== slot || session.disposed) return
      try {
        slot.data = await session.history(id, version)
      } catch (error) {
        slot.error = true
      }
      if (state.history === slot && !session.disposed) changed()
    })
  }

  const actions = {
    clearHistory() { state.history = undefined },
    retryHistory() { loadHistory(); changed() },
    /** Shows a card: a fresh form, the description preview, no open reply or edit. */
    open(cardId) {
      const saved = core.getCard(board(), cardId)
      state.cardId = cardId
      state.history = undefined
      if (saved) loadHistory()
      state.preview = true
      state.replyTo = undefined
      state.editing = undefined
      state.linkActive = 0
      linkQuery.SetText("")
      comment.SetText("")
      if (saved) load(saved)
      else {
        state.base = undefined
        changed()
      }
      loadAgents()
    },
    /**
     * Called while drawing: when the saved card changed and the form has no unsaved edits, the form reloads after
     * this draw. It never changes anything itself.
     */
    sync() {
      if (board().commentCounts && (!state.history || state.history.version !== session.version())) loadHistory()
      const saved = card()
      if (!saved || state.saving || reloading) return
      // A custom-field definition added or removed elsewhere: rebase first, keeping any edits (review of card 12.2).
      if (defsChanged()) {
        reloading = true
        defer(() => {
          reloading = false
          rebaseDefs()
        })
        return
      }
      if (state.base && same(draftOf(saved, defs()), state.base)) return
      if (state.base && dirty()) return
      reloading = true
      defer(() => {
        reloading = false
        const latest = card()
        if (latest && !dirty()) load(latest)
      })
    },
    dirty,
    conflict,
    current,
    card,
    back: () => leave(() => options.back()),
    openOther: (id) => leave(() => options.openCard(id)),
    setSelect(field, value) {
      if (typeof value !== "string" || !(field in state.selects) || state.selects[field] === value) return
      state.selects = Object.assign({}, state.selects, { [field]: value })
      changed()
    },
    setChoice(defId, value) {
      state.choices = Object.assign({}, state.choices, { [defId]: value })
      clearError(`custom:${defId}`)
      changed()
    },
    toggleChoice(defId, option, on) {
      const list = Array.isArray(state.choices[defId]) ? state.choices[defId] : []
      const next = on ? list.filter((x) => x !== option).concat([option]) : list.filter((x) => x !== option)
      actions.setChoice(defId, next)
    },
    setPreview(on) {
      if (state.preview === !!on) return
      state.preview = !!on
      changed()
    },
    async discardMine() {
      const before = JSON.stringify(current())
      const ok = await Dialog.ConfirmAsync({ title: "Discard your edits?", body: "Show the latest saved card instead.", confirmLabel: "Discard", destructive: true })
      const saved = card()
      // Edits made while the confirmation was open are not discarded unseen (detail.tsx 267: `edit() === local`).
      if (ok && saved && JSON.stringify(current()) === before) load(saved)
    },

    /** Validates and saves the whole form as one `update` (detail.tsx `save`). */
    async save() {
      const saved = card()
      if (state.saving || !saved || !dirty() || conflict()) return undefined
      const d = current()
      const problems = {}
      if (!d.title.trim()) problems.title = "A card needs a title."
      const est = minutes(d.estimate)
      const spent = minutes(d.spent)
      const remaining = minutes(d.remaining)
      if (est === "bad") problems.estimate = "Enter minutes, 0 or more."
      if (spent === "bad") problems.spent = "Enter minutes, 0 or more."
      if (remaining === "bad") problems.remaining = "Enter minutes, 0 or more."
      const start = d.startDate.trim()
      const due = d.dueDate.trim()
      if (start && !validDate(start)) problems.startDate = "Enter a date like 2026-12-31."
      if (due && !validDate(due)) problems.dueDate = "Enter a date like 2026-12-31."
      if (!problems.startDate && !problems.dueDate && start && due && start > due) problems.dueDate = "The due date is before the start date."
      const custom = {}
      for (const def of defs()) {
        if (def.formula) continue
        let value = d.custom[def.id]
        if (def.type === "number" && typeof value === "string") value = value.trim() === "" ? "" : Number(value)
        const message = core.validateField(def, value)
        if (message) problems[`custom:${def.id}`] = message
        if (value === "" || value === undefined || (Array.isArray(value) && !value.length)) continue
        custom[def.id] = value
      }
      if (Object.keys(problems).length) {
        state.errors = problems
        toast.error("Check the highlighted fields")
        changed()
        return undefined
      }
      const patch = {
        title: d.title,
        columnId: d.columnId,
        priority: d.priority,
        issueType: d.issueType,
        assignee: d.assignee,
        parentId: d.parentId || null,
        startDate: start || null,
        dueDate: due || null,
        description: d.description,
        estimateMinutes: est,
        spentMinutes: spent === null ? 0 : spent,
        remainingMinutes: remaining,
        customFields: custom,
      }
      const submitted = JSON.stringify(d)
      const id = saved.id
      state.saving = true
      changed()
      try {
        const next = await session.commit(
          { kind: "update", id, patch },
          { success: "Card saved", canCommit: () => JSON.stringify(current()) === submitted && !conflict() },
        )
        const after = next && core.getCard(next, id)
        if (after && state.cardId === id) {
          // The save may normalize values. Without keystrokes since, show the saved card; with them, keep them and
          // compare against what was saved.
          if (JSON.stringify(current()) === submitted) load(after)
          else carryForward(after, JSON.parse(submitted))
        }
        return next
      } finally {
        state.saving = false
        changed()
      }
    },

    // ── Links (detail.tsx `Links`) ──
    linkResults() {
      const saved = card()
      if (!saved || !linkQuery.Text().trim()) return []
      return core.quickFind(board().cards.filter((c) => c.id !== saved.id), linkQuery.Text(), 8)
    },
    setLinkType(value) {
      if (["blocks", "blocked_by", "relates_to"].indexOf(value) < 0 || state.linkType === value) return
      state.linkType = value
      changed()
    },
    hoverLink(index) {
      if (state.linkActive === index) return
      state.linkActive = index
      changed()
    },
    async addLink(linkedId) {
      const saved = card()
      if (!saved || !linkedId) return undefined
      const next = await session.commit({ kind: "addLink", id: saved.id, linkedId, type: state.linkType }, { success: "Link added" })
      if (next) {
        linkQuery.SetText("")
        state.linkActive = 0
        changed()
      }
      return next
    },
    addActiveLink() {
      const list = actions.linkResults()
      const pick = list[Math.min(state.linkActive, list.length - 1)]
      return pick ? actions.addLink(pick.id) : Promise.resolve(undefined)
    },
    removeLink: (linkId) => session.commit({ kind: "removeLink", id: linkId }, { success: "Link removed" }),

    // ── Comments (detail.tsx `Comments`) ──
    async post(parentId) {
      const saved = card()
      const editor = parentId ? reply : comment
      const body = editor.Text()
      if (!saved || !body.trim()) return undefined
      const next = await session.commit({ kind: "comment", id: saved.id, body, parentId: parentId || null }, { success: "Comment added" })
      if (next) {
        editor.SetText("")
        if (parentId) state.replyTo = undefined
        changed()
      }
      return next
    },
    startReply(commentId) {
      state.replyTo = commentId
      reply.SetText("")
      changed()
    },
    cancelReply() {
      state.replyTo = undefined
      changed()
    },
    startEdit(commentId) {
      const found = (state.history && state.history.data || board()).comments.find((c) => c.id === commentId)
      if (!found) return
      state.editing = commentId
      edit.SetText(found.body)
      changed()
    },
    cancelEdit() {
      state.editing = undefined
      changed()
    },
    async saveEdit() {
      const id = state.editing
      if (!id) return undefined
      const next = await session.commit({ kind: "editComment", id, body: edit.Text() }, { success: "Comment updated" })
      if (next) {
        state.editing = undefined
        changed()
      }
      return next
    },
    react: (commentId, glyph) => session.commit({ kind: "react", id: commentId, glyph }, { quiet: true }),

    // ── @mentions (src/ui/mention-input.tsx): suggestions of the server's agents at the caret ──
    mentionsFor(editor) {
      if (!state.agents.length) return []
      const text = editor.Text()
      const selection = editor.Selection()
      const caret = indexOfByte(text, selection ? selection.stop : core.utf8ByteLength(text))
      const query = core.mentionQuery(text, caret)
      return query ? core.mentionCandidates(state.agents, query.query) : []
    },
    insertMention(editor, name) {
      const text = editor.Text()
      const selection = editor.Selection()
      const caret = indexOfByte(text, selection ? selection.stop : core.utf8ByteLength(text))
      const result = core.insertMention(text, caret, name)
      editor.SetText(result.text)
      const at = byteOf(result.text, result.caret)
      editor.SetSelection(at, at)
      editor.Focus()
      changed()
    },
  }

  const versionOf = (editor) => editor.Version()
  return {
    state,
    actions,
    editors,
    linkQuery,
    comment,
    reply,
    edit,
    customEditor: (defId) => customEditors.get(defId),
    /** Everything the detail draws from that can change outside the board; part of the panel's memo version. */
    version() {
      const parts = [revision]
      for (const name of FIELDS) parts.push(versionOf(editors[name]))
      parts.push(versionOf(linkQuery), versionOf(comment), versionOf(reply), versionOf(edit))
      customEditors.forEach((editor) => parts.push(versionOf(editor)))
      return parts.join(".")
    },
  }
}

module.exports = { createDetail, draftOf, indexOfByte, minutes }
