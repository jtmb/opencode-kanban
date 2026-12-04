// Card detail (Ingenium TaskDetail): fields, description, time tracking, custom fields, hierarchy, links,
// linked sessions, threaded comments with reactions, and the activity log.
import { For, Show, createEffect, createMemo, createSignal, on, onMount } from "solid-js"
import {
  activityFor,
  ancestors,
  descendants,
  describeActivity,
  evaluateFormula,
  fieldValuesByName,
  getCard,
  LINK_LABEL,
  linksFor,
  parentCandidates,
  threads,
  timeDonut,
  validateField,
  type CardPatch,
} from "../board"
import {
  type Card,
  type CustomFieldDef,
  ISSUE_TYPE_LABEL,
  ISSUE_TYPES,
  type IssueType,
  type LinkType,
  PRIORITIES,
  PRIORITY_LABEL,
  type Priority,
  REACTIONS,
} from "../model"
import { quickFind } from "../quickfind"
import { confirmDelete } from "./board"
import type { Controller } from "./controller"
import { MentionTextarea } from "./mention-input"
import { loadAgents, openLinkedChat, openStartSessionDialog } from "./session-link"
import { SubtaskList } from "./subtasks"
import { LinkedStatuses } from "./swarm"
import {
  border,
  danger,
  EmptyState,
  Field,
  fieldStyle,
  faint,
  font,
  HeaderBar,
  layer1,
  muted,
  Pie,
  relativeTime,
  Section,
  text,
} from "./theme"

type Draft = {
  title: string
  columnId: string
  priority: Priority
  issueType: IssueType
  assignee: string
  parentId: string
  startDate: string
  dueDate: string
  description: string
  estimate: string
  spent: string
  remaining: string
  custom: Record<string, unknown>
}

function draftOf(card: Card): Draft {
  return {
    title: card.title,
    columnId: card.columnId,
    priority: card.priority,
    issueType: card.issueType,
    assignee: card.assignee,
    parentId: card.parentId ?? "",
    startDate: card.startDate ?? "",
    dueDate: card.dueDate ?? "",
    description: card.description,
    estimate: card.estimateMinutes === null ? "" : String(card.estimateMinutes),
    spent: String(card.spentMinutes),
    remaining: card.remainingMinutes === null ? "" : String(card.remainingMinutes),
    custom: { ...card.customFields },
  }
}

const minutes = (value: string): number | null | "bad" => {
  if (!value.trim()) return null
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : "bad"
}

