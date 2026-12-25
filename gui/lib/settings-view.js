// Board settings (port of src/ui/settings.tsx): columns (add, rename, reorder, delete with a target, WIP limit, done),
// custom field definitions, and export and import of the board file (card 31). `createSettingsActions` holds the
// screen's state and actions with the host services passed in, so tests use fakes; `settingsView` draws it.
//
// Differences from the legacy page, because host editors cannot be made while drawing: a column's or field's name,
// a WIP limit, field options and a formula are changed through a prompt (pencil and WIP buttons) instead of an inline
// field per row. The add forms keep their fields (made once with the controller).
const ui = require("@opencode/ui")
const core = require("./core")
const { FONT, emptyState, formColumn, inputField, label } = require("./theme")

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`
const MAX_MB = core.BOARD_FILE_MAX_BYTES / 1024 / 1024

/**
 * options:
 * - session: the board session (commit, board, version, raw, projectID, directory).
 * - Dialog: the window's Dialog service (ConfirmAsync, SelectAsync, PromptAsync).
 * - toast: { show, success, error }.
 * - createEditor(text): ctx.CreateEditor, called once here.
 * - files: { save(name, content) -> Promise<{ path?, error? }>, pick() -> Promise<string | null>,
 *   readBoard(path) -> Promise<{ board, label } | { error }> }, or undefined when this window cannot save or open
 *   files (init.js boardFiles).
 * - bump(): redraws the panel.
 */
function createSettingsActions(options) {
  const session = options.session
  const Dialog = options.Dialog
  const toast = options.toast
  const files = options.files
  const bump = options.bump
  const board = () => session.board()
  const state = {
    newColumn: options.createEditor(""),
    position: "end",
    fieldName: options.createEditor(""),
    fieldType: "text",
    fieldOptions: options.createEditor(""),
    fieldFormula: options.createEditor(""),
    importing: false,
  }

  const column = (id) => core.findColumn(board(), id)
  const fieldDef = (id) => board().customFieldDefs.find((def) => def.id === id)
  const cardsIn = (id) => board().cards.filter((card) => card.columnId === id).length

  const actions = {
    setPosition(value) {
      if (typeof value !== "string" || value === state.position) return
      state.position = value
      bump()
    },
    async addColumn() {
      const name = state.newColumn.Text()
      if (!name.trim()) return undefined
      const columns = board().columns
      const after = columns.findIndex((col) => col.id === state.position)
      const index = state.position === "end" || after < 0 ? columns.length : after + 1
      const saved = await session.commit({ kind: "addColumn", name, index }, { success: "Column added" })
      if (saved) {
        state.newColumn.SetText("")
        state.position = "end"
        bump()
      }
      return saved
    },
    async renameColumn(id) {
      const current = column(id)
      if (!current) return undefined
      const name = await Dialog.PromptAsync({ title: `Rename ${current.name}`, initial: current.name, placeholder: "Column name", confirmLabel: "Rename" })
      if (name == null || name.trim() === current.name) return undefined
      return session.commit({ kind: "updateColumn", id, patch: { name } }, { success: "Column renamed" })
    },
    async setWip(id) {
      const current = column(id)
      if (!current) return undefined
      const text = await Dialog.PromptAsync({
        title: `WIP limit for ${current.name}`,
        body: "The most cards this column should hold. Leave it empty for no limit.",
        initial: current.wipLimit === null ? "" : String(current.wipLimit),
        placeholder: "No WIP",
        confirmLabel: "Save",
      })
      if (text == null) return undefined
      const value = text.trim() ? Number(text.trim()) : null
      if (value !== null && (!isFinite(value) || value < 1 || Math.floor(value) !== value)) {
        toast.error("The WIP limit was not changed", "A WIP limit is a whole number of cards, 1 or more.")
        return undefined
      }
      if (value === current.wipLimit) return undefined
      return session.commit({ kind: "updateColumn", id, patch: { wipLimit: value } }, { success: value === null ? "WIP limit cleared" : "WIP limit set" })
    },
    setDone: (id, done) => session.commit({ kind: "updateColumn", id, patch: { done: !!done } }, { quiet: true }),
    moveColumn(id, index) {
      const columns = board().columns
      if (index < 0 || index >= columns.length) return Promise.resolve(undefined)
      return session.commit({ kind: "moveColumn", id, index }, { quiet: true })
    },
    async deleteColumn(id) {
      const current = column(id)
      if (!current) return undefined
      const others = board().columns.filter((col) => col.id !== id)
      if (!others.length) {
        toast.error("A board needs at least one column.")
        return undefined
      }
      const count = cardsIn(id)
      let target = others[0].id
      if (count) {
        target = await Dialog.SelectAsync({
          title: `Move ${plural(count, "card")} from ${current.name} to…`,
          options: others.map((col) => ({ value: col.id, label: col.name })),
        })
        if (!target) return undefined
      }
      const destination = others.find((col) => col.id === target)
      const ok = await Dialog.ConfirmAsync({
        title: `Delete ${current.name}?`,
        body: count ? `Its cards move to ${destination ? destination.name : "another column"}.` : "It has no cards.",
        confirmLabel: "Delete",
        destructive: true,
      })
      if (!ok) return undefined
      return session.commit({ kind: "deleteColumn", id, targetId: target }, { undo: "Column deleted" })
    },

    setFieldType(value) {
      if (core.FIELD_TYPES.indexOf(value) < 0 || value === state.fieldType) return
      state.fieldType = value
      bump()
    },
    async addField() {
      const name = state.fieldName.Text()
      if (!name.trim()) return undefined
      const type = state.fieldType
      const def = { name, type }
      if (core.CHOICE_TYPES.indexOf(type) >= 0) def.options = state.fieldOptions.Text().split(",")
      const formula = state.fieldFormula.Text()
      if ((type === "date" || type === "text") && formula.trim()) def.formula = formula
      const saved = await session.commit({ kind: "addField", def }, { success: "Field added" })
      if (saved) {
        state.fieldName.SetText("")
        state.fieldOptions.SetText("")
        state.fieldFormula.SetText("")
        bump()
      }
      return saved
    },
    /** Prompts for one property of a field (name, options or formula) and saves it. */
    async editField(id, property) {
      const def = fieldDef(id)
      if (!def) return undefined
      const specs = {
        name: { title: `Rename ${def.name}`, initial: def.name, placeholder: "Field name" },
        options: { title: `Options of ${def.name}`, body: "Comma separated.", initial: (def.options || []).join(", "), placeholder: "EMEA, AMER" },
        formula: { title: `Formula of ${def.name}`, body: "Optional, for example \"due + 3 days\". Leave it empty for no formula.", initial: def.formula || "", placeholder: "No formula" },
      }
      const spec = specs[property]
      if (!spec) return undefined
      const value = await Dialog.PromptAsync(Object.assign({ confirmLabel: "Save" }, spec))
      if (value == null || value === spec.initial) return undefined
      const patch = property === "options" ? { options: value.split(",") } : { [property]: value }
      return session.commit({ kind: "updateField", id, patch }, { success: "Field updated" })
    },
    async removeField(id) {
      const def = fieldDef(id)
      if (!def) return undefined
      const ok = await Dialog.ConfirmAsync({
        title: `Remove ${def.name}?`,
        body: "Its value is removed from every card.",
        confirmLabel: "Remove",
        destructive: true,
      })
      if (!ok) return undefined
      return session.commit({ kind: "removeField", id }, { undo: "Field removed" })
    },

    // ── Export and import (card 31) ──
    async exportBoard() {
      if (!files) {
        toast.error("Could not export the board", "This window cannot save files.")
        return undefined
      }
      const name = core.projectName(session.directory) || null
      try {
        const content = core.exportBoard(session.fullBoard ? await session.fullBoard() : board(), { label: name })
        // Never write a file the import would refuse.
        if (core.utf8ByteLength(content) > core.BOARD_FILE_MAX_BYTES) {
          toast.error("Could not export the board", `The board is larger than the ${MAX_MB} MB an import accepts.`)
          return undefined
        }
        const result = await files.save(core.exportFileName(name), content)
        if (!result || result.error) {
          if (result && result.error) toast.error("Could not export the board", result.error)
          return undefined
        }
        toast.success("Board exported", `${plural(board().cards.length, "card")} saved to the file.`)
        return result
      } catch (error) {
        toast.error("Could not export the board", error && error.message ? error.message : String(error))
        return undefined
      }
    },
    async importBoard() {
      if (state.importing) return undefined
      if (!files) {
        toast.error("Could not import the board", "This window cannot open files.")
        return undefined
      }
      state.importing = true
      bump()
      try {
        const path = await files.pick()
        if (!path) return undefined
        // Read, size-checked and parsed by init.js (the server half reads it on a local server; see boardFiles).
        const parsed = await files.readBoard(path)
        if (!parsed || parsed.error || !parsed.board) {
          toast.error("Could not import the board", (parsed && parsed.error) || "The file could not be read.")
          return undefined
        }
        const mode = await Dialog.SelectAsync({
          title: `Import ${plural(parsed.board.cards.length, "card")}${parsed.label ? ` from ${parsed.label}` : ""}`,
          options: [
            { value: "merge", label: "Add to this board", description: "Adds what is missing; keeps everything already here" },
            { value: "replace", label: "Replace this board", description: "Makes this board an exact copy of the file" },
          ],
        })
        if (mode !== "merge" && mode !== "replace") return undefined
        // Bind the import to the board on screen now: a change while the confirmation is open must refuse, never
        // write a document built from the old board over a newer edit or onto another board.
        const target = { projectID: session.projectID(), version: session.version(), raw: session.raw() }
        const current = session.fullBoard ? await session.fullBoard() : board()
        const isStale = () => session.disposed || session.projectID() !== target.projectID ||
          session.version() !== target.version || session.raw() !== target.raw
        const ok = await Dialog.ConfirmAsync({
          title: mode === "replace" ? "Replace this board with the file?" : "Add the file's cards to this board?",
          body: core.previewText(core.previewImport(current, parsed.board), mode),
          confirmLabel: mode === "replace" ? "Replace" : "Import",
          destructive: mode === "replace",
        })
        if (!ok) return undefined
        if (isStale()) {
          toast.error("Board was not imported", "The board changed while the confirmation was open, so nothing was written. Import the file again.")
          return undefined
        }
        const next = core.applyImport(current, parsed.board, mode)
        return await session.commit(
          { kind: "import", doc: core.encodeBoard(next) },
          { undo: mode === "replace" ? "Board replaced from the file" : "Cards imported", canCommit: () => !isStale() },
        )
      } catch (error) {
        toast.error("Could not import the board", error && error.message ? error.message : String(error))
        return undefined
      } finally {
        state.importing = false
        bump()
      }
    },
  }
  return { state, actions }
}

function section(key, title, children) {
  return ui.col({ key, gap: 8, pt: 16 }, [ui.text(title, Object.assign({ key: "section-title", color: "text-strong", role: "heading" }, FONT.title))].concat(children))
}

/** Rows separated by a hairline, as the legacy rows' bottom border. */
function rowsWithDividers(rows) {
  const out = []
  rows.forEach((row, index) => {
    out.push(row)
    out.push(ui.divider({ key: `divider:${index}` }))
  })
  return out
}

function labelled(key, text, control, width) {
  return ui.col({ key, gap: 4, grow: width ? 0 : 1, w: width, minW: width ? undefined : 140 }, [label(text, "meta", { key: "label", color: "text-weak" }), control])
}

function columnRow(m, column, index, count) {
  const a = m.actions
  const cards = m.board.cards.filter((card) => card.columnId === column.id).length
  return ui.row({ key: `column:${column.id}`, gap: 6, align: "center", py: 6, wrap: true }, [
    ui.box({ key: "name", grow: 1, minW: 120 }, [label(column.name, "body", { color: "text-base", truncate: true })]),
    ui.button({
      key: "wip",
      text: column.wipLimit === null ? "No WIP" : `WIP ${column.wipLimit}`,
      label: `WIP limit for ${column.name}`,
      size: "small",
      variant: "ghost-muted",
      onPress: () => a.setWip(column.id),
    }),
    ui.row({ key: "done", gap: 4, align: "center" }, [
      ui.switch({ key: "done-switch", label: `${column.name} is a done column`, checked: !!column.done, onChange: (event) => a.setDone(column.id, event && typeof event.checked === "boolean" ? event.checked : !column.done) }),
      label("Done", "meta", { key: "done-label", color: "text-weak" }),
    ]),
    label(plural(cards, "card"), "meta", { key: "count", color: "text-weaker", noWrap: true, w: 56 }),
    ui.iconButton({ key: "left", icon: "chevron-left", size: "small", label: `Move ${column.name} left`, help: `Move ${column.name} left`, disabled: index === 0, onPress: () => a.moveColumn(column.id, index - 1) }),
    ui.iconButton({ key: "right", icon: "chevron-right", size: "small", label: `Move ${column.name} right`, help: `Move ${column.name} right`, disabled: index === count - 1, onPress: () => a.moveColumn(column.id, index + 1) }),
    ui.iconButton({ key: "rename", icon: "pencil-line", size: "small", label: `Rename ${column.name}`, help: `Rename ${column.name}`, onPress: () => a.renameColumn(column.id) }),
    ui.iconButton({ key: "delete", icon: "trash", size: "small", label: `Delete ${column.name}`, help: `Delete ${column.name}`, onPress: () => a.deleteColumn(column.id) }),
  ])
}

function columnsSection(m) {
  const s = m.settings
  const columns = m.board.columns
  const empty = !s.newColumn.Text().trim()
  return section("columns", "Columns", [
    ui.col({ key: "column-rows" }, rowsWithDividers(columns.map((column, index) => columnRow(m, column, index, columns.length)))),
    ui.row({ key: "add-column", gap: 8, align: "end", wrap: true }, [
      labelled("new-column", "New column", inputField({ key: "new-column-field", editor: s.newColumn, label: "New column name", placeholder: "Blocked", onSubmit: () => m.actions.addColumn() })),
      labelled("position", "Position", ui.select({
        key: "position-select",
        label: "Position",
        value: s.position,
        options: [{ value: "end", label: "At the end" }].concat(columns.map((col) => ({ value: col.id, label: `After ${col.name}` }))),
        onChange: (event) => m.actions.setPosition(event && event.value),
      }), 170),
      ui.button({ key: "add-column-button", text: "Add column", icon: "plus", variant: "contrast", disabled: empty, onPress: () => m.actions.addColumn() }),
    ]),
  ])
}

function fieldRow(m, def) {
  const a = m.actions
  const choice = core.CHOICE_TYPES.indexOf(def.type) >= 0
  const formula = def.formula !== undefined || def.type === "date" || def.type === "text"
  const facts = [core.FIELD_TYPE_LABEL[def.type]]
  if (choice) facts.push((def.options || []).join(", ") || "No options")
  if (formula && def.formula) facts.push(`= ${def.formula}`)
  return ui.row({ key: `field:${def.id}`, gap: 6, align: "center", py: 6, wrap: true }, [
    ui.col({ key: "about", grow: 1, minW: 140, gap: 2 }, [
      label(def.name, "body", { key: "name", color: "text-base", truncate: true }),
      label(facts.join(" · "), "meta", { key: "facts", color: "text-weak", wrap: true }),
    ]),
    ui.iconButton({ key: "rename", icon: "pencil-line", size: "small", label: `Rename ${def.name}`, help: `Rename ${def.name}`, onPress: () => a.editField(def.id, "name") }),
    choice ? ui.button({ key: "options", text: "Options", icon: "bullet-list", size: "small", variant: "ghost-muted", label: `Options of ${def.name}`, onPress: () => a.editField(def.id, "options") }) : null,
    formula ? ui.button({ key: "formula", text: "Formula", icon: "code", size: "small", variant: "ghost-muted", label: `Formula of ${def.name}`, onPress: () => a.editField(def.id, "formula") }) : null,
    ui.iconButton({ key: "remove", icon: "trash", size: "small", label: `Remove ${def.name}`, help: `Remove ${def.name}`, onPress: () => a.removeField(def.id) }),
  ])
}

function fieldsSection(m) {
  const s = m.settings
  const defs = m.board.customFieldDefs
  const type = s.fieldType
  return section("fields", "Custom fields", [
    defs.length
      ? ui.col({ key: "field-rows" }, rowsWithDividers(defs.map((def) => fieldRow(m, def))))
      : label("No custom fields.", "body", { key: "no-fields", color: "text-weaker" }),
    ui.row({ key: "add-field", gap: 12, align: "end", wrap: true }, [
      labelled("field-name", "Field name", inputField({ key: "field-name-field", editor: s.fieldName, label: "Field name", placeholder: "Release date" })),
      labelled("field-type", "Type", ui.select({
        key: "field-type-select",
        label: "Field type",
        value: type,
        options: core.FIELD_TYPES.map((t) => ({ value: t, label: core.FIELD_TYPE_LABEL[t] })),
        onChange: (event) => m.actions.setFieldType(event && event.value),
      }), 150),
      core.CHOICE_TYPES.indexOf(type) >= 0
        ? labelled("field-options", "Options (comma separated)", inputField({ key: "field-options-field", editor: s.fieldOptions, label: "Options", placeholder: "EMEA, AMER" }))
        : null,
      type === "date" || type === "text"
        ? labelled("field-formula", "Formula (optional, e.g. \"due + 3 days\")", inputField({ key: "field-formula-field", editor: s.fieldFormula, label: "Formula", placeholder: "due + 3 days" }))
        : null,
      ui.button({ key: "add-field-button", text: "Add field", icon: "plus", disabled: !s.fieldName.Text().trim(), onPress: () => m.actions.addField() }),
    ]),
  ])
}

function transferSection(m) {
  return section("transfer", "Export and import", [
    label("Save this board to a file, or load a board file from this or another project or machine. Import shows what it will add or replace and asks before writing.", "body", { key: "transfer-help", color: "text-weak", wrap: true }),
    ui.row({ key: "transfer-actions", gap: 8, wrap: true }, [
      ui.button({ key: "export", text: "Export board", icon: "download", onPress: () => m.actions.exportBoard() }),
      ui.button({ key: "import", text: "Import board", icon: "open-file", disabled: m.settings.importing, onPress: () => m.actions.importBoard() }),
    ]),
  ])
}

/** The Board settings screen. m: the panel model with `settings` (createSettingsActions state). */
function settingsView(m) {
  if (!m.board) return emptyState("settings-missing", "The board is not available.")
  return ui.col({ key: "settings", grow: 1, minH: 0 }, [
    ui.row({ key: "settings-header", gap: 8, align: "center", px: 12, pt: 12, pb: 8 }, [
      ui.iconButton({ key: "back", icon: "arrow-left", size: "small", variant: "ghost-muted", label: "Back to the board", help: "Back to the board", onPress: () => m.actions.back() }),
      ui.col({ key: "settings-title", grow: 1, minW: 0 }, [
        ui.text("Board settings", Object.assign({ key: "title", color: "text-strong", role: "heading" }, FONT.screen)),
        label("Columns, WIP limits, custom fields, export and import", "meta", { key: "meta", color: "text-weaker", truncate: true }),
      ]),
    ]),
    // A column: see board-view.js.
    ui.col({ key: "settings-body", grow: 1, minH: 0, scrollY: true, px: 12, pb: 12 }, [
      formColumn("sections", m.width, [columnsSection(m), fieldsSection(m), transferSection(m)]),
    ]),
  ])
}

module.exports = { createSettingsActions, settingsView }
