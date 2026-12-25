// New card dialog (port of src/ui/create.tsx): title, status, assignee, priority, type, due date, estimate and
// description, with the started-goal length note. Opened from the header's New card button and the /card command.
// `createCreator` holds the form with no host inside (its fields are host editors made in setup); `createView` draws
// it. 2.6 has no date picker, so the due date is a `YYYY-MM-DD` field that is checked before saving.
const ui = require("@opencode/ui")
const { cardDialog } = require("./card-dialog")
const core = require("./core")
const { label } = require("./theme")

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/

/** Groups thousands with commas (the legacy toLocaleString output for en), without relying on the host's locale. */
function grouped(value) {
  return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ",")
}

/** A real calendar date in `YYYY-MM-DD`, or false. */
function validDate(text) {
  const match = DATE.exec(text)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

/** The note under the title when a started goal would shorten it or leave little room (create.tsx goalNote). */
function goalNote(title) {
  if (!title.trim()) return undefined
  const preview = core.cardGoalPreview({ id: "new-card", title }, "")
  if (preview.clipped || preview.raw > preview.limit) {
    return `A started goal would shorten this title: ${grouped(preview.raw)} characters against a ${grouped(preview.limit)} limit. The card keeps its full title; a shorter title keeps the whole title in the goal.`
  }
  if (preview.room < 200) {
    return `A started goal from this card would use ${grouped(preview.raw)} of ${grouped(preview.limit)} characters. A shorter title leaves more room for the owner prompt.`
  }
  return undefined
}

/**
 * options:
 * - editors: { title, assignee, due, estimate, description }, host editors made in setup.
 * - changed(): asks the window to redraw.
 */
function createCreator(options) {
  const editors = options.editors
  const changed = options.changed || (() => {})
  let revision = 0
  let form = { key: undefined, projectID: undefined, parentId: null, columnId: "", priority: "none", issueType: "task", token: 0 }
  let tokens = 0
  let error
  let busy = false
  const bump = () => {
    revision++
    changed()
  }
  editors.title.Changed.Connect(() => {
    if (error) {
      error = undefined
      bump()
    }
  })

  return {
    editors,
    /** A fresh form for the board `key` (project `projectID`), with the request's title, column or parent. */
    begin(key, projectID, board, initial) {
      const start = initial || {}
      const first = board.columns.length ? board.columns[0].id : ""
      const column = start.columnId && core.findColumn(board, start.columnId) ? start.columnId : first
      // A new token per form: a save still running for an earlier form never closes or changes this one.
      form = { key, projectID, parentId: start.parentId || null, columnId: column, priority: "none", issueType: "task", token: ++tokens }
      error = undefined
      busy = false
      editors.title.SetText(start.title || "")
      editors.assignee.SetText("")
      editors.due.SetText("")
      editors.estimate.SetText("")
      editors.description.SetText("")
      bump()
    },
    key: () => form.key,
    form: () => form,
    error: () => error,
    busy: () => busy,
    set(field, value) {
      if (typeof value !== "string" || form[field] === value) return
      form = Object.assign({}, form, { [field]: value })
      bump()
    },
    /** The `create` input, or an error to show. `projectID` is the board's project now. */
    validate(projectID) {
      const title = editors.title.Text()
      if (!title.trim()) return { error: "A card needs a title." }
      const estimate = editors.estimate.Text().trim()
      const minutes = estimate ? Number(estimate) : null
      if (minutes !== null && (!isFinite(minutes) || minutes < 0)) return { error: "The estimate is a number of minutes." }
      const due = editors.due.Text().trim()
      if (due && !validDate(due)) return { error: "The due date is a date like 2026-12-31." }
      // A dialog belongs to the board it opened on: a later project switch must never receive its card.
      if (!form.projectID || projectID !== form.projectID) {
        return { error: "The board changed while this dialog was open. The card was not saved to another project." }
      }
      return {
        input: {
          title,
          columnId: form.columnId,
          assignee: editors.assignee.Text(),
          priority: form.priority,
          issueType: form.issueType,
          dueDate: due || null,
          estimateMinutes: minutes,
          description: editors.description.Text(),
          parentId: form.parentId,
        },
      }
    },
    /**
     * Saves through the board session's commit. Resolves true when the card was created and this form is still the
     * open one (the caller closes the dialog). A failed save keeps the dialog open; the session already showed why.
     */
    async submit(session) {
      if (busy) return false
      const checked = this.validate(session.projectID())
      if (checked.error) {
        error = checked.error
        bump()
        return false
      }
      const token = form.token
      busy = true
      bump()
      try {
        const saved = await session.commit({ kind: "create", input: checked.input }, { success: "Card created" })
        return !!saved && form.token === token
      } finally {
        if (form.token === token) {
          busy = false
          bump()
        }
      }
    },
    version: () => `${revision}`,
  }
}

/** A field with its visible label above it (theme.tsx `Field`). */
function labelled(key, text, control) {
  return ui.col({ key, gap: 4, grow: 1, minW: 0 }, [label(text, "meta", { key: "label", color: "text-weak" }), control])
}

/** creator: createCreator; board: the board it saves into; actions: { submit(), cancel() }. */
function createView(creator, board, actions) {
  const form = creator.form()
  const error = creator.error()
  const busy = creator.busy()
  const note = goalNote(creator.editors.title.Text())
  return cardDialog("create", "New card", [
    ui.col({ key: "title-block", gap: 4 }, [
      labelled("title", "Title", ui.field({
        key: "title-field",
        editor: creator.editors.title,
        label: "Title",
        placeholder: "Task title",
        size: "large",
        invalid: !!error && !creator.editors.title.Text().trim(),
        onSubmit: () => actions.submit(),
      })),
      error ? label(error, "meta", { key: "error", color: "status-danger", wrap: true, role: "alert" }) : null,
      note ? label(note, "meta", { key: "goal-note", color: "text-weaker", wrap: true }) : null,
    ]),
    ui.row({ key: "row-status", gap: 12 }, [
      labelled("status", "Status", ui.select({
        key: "status-select",
        label: "Status",
        value: form.columnId,
        options: board.columns.map((column) => ({ value: column.id, label: column.name })),
        onChange: (event) => creator.set("columnId", event && event.value),
      })),
      labelled("assignee", "Assignee", ui.field({ key: "assignee-field", editor: creator.editors.assignee, label: "Assignee", placeholder: "Unassigned" })),
    ]),
    ui.row({ key: "row-priority", gap: 12 }, [
      labelled("priority", "Priority", ui.select({
        key: "priority-select",
        label: "Priority",
        value: form.priority,
        options: core.PRIORITIES.map((p) => ({ value: p, label: core.PRIORITY_LABEL[p] })),
        onChange: (event) => creator.set("priority", event && event.value),
      })),
      labelled("type", "Type", ui.select({
        key: "type-select",
        label: "Type",
        value: form.issueType,
        options: core.ISSUE_TYPES.map((t) => ({ value: t, label: core.ISSUE_TYPE_LABEL[t] })),
        onChange: (event) => creator.set("issueType", event && event.value),
      })),
    ]),
    ui.row({ key: "row-dates", gap: 12 }, [
      labelled("due", "Due date", ui.field({ key: "due-field", editor: creator.editors.due, label: "Due date", placeholder: "YYYY-MM-DD" })),
      labelled("estimate", "Estimate (minutes)", ui.field({ key: "estimate-field", editor: creator.editors.estimate, label: "Estimate (minutes)", placeholder: "min" })),
    ]),
    labelled("description", "Description", ui.field({
      key: "description-field",
      editor: creator.editors.description,
      label: "Description",
      placeholder: "Task description...",
      multiline: true,
      minH: 96,
    })),
    ui.row({ key: "footer", gap: 8, justify: "end" }, [
      ui.button({ key: "cancel", text: "Cancel", variant: "ghost", disabled: busy, onPress: () => actions.cancel() }),
      ui.button({ key: "create-card", text: busy ? "Creating…" : "Create card", variant: "contrast", disabled: busy, onPress: () => actions.submit() }),
    ]),
  ], { description: "Adds a card to this project's board.", gap: 16, scroll: true })
}

module.exports = { createCreator, createView, goalNote, validDate }