export function CardDetail(props: { c: Controller; cardId: string; onBack: () => void; onOpen: (id: string) => void }) {
  const c = props.c
  const card = createMemo(() => getCard(c.board(), props.cardId))
  const [draft, setDraft] = createSignal<Draft | undefined>(card() ? draftOf(card()!) : undefined)
  const [errors, setErrors] = createSignal<Record<string, string>>({})
  const [saving, setSaving] = createSignal(false)
  const [preview, setPreview] = createSignal(true)
  const [agents, setAgents] = createSignal<string[]>([])
  onMount(() => void loadAgents(c).then(setAgents))

  // Opening another card resets the draft.
  createEffect(
    on(
      () => props.cardId,
      () => {
        const current = card()
        setDraft(current ? draftOf(current) : undefined)
        setErrors({})
      },
      { defer: true },
    ),
  )

  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    setDraft((d) => (d ? { ...d, [key]: value } : d))
    setErrors((e) => {
      const { [key as string]: _, ...rest } = e
      return rest
    })
  }

  const dirty = createMemo(() => {
    const d = draft()
    const current = card()
    return !!d && !!current && JSON.stringify(d) !== JSON.stringify(draftOf(current))
  })

  // Opening another card replaces this one, so unsaved edits ask first, as Back does.
  const openOther = (id: string) => {
    if (!dirty()) return props.onOpen(id)
    void c.ctx.dialogs
      .confirm({ title: "Discard changes?", description: "Your edits to this card are not saved.", confirm: "Discard", danger: true })
      .then((ok: boolean) => ok && props.onOpen(id))
  }

  const save = async () => {
    if (saving()) return
    const d = draft()
    const current = card()
    if (!d || !current) return
    const problems: Record<string, string> = {}
    if (!d.title.trim()) problems.title = "A card needs a title."
    const est = minutes(d.estimate)
    const spent = minutes(d.spent)
    const remaining = minutes(d.remaining)
    if (est === "bad") problems.estimate = "Enter minutes, 0 or more."
    if (spent === "bad") problems.spent = "Enter minutes, 0 or more."
    if (remaining === "bad") problems.remaining = "Enter minutes, 0 or more."
    if (d.startDate && d.dueDate && d.startDate > d.dueDate) problems.dueDate = "The due date is before the start date."
    for (const def of c.board().customFieldDefs) {
      if (def.formula) continue
      const message = validateField(def, d.custom[def.id])
      if (message) problems[`custom:${def.id}`] = message
    }
    if (Object.keys(problems).length) {
      setErrors(problems)
      c.ctx.toast.show({ variant: "error", title: "Check the highlighted fields" })
      return
    }
    const custom: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(d.custom)) {
      if (value === "" || value === undefined || (Array.isArray(value) && !value.length)) continue
      if (c.board().customFieldDefs.some((def) => def.id === key && !def.formula)) custom[key] = value
    }
    const patch: CardPatch = {
      title: d.title,
      columnId: d.columnId,
      priority: d.priority,
      issueType: d.issueType,
      assignee: d.assignee,
      parentId: d.parentId || null,
      startDate: d.startDate || null,
      dueDate: d.dueDate || null,
      description: d.description,
      estimateMinutes: est as number | null,
      spentMinutes: (spent as number | null) ?? 0,
      remainingMinutes: remaining as number | null,
      customFields: custom,
    }
    setSaving(true)
    const next = await c.commit(
      { kind: "update", id: current.id, patch },
      { success: "Card saved" },
    )
    setSaving(false)
    if (next) {
      const saved = getCard(next, current.id)
      if (saved) setDraft(draftOf(saved))
    }
  }

  const back = () => {
    if (!dirty()) return props.onBack()
    void c.ctx.dialogs
      .confirm({ title: "Discard changes?", description: "Your edits to this card are not saved.", confirm: "Discard", danger: true })
      .then((ok: boolean) => ok && props.onBack())
  }

  return (
    <Show
      when={card() && draft()}
      fallback={
        <div style={{ display: "flex", "flex-direction": "column", flex: 1 }}>
          <HeaderBar ctx={c.ctx} back={props.onBack} title="Card" />
          <EmptyState title="That card is not in this project's board." body="It may have been deleted." />
        </div>
      }
    >
      <div style={{ display: "flex", "flex-direction": "column", flex: 1, "min-height": 0 }}>
        <HeaderBar
          ctx={c.ctx}
          back={back}
          title={card()!.title}
          meta={`${ISSUE_TYPE_LABEL[card()!.issueType]} · created ${relativeTime(card()!.createdAt)}${dirty() ? " · unsaved changes" : ""}`}
          actions={
            <>
              <c.ctx.ui.Menu
                label="Card actions"
                items={[
                  { label: "Start session", icon: "bubble-5", onSelect: () => openStartSessionDialog(c, card()!) },
                  {
                    label: "Copy card id",
                    icon: "copy",
                    onSelect: () =>
                      void c.ctx.system
                        .copy(card()!.id)
                        .then(() => c.ctx.toast.show({ variant: "success", title: "Copied" }))
                        .catch(() => c.ctx.toast.show({ variant: "error", title: "Could not copy" })),
                  },
                  { type: "separator" },
                  { label: "Delete", icon: "trash", onSelect: () => confirmDelete(c, card()!, props.onBack) },
                ]}
              />
              <c.ctx.ui.Button variant="contrast" size="small" busy={saving()} disabled={!dirty()} onClick={save}>
                Save
              </c.ctx.ui.Button>
            </>
          }
        />
        <div style={{ flex: 1, overflow: "auto", padding: "12px" }}>
          <Show when={ancestors(c.board(), card()!).length}>
            <nav aria-label="Parents" style={{ display: "flex", gap: "6px", "flex-wrap": "wrap", color: faint, ...font.meta, "margin-bottom": "8px" }}>
              <For each={ancestors(c.board(), card()!).reverse()}>
                {(parent) => (
                  <>
                    <button type="button" class="kb-link" onClick={() => openOther(parent.id)}>
                      {parent.title}
                    </button>
                    <span aria-hidden="true">›</span>
                  </>
                )}
              </For>
            </nav>
          </Show>

          <div style={{ display: "grid", "grid-template-columns": "repeat(auto-fit, minmax(180px, 1fr))", gap: "16px 12px" }}>
            <div style={{ "grid-column": "1 / -1" }}>
              <Field label="Title" error={errors().title}>
                <c.ctx.ui.TextInput class="kb-field" label="Title" value={draft()!.title} invalid={!!errors().title} onInput={(v: string) => set("title", v)} onSubmit={save} />
              </Field>
            </div>
            <Field label="Status">
              <c.ctx.ui.Select
                label="Status"
                value={draft()!.columnId}
                onChange={(v: string) => set("columnId", v)}
                options={c.board().columns.map((col) => ({ value: col.id, label: col.name }))}
              />
            </Field>
            <Field label="Priority">
              <c.ctx.ui.Select
                label="Priority"
                value={draft()!.priority}
                onChange={(v: Priority) => set("priority", v)}
                options={PRIORITIES.map((p) => ({ value: p, label: PRIORITY_LABEL[p] }))}
              />
            </Field>
            <Field label="Type">
              <c.ctx.ui.Select
                label="Type"
                value={draft()!.issueType}
                onChange={(v: IssueType) => set("issueType", v)}
                options={ISSUE_TYPES.map((t) => ({ value: t, label: ISSUE_TYPE_LABEL[t] }))}
              />
            </Field>
            <Field label="Assignee">
              <c.ctx.ui.TextInput class="kb-field" label="Assignee" placeholder="Unassigned" value={draft()!.assignee} onInput={(v: string) => set("assignee", v)} />
            </Field>
            <Field label="Parent">
              <c.ctx.ui.Select
                label="Parent"
                value={draft()!.parentId || "__none"}
                onChange={(v: string) => set("parentId", v === "__none" ? "" : v)}
                options={[
                  { value: "__none", label: "No parent" },
                  ...parentCandidates(c.board(), card()!.id).map((p) => ({ value: p.id, label: `${ISSUE_TYPE_LABEL[p.issueType]}: ${p.title}` })),
                ]}
              />
            </Field>
            <Field label="Start date" for="kb-detail-start">
              <input id="kb-detail-start" type="date" class="kb-input" style={fieldStyle} value={draft()!.startDate} onInput={(e) => set("startDate", e.currentTarget.value)} />
            </Field>
            <Field label="Due date" for="kb-detail-due" error={errors().dueDate}>
              <input id="kb-detail-due" type="date" class="kb-input" style={fieldStyle} value={draft()!.dueDate} onInput={(e) => set("dueDate", e.currentTarget.value)} />
            </Field>
          </div>

          <ChildCards c={c} card={card()!} onOpen={openOther} />
          <Section
            title="Description"
            actions={
              <div role="tablist" aria-label="Description mode" style={{ display: "flex", gap: "4px" }}>
                <c.ctx.ui.Button size="small" variant={preview() ? "ghost-muted" : "ghost"} onClick={() => setPreview(false)}>
                  Edit
                </c.ctx.ui.Button>
                <c.ctx.ui.Button size="small" variant={preview() ? "ghost" : "ghost-muted"} onClick={() => setPreview(true)}>
                  Preview
                </c.ctx.ui.Button>
              </div>
            }
          >
            <Show
              when={!preview()}
              fallback={
                <Show when={draft()!.description.trim()} fallback={<div style={{ color: faint, ...font.body }}>No description. Choose Edit to add one.</div>}>
                  <div style={{ color: text, ...font.body }}>
                    <c.ctx.ui.Markdown text={draft()!.description} />
                  </div>
                </Show>
              }
            >
              <MentionTextarea
                id="kb-detail-description"
                label="Description"
                value={draft()!.description}
                onInput={(v) => set("description", v)}
                agents={agents}
                placeholder="Task description... Supports **bold**, *italic*, `code`, ```blocks```, - [ ] checklists, @mentions"
              />
            </Show>
          </Section>

          <Section title="Time tracking">
            <div style={{ display: "flex", gap: "16px", "align-items": "flex-start", "flex-wrap": "wrap" }}>
              {(() => {
                const geometry = () => {
                  const d = draft()!
                  const n = (v: string) => (typeof minutes(v) === "number" ? (minutes(v) as number) : 0)
                  return timeDonut(n(d.spent), n(d.remaining), n(d.estimate))
                }
                return (
                  <div style={{ display: "flex", gap: "12px", "align-items": "center" }}>
                    <Pie
                      size={44}
                      view={80}
                      r={geometry().r}
                      stroke={6}
                      circumference={geometry().circumference}
                      offset={geometry().offset}
                      tone={geometry().tone}
                      label={geometry().label}
                      showArc={geometry().label !== "--"}
                    />
                    <div style={{ color: muted, ...font.meta }}>
                      <div>Spent: {draft()!.spent || 0}m</div>
                      <div>Remaining: {draft()!.remaining || 0}m</div>
                      <Show when={draft()!.estimate}>
                        <div style={{ color: geometry().over ? danger : muted }}>Est: {draft()!.estimate}m</div>
                      </Show>
                    </div>
                  </div>
                )
              })()}
              <div style={{ display: "grid", "grid-template-columns": "repeat(3, minmax(80px, 1fr))", gap: "12px", flex: 1, "min-width": "240px" }}>
                <Field label="Estimate" for="kb-detail-estimate" error={errors().estimate}>
                  <input id="kb-detail-estimate" type="number" min="0" placeholder="min" class="kb-input" style={fieldStyle} value={draft()!.estimate} onInput={(e) => set("estimate", e.currentTarget.value)} />
                </Field>
                <Field label="Spent" for="kb-detail-spent" error={errors().spent}>
                  <input id="kb-detail-spent" type="number" min="0" placeholder="min" class="kb-input" style={fieldStyle} value={draft()!.spent} onInput={(e) => set("spent", e.currentTarget.value)} />
                </Field>
                <Field label="Remaining" for="kb-detail-remaining" error={errors().remaining}>
                  <input id="kb-detail-remaining" type="number" min="0" placeholder="min" class="kb-input" style={fieldStyle} value={draft()!.remaining} onInput={(e) => set("remaining", e.currentTarget.value)} />
                </Field>
              </div>
            </div>
          </Section>

          <Show when={c.board().customFieldDefs.length}>
            <Section title="Custom fields">
              <div style={{ display: "grid", "grid-template-columns": "repeat(auto-fit, minmax(200px, 1fr))", gap: "16px 12px" }}>
                <For each={c.board().customFieldDefs}>
                  {(def) => (
                    <CustomField
                      c={c}
                      def={def}
                      value={draft()!.custom[def.id]}
                      error={errors()[`custom:${def.id}`]}
                      computed={() => {
                        const d = draft()!
                        const values = fieldValuesByName(c.board(), {
                          ...card()!,
                          startDate: d.startDate || null,
                          dueDate: d.dueDate || null,
                          customFields: d.custom,
                        })
                        return def.formula ? evaluateFormula(def.formula, values) : ""
                      }}
                      onChange={(v) => {
                        setDraft((d) => (d ? { ...d, custom: { ...d.custom, [def.id]: v } } : d))
                        setErrors((e) => {
                          const { [`custom:${def.id}`]: _, ...rest } = e
                          return rest
                        })
                      }}
                    />
                  )}
                </For>
              </div>
            </Section>
          </Show>

          <Links c={c} card={card()!} onOpen={openOther} />
          <Sessions c={c} card={card()!} />
          <Comments c={c} card={card()!} agents={agents} />
          <ActivityLog c={c} card={card()!} />
        </div>
      </div>
    </Show>
  )
}

