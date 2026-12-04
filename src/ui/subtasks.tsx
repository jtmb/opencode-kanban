// Jira-style subtasks: a progress bar, then compact rows with a status tag and the assignee.
import { For, Show, createMemo, createSignal, type JSX } from "solid-js"
import { avatarHue, getCard, initials, isDoneColumn, nestRows, shortTitle } from "../board"
import { type Card, ISSUE_TYPE_LABEL, PRIORITY_LABEL } from "../model"
import type { Controller } from "./controller"
import { border, columnTone, Dot, faint, font, layer1, muted, PRIORITY_TONE, success, text } from "./theme"

type Row = { card: Card; depth: number; under?: string }

// Both folds start closed; this holds the ones the user opened. Board rows are rebuilt on every board change, so it lives outside them.
const [toggled, setToggled] = createSignal<ReadonlySet<string>>(new Set())
const flip = (key: string) => setToggled((set) => {
  const next = new Set(set)
  if (!next.delete(key)) next.add(key)
  return next
})

function Avatar(props: { name: string }) {
  return (
    <span
      title={props.name}
      aria-hidden="true"
      style={{
        display: "inline-flex", "align-items": "center", "justify-content": "center", "flex-shrink": 0,
        width: "20px", height: "16px", "border-radius": "4px", "font-size": "11px", "font-weight": 440, color: text,
        background: `color-mix(in srgb, hsl(${avatarHue(props.name)} 55% 60%) 45%, ${layer1})`,
      }}
    >
      {initials(props.name)}
    </span>
  )
}

function Progress(props: { done: number; total: number }) {
  return (
    <div
      role="progressbar"
      aria-label={`${props.done} of ${props.total} subtasks done`}
      aria-valuemin={0}
      aria-valuemax={props.total}
      aria-valuenow={props.done}
      style={{ height: "4px", "border-radius": "2px", background: border, overflow: "hidden" }}
    >
      <div style={{ height: "100%", width: `${props.total ? (props.done / props.total) * 100 : 0}%`, background: success }} />
    </div>
  )
}

export function SubtaskList(props: {
  c: Controller
  parent: Card
  rows: readonly Row[]
  onOpen: (id: string) => void
  /** The opened card: rows also show their priority and a status you can change. */
  full?: boolean
}) {
  const c = props.c
  const board = () => c.board()
  const done = (row: Row) => isDoneColumn(board(), row.card.columnId)
  const part = (finishedPart: boolean) =>
    nestRows(board(), props.parent.id, props.rows.filter((row) => done(row) === finishedPart).map((row) => row.card))
  const open = createMemo(() => part(false))
  const finished = createMemo(() => part(true))
  const key = (name: string) => `${props.parent.id}:${props.full ? "card" : "board"}:${name}`
  // Board lists start minimized.
  const folded = () => !props.full && !toggled().has(key("all"))
  const showDone = () => toggled().has(key("done"))

  const RowView = (p: { row: Row }) => {
    const card = () => p.row.card
    const index = () => board().columns.findIndex((col) => col.id === card().columnId)
    const column = () => board().columns[index()]
    const tone = () => columnTone(index(), board().columns.length, !!column()?.done)
    const label = () => [card().title, ISSUE_TYPE_LABEL[card().issueType], card().priority !== "none" && `${PRIORITY_LABEL[card().priority]} priority`, column()?.name, p.row.under && `under ${p.row.under}`, card().assignee && `assigned to ${card().assignee}`].filter(Boolean).join(", ")
    return (
      <div role="listitem" class="kb-sub-item" style={{ "padding-left": `${Math.min(p.row.depth, 4) * 12}px` }}>
        <button type="button" class="kb-sub-row" data-kb-subtask={card().id} aria-label={label()} title={label()} onClick={() => props.onOpen(card().id)}>
          <span class="kb-sub-type"><c.ctx.ui.Icon name="task" size="small" /></span>
          <span class="kb-sub-title" style={{ color: done(p.row) ? muted : text, ...font.body }}>{shortTitle(card().title, getCard(board(), card().parentId ?? "")?.title ?? "")}<Show when={p.row.under}><span style={{ color: faint }}> · under {p.row.under}</span></Show></span>
          <span class="kb-sub-meta" style={font.meta}>
            <Show when={!props.full}>
              <span class="kb-sub-dot"><Dot color={tone()} /></span>
              <span
                class="kb-sub-tag"
                data-kb-subtask-status
                style={{ color: tone(), background: `color-mix(in srgb, ${tone()} 16%, transparent)` }}
              >
                {column()?.name}
              </span>
            </Show>
            <Show when={props.full && card().priority !== "none"}>
              <span style={{ display: "inline-flex", gap: "4px", "align-items": "center", color: muted }}>
                <Dot color={PRIORITY_TONE[card().priority]} />
                {PRIORITY_LABEL[card().priority]}
              </span>
            </Show>
            <Show when={card().assignee}><Avatar name={card().assignee} /></Show>
          </span>
        </button>
        <Show when={props.full}>
          <div class="kb-sub-status">
            <c.ctx.ui.Select
              label={`Status of ${card().title}`}
              value={card().columnId}
              onChange={(columnId: string) => void c.commit({ kind: "move", id: card().id, columnId }, { undo: "Subtask moved" })}
              options={board().columns.map((col) => ({ value: col.id, label: col.name }))}
            />
          </div>
        </Show>
      </div>
    )
  }
  const Fold = (p: { open: boolean; part: string; label: string; children?: JSX.Element }) => (
    <button type="button" class="kb-sub-fold" aria-expanded={p.open} onClick={() => flip(key(p.part))}>
      <c.ctx.ui.Icon name={p.open ? "chevron-down" : "chevron-right"} size="small" />
      <span style={{ flex: 1 }}>{p.label}</span>
      {p.children}
    </button>
  )
  return (
    <div
      class="kb-sub"
      data-kb-nodrag
      data-full={props.full ? "true" : undefined}
      onClick={(event) => event.stopPropagation()}
      style={{ color: muted, ...font.meta }}
    >
      <Show
        when={!props.full}
        fallback={<div style={{ "margin-bottom": "4px" }}>{finished().length} of {props.rows.length} done</div>}
      >
        <Fold open={!folded()} part="all" label="Subtasks">
          <span style={{ color: faint }}>{finished().length}/{props.rows.length}</span>
        </Fold>
      </Show>
      <Progress done={finished().length} total={props.rows.length} />
      <Show when={!folded()}>
        <Show when={open().length}>
          <div role="list" aria-label={`Subtasks of ${props.parent.title}`} class="kb-sub-list">
            <For each={open()}>{(row) => <RowView row={row} />}</For>
          </div>
        </Show>
        <Show when={finished().length}>
          <Fold open={showDone()} part="done" label={`${finished().length} done`} />
          <Show when={showDone()}>
            <div role="list" aria-label={`Finished subtasks of ${props.parent.title}`} class="kb-sub-list">
              <For each={finished()}>{(row) => <RowView row={row} />}</For>
            </div>
          </Show>
        </Show>
      </Show>
    </div>
  )
}