function CustomField(props: {
  c: Controller
  def: CustomFieldDef
  value: unknown
  error?: string
  computed: () => string
  onChange: (value: unknown) => void
}) {
  const id = `kb-cf-${props.def.id}`
  const def = props.def
  const str = () => (typeof props.value === "string" ? props.value : props.value === undefined || props.value === null ? "" : String(props.value))
  const list = () => (Array.isArray(props.value) ? (props.value as string[]) : [])
  const control = () => {
    if (def.formula) {
      return (
        <div id={id} style={{ ...fieldStyle, color: muted, "box-shadow": "none", padding: "5px 0" }} aria-readonly="true">
          {props.computed()}
          <span style={{ color: faint, ...font.meta, "margin-left": "8px" }}>= {def.formula}</span>
        </div>
      )
    }
    switch (def.type) {
      case "paragraph":
        return <textarea id={id} class="kb-input" style={{ ...fieldStyle, "min-height": "72px", resize: "vertical" }} value={str()} onInput={(e) => props.onChange(e.currentTarget.value)} />
      case "number":
        return (
          <input
            id={id}
            type="number"
            class="kb-input"
            style={fieldStyle}
            value={str()}
            onInput={(e) => props.onChange(e.currentTarget.value === "" ? "" : Number(e.currentTarget.value))}
          />
        )
      case "date":
        return <input id={id} type="date" class="kb-input" style={fieldStyle} value={str()} onInput={(e) => props.onChange(e.currentTarget.value)} />
      case "datetime":
        return <input id={id} type="datetime-local" class="kb-input" style={fieldStyle} value={str()} onInput={(e) => props.onChange(e.currentTarget.value)} />
      case "single_select":
        return (
          <props.c.ctx.ui.Select
            label={def.name}
            placeholder="Choose…"
            value={str() || undefined}
            onChange={(v: string) => props.onChange(v === "__clear" ? "" : v)}
            options={[{ value: "__clear", label: "None" }, ...(def.options ?? []).map((o) => ({ value: o, label: o }))]}
          />
        )
      case "radio":
        return (
          <div role="radiogroup" aria-label={def.name} style={{ display: "flex", "flex-wrap": "wrap", gap: "4px 12px" }}>
            <For each={def.options ?? []}>
              {(option) => (
                <label style={{ display: "inline-flex", gap: "6px", "align-items": "center", color: text, ...font.body }}>
                  <input type="radio" name={id} checked={str() === option} onChange={() => props.onChange(option)} />
                  {option}
                </label>
              )}
            </For>
          </div>
        )
      case "multi_select":
      case "checkboxes":
        return (
          <div role="group" aria-label={def.name} style={{ display: "flex", "flex-wrap": "wrap", gap: "4px 12px" }}>
            <For each={def.options ?? []}>
              {(option) => (
                <label style={{ display: "inline-flex", gap: "6px", "align-items": "center", color: text, ...font.body }}>
                  <input
                    type="checkbox"
                    checked={list().includes(option)}
                    onChange={(e) =>
                      props.onChange(e.currentTarget.checked ? [...list(), option] : list().filter((x) => x !== option))
                    }
                  />
                  {option}
                </label>
              )}
            </For>
          </div>
        )
      case "url":
        return (
          <div style={{ display: "flex", gap: "6px", "align-items": "center" }}>
            <div style={{ flex: 1 }}>
              <props.c.ctx.ui.TextInput class="kb-field" type="url" label={def.name} placeholder="https://..." value={str()} invalid={!!props.error} onInput={(v: string) => props.onChange(v)} />
            </div>
            <Show when={!validateField(def, str()) && str()}>
              <props.c.ctx.ui.IconButton icon="square-arrow-top-right" label={`Open ${def.name}`} size="small" onClick={() => props.c.ctx.system.openExternal(str())} />
            </Show>
          </div>
        )
      default:
        return <props.c.ctx.ui.TextInput class="kb-field" label={def.name} value={str()} invalid={!!props.error} onInput={(v: string) => props.onChange(v)} />
    }
  }
  return (
    <Field label={def.name} for={id} error={props.error}>
      {control()}
    </Field>
  )
}

function Row(props: { children: any }) {
  return (
    <div
      class="kb-row"
      style={{ display: "flex", gap: "8px", "align-items": "center", padding: "4px 6px", "border-radius": "var(--radius-md, 6px)", color: text, ...font.body }}
    >
      {props.children}
    </div>
  )
}

function ChildCards(props: { c: Controller; card: Card; onOpen: (id: string) => void }) {
  const list = () => descendants(props.c.board(), props.card.id)
  return (
    <Show when={list().length || props.card.issueType === "epic" || props.card.issueType === "story"}>
      <Section title="Subtasks">
        <Show when={list().length} fallback={<div style={{ color: faint, ...font.body }}>No subtasks. Set another card's parent to this one.</div>}>
          <SubtaskList c={props.c} parent={props.card} rows={list()} onOpen={props.onOpen} full />
        </Show>
      </Section>
    </Show>
  )
}

function Links(props: { c: Controller; card: Card; onOpen: (id: string) => void }) {
  const c = props.c
  const [type, setType] = createSignal<LinkType>("blocks")
  const [query, setQuery] = createSignal("")
  const [active, setActive] = createSignal(0)
  const results = createMemo(() =>
    quickFind(
      c.board().cards.filter((card) => card.id !== props.card.id),
      query(),
      8,
    ),
  )
  const links = () => linksFor(c.board(), props.card.id)
  const add = async (linkedId: string) => {
    const linked = await c.commit({ kind: "addLink", id: props.card.id, linkedId, type: type() }, { success: "Link added" })
    if (linked) setQuery("")
  }
  return (
    <Section title="Links">
      <For each={links()} fallback={<div style={{ color: faint, ...font.body }}>No links.</div>}>
        {(link) => (
          <Row>
            <span style={{ color: faint, ...font.meta, "min-width": "72px" }}>{LINK_LABEL[link.type]}</span>
            <button type="button" class="kb-link" style={{ flex: 1 }} onClick={() => props.onOpen(link.linkedId)}>
              {getCard(c.board(), link.linkedId)?.title ?? "Deleted card"}
            </button>
            <c.ctx.ui.IconButton
              icon="close"
              size="small"
              label="Remove link"
              onClick={() => void c.commit({ kind: "removeLink", id: link.id }, { success: "Link removed" })}
            />
          </Row>
        )}
      </For>
      <div style={{ display: "flex", gap: "8px", "align-items": "flex-start" }}>
        <div style={{ width: "130px", "flex-shrink": 0 }}>
          <c.ctx.ui.Select
            label="Link type"
            value={type()}
            onChange={(v: LinkType) => setType(v)}
            options={(["blocks", "blocked_by", "relates_to"] as const).map((t) => ({ value: t, label: LINK_LABEL[t] }))}
          />
        </div>
        <div style={{ position: "relative", flex: 1 }}>
          <input
            class="kb-input"
            role="combobox"
            aria-label="Search tasks to link"
            aria-expanded={!!query().trim() && results().length > 0}
            aria-controls="kb-link-results"
            aria-activedescendant={results().length ? `kb-link-${active()}` : undefined}
            placeholder="Search tasks to link..."
            value={query()}
            style={fieldStyle}
            onInput={(e) => {
              setQuery(e.currentTarget.value)
              setActive(0)
            }}
            onKeyDown={(e) => {
              const list = results()
              if (!list.length) return
              if (e.key === "ArrowDown") {
                e.preventDefault()
                setActive((i) => (i + 1) % list.length)
              } else if (e.key === "ArrowUp") {
                e.preventDefault()
                setActive((i) => (i - 1 + list.length) % list.length)
              } else if (e.key === "Enter") {
                e.preventDefault()
                add(list[active()]!.id)
              } else if (e.key === "Escape") {
                e.stopPropagation()
                setQuery("")
              }
            }}
          />
          <Show when={query().trim()}>
            <div
              id="kb-link-results"
              role="listbox"
              aria-label="Dependency search results"
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                top: "100%",
                "margin-top": "4px",
                "z-index": 20,
                background: layer1,
                "border-radius": "var(--radius-md, 6px)",
                "box-shadow": `0 0 0 0.5px ${border}, var(--v2-elevation-popover, 0 8px 24px rgba(0,0,0,0.35))`,
                padding: "4px",
                "max-height": "180px",
                overflow: "auto",
              }}
            >
              <For each={results()} fallback={<div style={{ color: faint, ...font.body, padding: "4px 8px" }}>No tasks found.</div>}>
                {(result, i) => (
                  <div
                    id={`kb-link-${i()}`}
                    role="option"
                    class="kb-option kb-row"
                    aria-selected={i() === active()}
                    onMouseDown={(e) => {
                      e.preventDefault()
                      add(result.id)
                    }}
                    style={{ padding: "4px 8px", "border-radius": "4px", color: text, ...font.body }}
                  >
                    {result.title}
                  </div>
                )}
              </For>
            </div>
          </Show>
        </div>
      </div>
    </Section>
  )
}

function Sessions(props: { c: Controller; card: Card }) {
  const c = props.c
  return (
    <Section
      title="Sessions"
      actions={
        <c.ctx.ui.Button size="small" variant="ghost" icon="bubble-5" onClick={() => openStartSessionDialog(c, props.card)}>
          Start session
        </c.ctx.ui.Button>
      }
    >
      <For each={props.card.sessions} fallback={<div style={{ color: faint, ...font.body }}>No linked chats. Start a session to work on this card with an agent.</div>}>
        {(link) => {
          const title = () => c.ctx.servers.get(link.server)?.data?.session?.get?.(link.sessionID)?.title || link.title
          return (
            <Row>
              <c.ctx.ui.Icon name="bubble-5" size="small" />
              <span style={{ flex: 1, "min-width": 0, overflow: "hidden", "text-overflow": "ellipsis", "white-space": "nowrap" }}>{title()}</span>
              <span style={{ color: faint, ...font.meta }}>{relativeTime(link.createdAt)}</span>
              <LinkedStatuses ctx={c.ctx} links={[link]} />
              <c.ctx.ui.Button size="small" variant="ghost" onClick={() => openLinkedChat(c, link.server, link.sessionID)}>
                Open chat
              </c.ctx.ui.Button>
            </Row>
          )
        }}
      </For>
    </Section>
  )
}

function Comments(props: { c: Controller; card: Card; agents: () => string[] }) {
  const c = props.c
  const [body, setBody] = createSignal("")
  const [replyTo, setReplyTo] = createSignal<string>()
  const [replyBody, setReplyBody] = createSignal("")
  const [editing, setEditing] = createSignal<string>()
  const [editBody, setEditBody] = createSignal("")
  const post = async (text: string, parent: string | null, done: () => void) => {
    const next = await c.commit(
      { kind: "comment", id: props.card.id, body: text, parentId: parent },
      { success: "Comment added" },
    )
    if (next) done()
  }
  const Comment = (p: { comment: import("../model").Comment; reply?: boolean }) => (
    <div style={{ "margin-left": p.reply ? "20px" : "0", padding: "8px 0", "border-top": `0.5px solid ${border}` }}>
      <div style={{ display: "flex", gap: "8px", "align-items": "baseline" }}>
        <span style={{ color: text, ...font.title }}>{p.comment.author || "Anonymous"}</span>
        <span style={{ color: faint, ...font.meta }}>{relativeTime(p.comment.createdAt)}</span>
        <Show when={p.comment.editedAt}>
          <span style={{ color: faint, ...font.meta }}>edited</span>
        </Show>
      </div>
      <Show
        when={editing() === p.comment.id}
        fallback={
          <div style={{ color: text, ...font.body, "margin-top": "4px" }}>
            <c.ctx.ui.Markdown text={p.comment.body} />
          </div>
        }
      >
        <div style={{ display: "flex", "flex-direction": "column", gap: "6px", "margin-top": "6px" }}>
          <MentionTextarea id={`kb-edit-${p.comment.id}`} label="Edit comment" value={editBody()} onInput={setEditBody} agents={props.agents} minHeight="64px" />
          <div style={{ display: "flex", gap: "6px", "justify-content": "flex-end" }}>
            <c.ctx.ui.Button size="small" variant="ghost" onClick={() => setEditing(undefined)}>
              Cancel
            </c.ctx.ui.Button>
            <c.ctx.ui.Button
              size="small"
              onClick={async () => {
                if (await c.commit({ kind: "editComment", id: p.comment.id, body: editBody() }, { success: "Comment updated" })) setEditing(undefined)
              }}
            >
              Save comment
            </c.ctx.ui.Button>
          </div>
        </div>
      </Show>
      <div style={{ display: "flex", gap: "4px", "align-items": "center", "margin-top": "4px", "flex-wrap": "wrap" }}>
        <For each={REACTIONS}>
          {(glyph) => {
            const who = () => p.comment.reactions[glyph] ?? []
            const mine = () => who().includes(c.user)
            return (
              <c.ctx.ui.Button
                size="small"
                variant={mine() ? "neutral" : "ghost-muted"}
                aria-pressed={mine()}
                onClick={() => void c.commit({ kind: "react", id: p.comment.id, glyph }, { quiet: true })}
              >
                {who().length ? `${glyph} ${who().length}` : glyph}
              </c.ctx.ui.Button>
            )
          }}
        </For>
        <Show when={!p.reply}>
          <c.ctx.ui.Button size="small" variant="ghost-muted" onClick={() => setReplyTo(p.comment.id)}>
            Reply
          </c.ctx.ui.Button>
        </Show>
        <c.ctx.ui.Button
          size="small"
          variant="ghost-muted"
          onClick={() => {
            setEditing(p.comment.id)
            setEditBody(p.comment.body)
          }}
        >
          Edit
        </c.ctx.ui.Button>
      </div>
    </div>
  )
  return (
    <Section title="Comments">
      <For each={threads(c.board(), props.card.id)} fallback={<div style={{ color: faint, ...font.body }}>No comments yet.</div>}>
        {(thread) => (
          <div>
            <Comment comment={thread.comment} />
            <For each={thread.replies}>{(reply) => <Comment comment={reply} reply />}</For>
            <Show when={replyTo() === thread.comment.id}>
              <div style={{ "margin-left": "20px", display: "flex", "flex-direction": "column", gap: "6px", "padding-bottom": "8px" }}>
                <MentionTextarea id={`kb-reply-${thread.comment.id}`} label="Reply" placeholder="Write a reply..." value={replyBody()} onInput={setReplyBody} agents={props.agents} minHeight="64px" />
                <div style={{ display: "flex", gap: "6px", "justify-content": "flex-end" }}>
                  <c.ctx.ui.Button size="small" variant="ghost" onClick={() => setReplyTo(undefined)}>
                    Cancel
                  </c.ctx.ui.Button>
                  <c.ctx.ui.Button
                    size="small"
                    onClick={() =>
                      post(replyBody(), thread.comment.id, () => {
                        setReplyBody("")
                        setReplyTo(undefined)
                      })
                    }
                  >
                    Reply
                  </c.ctx.ui.Button>
                </div>
              </div>
            </Show>
          </div>
        )}
      </For>
      <div style={{ display: "flex", "flex-direction": "column", gap: "6px", "margin-top": "8px" }}>
        <MentionTextarea id="kb-new-comment" label="Add a comment" placeholder="Add a comment... (supports markdown)" value={body()} onInput={setBody} agents={props.agents} minHeight="64px" />
        <div style={{ display: "flex", "justify-content": "flex-end" }}>
          <c.ctx.ui.Button size="small" disabled={!body().trim()} onClick={() => post(body(), null, () => setBody(""))}>
            Comment
          </c.ctx.ui.Button>
        </div>
      </div>
    </Section>
  )
}

function ActivityLog(props: { c: Controller; card: Card }) {
  const list = () => activityFor(props.c.board(), props.card.id)
  return (
    <Section title="Activity">
      <For each={list().slice(0, 50)} fallback={<div style={{ color: faint, ...font.body }}>No activity.</div>}>
        {(entry) => (
          <div style={{ display: "flex", gap: "8px", color: muted, ...font.meta, padding: "2px 0" }}>
            <span style={{ flex: 1, "min-width": 0 }}>{describeActivity(props.c.board(), entry)}</span>
            <span style={{ color: faint }}>{relativeTime(entry.at)}</span>
          </div>
        )}
      </For>
    </Section>
  )
}
