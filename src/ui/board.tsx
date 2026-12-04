// Board view (Ingenium BoardView): columns, cards, pointer drag and drop, keyboard moves, bulk edit, swimlanes.
import { For, Show, createEffect, createMemo, createSignal, onCleanup, type Accessor } from "solid-js"
import {
  avatarHue,
  boardCards,
  childMap,
  columnCards,
  compareCards,
  counts,
  descendants,
  groupCards,
  initials,
  isDoneColumn,
  isOverdue,
  timePie,
  wipState,
  type Lane,
  type Swimlane,
} from "../board"
import { arrowDirection, dropIndex, keyboardMove, laneIndexToColumnIndex, passedThreshold, resolveDrop } from "../dnd"
import { type Card, ISSUE_TYPE_LABEL, PRIORITIES, PRIORITY_LABEL, type Priority } from "../model"
import type { Controller } from "./controller"
import { usePanelLayout } from "./layout"
import { BOARD_COLUMN_GAP, BOARD_COLUMN_MIN, boardMinWidth } from "./responsive"
import { SubtaskList } from "./subtasks"
import { openStartSessionDialog } from "./session-link"
import {
  border,
  columnTone,
  danger,
  Dot,
  EmptyState,
  faint,
  fieldStyle,
  font,
  layer1,
  layer2,
  muted,
  Pie,
  PRIORITY_TONE,
  shortDate,
  text,
  warning,
  focus,
} from "./theme"

type Drag = {
  cardId: string
  x: number
  y: number
  dx: number
  dy: number
  width: number
  target?: { columnId: string; lane: string; index: number }
}

export interface BoardViewProps {
  c: Controller
  compact: Accessor<boolean>
  swimlane: Accessor<Swimlane>
  /** List subtasks under their parent card. */
  subtasks: Accessor<boolean>
  bulk: Accessor<boolean>
  selected: Accessor<ReadonlySet<string>>
  setSelected: (next: Set<string>) => void
  onOpen: (cardId: string) => void
}

export function confirmDelete(c: Controller, card: Card, after?: () => void) {
  void c.ctx.dialogs
    .confirm({
      title: "Delete card?",
      description: `“${card.title}” will be removed with its comments, links and activity.`,
      confirm: "Delete",
      danger: true,
    })
    .then(async (ok: boolean) => {
      if (!ok) return
      if (await c.commit({ kind: "delete", id: card.id }, { undo: "Card deleted" })) after?.()
    })
}

export function BoardView(props: BoardViewProps) {
  const c = props.c
  const layout = usePanelLayout()
  const stacked = () => layout.stackBoard()
  const board = c.board
  const visible = createMemo(() => boardCards(board(), c.filters(), props.swimlane()))
  const below = createMemo(() => childMap(board()))
  // Column counts ignore the filters but not the nesting.
  const counted = createMemo(() => boardCards(board(), {}, props.swimlane()))
  const lanes = createMemo<Lane[]>(() => groupCards(board(), visible(), props.swimlane()))
  // Bulk edit must not change cards the board no longer draws.
  createEffect(() => {
    const ids = new Set(visible().map((card) => card.id))
    const kept = [...props.selected()].filter((id) => ids.has(id))
    if (kept.length !== props.selected().size) props.setSelected(new Set(kept))
  })
  const [drag, setDrag] = createSignal<Drag>()
  const [adding, setAdding] = createSignal<string>()
  const [addTitle, setAddTitle] = createSignal("")
  const [bulkColumn, setBulkColumn] = createSignal<string>()
  const [bulkPriority, setBulkPriority] = createSignal<Priority>()
  const [bulkAssignee, setBulkAssignee] = createSignal("")
  let scroller: HTMLDivElement | undefined
  let suppressClick = false

  const laneCards = (lane: Lane, columnId: string) =>
    lane.cards.filter((card) => card.columnId === columnId).sort(compareCards)

  const shownIds = (card: Card) => {
    const lane = lanes().find((l) => l.cards.some((x) => x.id === card.id))
    return lane ? laneCards(lane, card.columnId).map((x) => x.id) : []
  }

  const move = (cardId: string, columnId: string, index: number) => {
    const card = board().cards.find((x) => x.id === cardId)
    const column = board().columns.find((x) => x.id === columnId)
    if (!card || !column) return
    const across = card.columnId !== columnId
    void c.commit({ kind: "move", id: cardId, columnId, index }, {
      undo: across ? `Moved to ${column.name}` : "Card reordered",
    })
  }

  // ── Pointer drag and drop ──
  let press: { cardId: string; x: number; y: number; el: HTMLElement; pointer: number } | undefined

  const targetAt = (x: number, y: number, cardId: string): Drag["target"] => {
    const el = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-kb-column]")
    if (!el) return undefined
    const columnId = el.dataset.kbColumn!
    const lane = el.dataset.kbLane ?? "all"
    const rects = [...el.querySelectorAll<HTMLElement>("[data-kb-card]")]
      .filter((node) => node.dataset.kbCard !== cardId)
      .map((node) => node.getBoundingClientRect())
    return { columnId, lane, index: dropIndex(rects, y) }
  }

  const onMove = (event: PointerEvent) => {
    if (!press || event.pointerId !== press.pointer) return
    const current = drag()
    if (!current) {
      if (!passedThreshold(press, { x: event.clientX, y: event.clientY })) return
      const rect = press.el.getBoundingClientRect()
      setDrag({
        cardId: press.cardId,
        x: event.clientX,
        y: event.clientY,
        dx: press.x - rect.left,
        dy: press.y - rect.top,
        width: rect.width,
      })
    }
    // Scroll the board when dragging near its edges: vertically when the columns stack, horizontally
    // when they sit side by side.
    if (scroller) {
      const box = scroller.getBoundingClientRect()
      if (stacked()) {
        if (event.clientY < box.top + 32) scroller.scrollTop -= 16
        else if (event.clientY > box.bottom - 32) scroller.scrollTop += 16
      } else if (event.clientX < box.left + 32) scroller.scrollLeft -= 16
      else if (event.clientX > box.right - 32) scroller.scrollLeft += 16
    }
    setDrag((d) => (d ? { ...d, x: event.clientX, y: event.clientY, target: targetAt(event.clientX, event.clientY, d.cardId) } : d))
  }

  const finish = (event?: PointerEvent) => {
    window.removeEventListener("pointermove", onMove)
    window.removeEventListener("pointerup", finish)
    window.removeEventListener("pointercancel", cancel)
    window.removeEventListener("keydown", escape, true)
    const d = drag()
    press = undefined
    setDrag(undefined)
    if (!d || !event) return
    suppressClick = true
    setTimeout(() => (suppressClick = false), 0)
    const target = d.target
    if (!target) return
    const lane = lanes().find((l) => l.key === target.lane)
    const shown = lane ? laneCards(lane, target.columnId).map((x) => x.id) : []
    if (shown.indexOf(d.cardId) === target.index) return
    const index = laneIndexToColumnIndex(board(), d.cardId, target.columnId, shown, target.index)
    const args = resolveDrop(board(), d.cardId, target.columnId, index)
    if (args) move(args.cardId, args.columnId, args.index)
  }
  const cancel = () => finish()
  const escape = (event: KeyboardEvent) => {
    if (event.key === "Escape" && drag()) {
      event.preventDefault()
      event.stopPropagation()
      finish()
    }
  }
  onCleanup(() => finish())

  const onPointerDown = (event: PointerEvent, card: Card) => {
    if (event.button !== 0 || props.bulk()) return
    if ((event.target as HTMLElement).closest("button, input, a, [role=menu], [data-kb-nodrag]")) return
    press = { cardId: card.id, x: event.clientX, y: event.clientY, el: event.currentTarget as HTMLElement, pointer: event.pointerId }
    window.addEventListener("pointermove", onMove)
    window.addEventListener("pointerup", finish)
    window.addEventListener("pointercancel", cancel)
    window.addEventListener("keydown", escape, true)
  }

  const onCardKey = (event: KeyboardEvent, card: Card) => {
    if (event.target !== event.currentTarget) return
    if (event.altKey) {
      const direction = arrowDirection(event.key)
      if (!direction) return
      event.preventDefault()
      const args = keyboardMove(board(), card.id, direction, shownIds(card))
      if (!args) return
      move(args.cardId, args.columnId, args.index)
      requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-kb-card="${card.id}"]`)?.focus())
      return
    }
    if (event.key === "Enter") {
      event.preventDefault()
      props.onOpen(card.id)
    }
    if (event.key === " " && props.bulk()) {
      event.preventDefault()
      toggle(card.id)
    }
  }

  const toggle = (id: string) => {
    const next = new Set(props.selected())
    if (next.has(id)) next.delete(id)
    else next.add(id)
    props.setSelected(next)
  }

  const addInline = async (columnId: string) => {
    const title = addTitle().trim()
    if (!title) return
    const ok = await c.commit({ kind: "create", input: { title, columnId } }, { success: "Card added" })
    if (ok && addTitle().trim() === title) setAddTitle("")
  }

  const applyBulk = async () => {
    const ids = [...props.selected()]
    if (!ids.length) return
    const col = bulkColumn()
    const pri = bulkPriority()
    const who = bulkAssignee().trim()
    if (!col && !pri && !who) {
      c.ctx.toast.show({ variant: "error", title: "Choose a column, priority or assignee to apply" })
      return
    }
    const ok = await c.commit(
      { kind: "bulk", ids, ...(col && { columnId: col }), ...(pri && { priority: pri }), ...(who && { assignee: who }) },
      { undo: `Updated ${ids.length} card${ids.length === 1 ? "" : "s"}` },
    )
    if (ok) {
      props.setSelected(new Set())
      setBulkColumn(undefined)
      setBulkPriority(undefined)
      setBulkAssignee("")
    }
  }

  const cardMenu = (card: Card) => {
    const b = board()
    const shown = shownIds(card)
    const up = keyboardMove(b, card.id, "up", shown)
    const down = keyboardMove(b, card.id, "down", shown)
    return [
      { label: "Open", icon: "square-arrow-top-right", onSelect: () => props.onOpen(card.id) },
      {
        type: "group" as const,
        label: "Move to",
        items: b.columns
          .filter((col) => col.id !== card.columnId)
          .map((col) => ({ label: col.name, onSelect: () => move(card.id, col.id, columnCards(b, col.id).length) })),
      },
      { type: "separator" as const },
      { label: "Move up", icon: "arrow-up", keys: ["Alt", "↑"], disabled: !up, onSelect: () => up && move(up.cardId, up.columnId, up.index) },
      {
        label: "Move down",
        icon: "chevron-down",
        keys: ["Alt", "↓"],
        disabled: !down,
        onSelect: () => down && move(down.cardId, down.columnId, down.index),
      },
      { type: "separator" as const },
      { label: "Start session", icon: "bubble-5", onSelect: () => openStartSessionDialog(c, card) },
      { label: "Delete", icon: "trash", onSelect: () => confirmDelete(c, card) },
    ]
  }

  const CardView = (p: { card: Card }) => {
    const card = () => p.card
    const meta = () => counts(board(), card().id)
    const pie = () => {
      const est = card().estimateMinutes ?? 0
      return est > 0 ? timePie(est, card().spentMinutes) : undefined
    }
    const selected = () => props.selected().has(card().id)
    // The epic swimlane draws subtasks as cards, so it does not list them again.
    const subtasks = createMemo(() => props.subtasks() && props.swimlane() !== "epic" ? descendants(board(), card().id, below()) : [])
    // Counts every level, as the list does.
    const total = createMemo(() => meta().children ? descendants(board(), card().id, below()) : [])
    const totalDone = () => total().filter((row) => isDoneColumn(board(), row.card.columnId)).length
    const SubtaskCount = () => (
      <Show when={meta().children}>
        <span style={{ display: "inline-flex", "align-items": "center", gap: "3px" }} aria-label={`${totalDone()} of ${total().length} subtasks done`}>
          <c.ctx.ui.Icon name="bullet-list" size="small" />
          {totalDone()}/{total().length} done
        </span>
      </Show>
    )
    return (
      <div
        class="kb-card"
        role="button"
        tabIndex={0}
        aria-label={`${card().title}. ${PRIORITY_LABEL[card().priority]}. ${ISSUE_TYPE_LABEL[card().issueType]}.${props.bulk() ? (selected() ? " Selected." : " Not selected.") : ""}`}
        aria-roledescription="Card"
        aria-pressed={props.bulk() ? selected() : undefined}
        data-kb-card={card().id}
        data-dragging={drag()?.cardId === card().id}
        onPointerDown={(e) => onPointerDown(e, card())}
        onClick={() => {
          if (suppressClick) return
          if (props.bulk()) toggle(card().id)
          else props.onOpen(card().id)
        }}
        onKeyDown={(e) => onCardKey(e, card())}
        style={{
          position: "relative",
          display: "flex",
          "flex-direction": "column",
          gap: "6px",
          padding: props.compact() ? "6px 8px" : "8px 10px",
          background: layer2,
          "border-radius": "var(--radius-md, 6px)",
          "box-shadow": selected() ? `0 0 0 1px ${focus}` : `0 0 0 0.5px ${border}`,
        }}
      >
        <div style={{ display: "flex", gap: "6px", "align-items": "flex-start" }}>
          <Show when={props.bulk()}>
            <input
              type="checkbox"
              data-kb-nodrag
              aria-label={`Select task ${card().title}`}
              checked={selected()}
              onClick={(e) => e.stopPropagation()}
              onChange={() => toggle(card().id)}
              style={{ margin: "2px 0 0", "accent-color": focus }}
            />
          </Show>
          <div style={{ flex: 1, "min-width": 0, color: text, ...font.title, "overflow-wrap": "anywhere" }}>{card().title}</div>
          <Show when={!props.bulk()}>
            <div data-kb-nodrag onClick={(e) => e.stopPropagation()} style={{ "margin-top": "-3px", "margin-right": "-4px" }}>
              <c.ctx.ui.Menu label={`Actions for ${card().title}`} items={cardMenu(card())} />
            </div>
          </Show>
        </div>
        <Show when={!props.compact()}>
          <div style={{ display: "flex", "flex-wrap": "wrap", gap: "4px 10px", "align-items": "center", color: muted, ...font.meta }}>
            <Show when={card().priority !== "none"}>
              <span style={{ display: "inline-flex", gap: "4px", "align-items": "center" }}>
                <Dot color={PRIORITY_TONE[card().priority]} />
                {PRIORITY_LABEL[card().priority]}
              </span>
            </Show>
            <span>{ISSUE_TYPE_LABEL[card().issueType]}</span>
            <Show when={card().dueDate}>
              <span style={{ color: isOverdue(card().dueDate) && !card().completedAt ? danger : muted }}>
                {isOverdue(card().dueDate) && !card().completedAt ? "Overdue " : "Due "}
                {shortDate(card().dueDate)}
              </span>
            </Show>
            <Show when={pie()}>
              {(geometry) => (
                <span style={{ display: "inline-flex", "align-items": "center", gap: "4px" }}>
                  <Pie
                    size={18}
                    view={40}
                    r={geometry().r}
                    stroke={4}
                    circumference={geometry().circumference}
                    offset={geometry().offset}
                    tone={geometry().tone}
                    label={geometry().label}
                    aria={`${card().spentMinutes} minutes spent, ${card().estimateMinutes} minutes estimated`}
                  />
                </span>
              )}
            </Show>
            <Show when={meta().comments}>
              <span style={{ display: "inline-flex", "align-items": "center", gap: "3px" }} aria-label={`${meta().comments} comments`}>
                <c.ctx.ui.Icon name="speech-bubble" size="small" />
                {meta().comments}
              </span>
            </Show>
            <Show when={meta().links}>
              <span style={{ display: "inline-flex", "align-items": "center", gap: "3px" }} aria-label={`${meta().links} links`}>
                <c.ctx.ui.Icon name="link" size="small" />
                {meta().links}
              </span>
            </Show>
            <Show when={!subtasks().length}><SubtaskCount /></Show>
            <Show when={card().sessions.length}>
              <span style={{ display: "inline-flex", "align-items": "center", gap: "3px" }} aria-label={`${card().sessions.length} linked sessions`}>
                <c.ctx.ui.Icon name="bubble-5" size="small" />
                {card().sessions.length}
              </span>
            </Show>
            <div style={{ flex: 1 }} />
            <Show when={card().assignee}>
              <span
                title={card().assignee}
                aria-label={`Assigned to ${card().assignee}`}
                style={{
                  display: "inline-flex",
                  "align-items": "center",
                  "justify-content": "center",
                  width: "20px",
                  height: "20px",
                  "border-radius": "4px",
                  "font-size": "11px",
                  "font-weight": 440,
                  color: "var(--v2-text-text-base, #e8e8e8)",
                  // Per-person identity colour (Ingenium hexColor), mixed into the surface token.
                  background: `color-mix(in srgb, hsl(${avatarHue(card().assignee)} 55% 60%) 45%, ${layer1})`,
                }}
              >
                {initials(card().assignee)}
              </span>
            </Show>
          </div>
        </Show>
        <Show when={props.compact() && meta().children && !subtasks().length}>
          <div style={{ color: muted, ...font.meta }}>
            <SubtaskCount />
          </div>
        </Show>
        <LinkedStatuses ctx={c.ctx} links={card().sessions} />
        <Show when={subtasks().length}>
          <SubtaskList c={c} parent={card()} rows={subtasks()} onOpen={props.onOpen} />
        </Show>
      </div>
    )
  }

  const Indicator = () => <div aria-hidden="true" style={{ height: "2px", "border-radius": "1px", background: focus, margin: "-4px 0" }} />

  const ColumnView = (p: { columnId: string; lane: Lane; index: number }) => {
    const column = () => board().columns.find((col) => col.id === p.columnId)!
    const cards = () => laneCards(p.lane, p.columnId)
    const wip = () => wipState(board(), p.columnId, counted())
    const target = () => {
      const t = drag()?.target
      return t && t.columnId === p.columnId && t.lane === p.lane.key ? t.index : undefined
    }
    const others = () => cards().filter((card) => card.id !== drag()?.cardId)
    const showHeader = () => stacked() || props.swimlane() === "none" || p.index === 0
    return (
      <div
        data-kb-column={p.columnId}
        data-kb-lane={p.lane.key}
        role="group"
        aria-label={`${column().name}, ${cards().length} cards`}
        style={{
          display: "flex",
          "flex-direction": "column",
          gap: "8px",
          padding: "8px",
          background: layer1,
          "border-radius": "var(--radius-lg, 8px)",
          "box-shadow": target() !== undefined ? `0 0 0 1px ${focus}` : `0 0 0 0.5px ${border}`,
          "min-height": "64px",
          "min-width": 0,
          "box-sizing": "border-box",
        }}
      >
        <Show when={showHeader()}>
          <div style={{ display: "flex", "align-items": "center", gap: "6px", "min-height": "24px" }}>
            <Dot color={columnTone(board().columns.indexOf(column()), board().columns.length, column().done)} />
            <span style={{ color: text, ...font.title, flex: 1, "min-width": 0, "overflow-wrap": "anywhere" }}>
              {column().name}
            </span>
            <span
              style={{ color: wip().over ? warning : faint, ...font.meta, display: "inline-flex", "align-items": "center", gap: "4px" }}
              aria-label={wip().limit ? `${wip().count} of ${wip().limit} cards${wip().over ? ", over the WIP limit" : ""}` : `${wip().count} cards`}
            >
              <Show when={wip().over}>
                <c.ctx.ui.Icon name="warning" size="small" />
              </Show>
              {wip().limit ? `${wip().count}/${wip().limit}` : wip().count}
            </span>
            <c.ctx.ui.IconButton
              icon="plus"
              size="small"
              label={`Add card to ${column().name}`}
              onClick={() => {
                setAdding(`${p.lane.key}:${p.columnId}`)
                setAddTitle("")
                requestAnimationFrame(() => document.querySelector<HTMLInputElement>(`[data-kb-add="${p.lane.key}:${p.columnId}"] input`)?.focus())
              }}
            />
          </div>
        </Show>
        <For each={others()}>
          {(card, i) => (
            <>
              <Show when={target() === i()}>
                <Indicator />
              </Show>
              <CardView card={card} />
            </>
          )}
        </For>
        <Show when={target() !== undefined && target()! >= others().length}>
          <Indicator />
        </Show>
        <Show when={!cards().length && target() === undefined && adding() !== `${p.lane.key}:${p.columnId}`}>
          <div style={{ color: faint, ...font.meta, padding: "4px 2px" }}>No tasks</div>
        </Show>
        <Show when={adding() === `${p.lane.key}:${p.columnId}`}>
          <div
            data-kb-add={`${p.lane.key}:${p.columnId}`}
            style={{ display: "flex", "flex-direction": "column", gap: "6px" }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation()
                setAdding(undefined)
              }
            }}
          >
            <c.ctx.ui.TextInput
              class="kb-field"
              label={`New card in ${column().name}`}
              placeholder="Task title..."
              value={addTitle()}
              onInput={setAddTitle}
              onSubmit={() => addInline(p.columnId)}
            />
            <div style={{ display: "flex", gap: "6px", "justify-content": "flex-end" }}>
              <c.ctx.ui.Button size="small" variant="ghost" onClick={() => setAdding(undefined)}>
                Cancel
              </c.ctx.ui.Button>
              <c.ctx.ui.Button size="small" onClick={() => addInline(p.columnId)}>
                Add
              </c.ctx.ui.Button>
            </div>
          </div>
        </Show>
      </div>
    )
  }

  const template = () =>
    stacked()
      ? "minmax(0, 1fr)"
      : `repeat(${board().columns.length}, minmax(${BOARD_COLUMN_MIN}px, 1fr))`
  const wideMinWidth = () => `${boardMinWidth(board().columns.length)}px`
  const dragged = () => {
    const d = drag()
    return d ? board().cards.find((card) => card.id === d.cardId) : undefined
  }

  return (
    <div style={{ display: "flex", "flex-direction": "column", "min-height": 0, flex: 1, position: "relative" }}>
      <div
        ref={scroller}
        class="kb-scroll"
        role="region"
        aria-label="Kanban board"
        tabIndex={0}
        data-kb-board-layout={stacked() ? "stacked" : "wide"}
        style={{
          flex: 1,
          "min-width": 0,
          "max-width": "100%",
          overflow: "auto",
          "overscroll-behavior-x": "contain",
          padding: "12px",
        }}
      >
        <Show when={visible().length || !board().cards.length} fallback={<EmptyState title="No cards match" body="Clear the search or filters to see every card." />}>
          <div
            data-kb-board-list
            style={{
              display: "flex",
              "flex-direction": "column",
              gap: "16px",
              width: "100%",
              "min-width": stacked() ? 0 : wideMinWidth(),
            }}
          >
            <For each={lanes()}>
              {(lane, laneIndex) => (
                <div data-kb-board-lane={lane.key} style={{ display: "flex", "flex-direction": "column", gap: "8px", "min-width": 0 }}>
                  <Show when={props.swimlane() !== "none"}>
                    <div style={{ color: muted, ...font.title, display: "flex", gap: "8px", "align-items": "baseline", "min-width": 0 }}>
                      <span style={{ "min-width": 0, "overflow-wrap": "anywhere" }}>{lane.label}</span>
                      <span style={{ color: faint, ...font.meta }}>{lane.cards.length}</span>
                    </div>
                  </Show>
                  <div
                    data-kb-board-grid
                    style={{ display: "grid", "grid-template-columns": template(), gap: `${BOARD_COLUMN_GAP}px`, "align-items": "start", "min-width": 0 }}
                  >
                    <For each={board().columns}>{(column) => <ColumnView columnId={column.id} lane={lane} index={laneIndex()} />}</For>
                  </div>
                </div>
              )}
            </For>
            <Show when={!lanes().length}>
              <div
                data-kb-board-grid
                style={{ display: "grid", "grid-template-columns": template(), gap: `${BOARD_COLUMN_GAP}px`, "align-items": "start", "min-width": 0 }}
              >
                <For each={board().columns}>
                  {(column) => <ColumnView columnId={column.id} lane={{ key: "all", label: "", cards: [] }} index={0} />}
                </For>
              </div>
            </Show>
          </div>
        </Show>
      </div>

      <Show when={props.bulk()}>
        <div
          role="toolbar"
          aria-label="Bulk edit"
          style={{
            display: "flex",
            "flex-wrap": "wrap",
            gap: "8px",
            "align-items": "center",
            padding: "8px 12px",
            "border-top": `1px solid ${border}`,
            background: layer1,
            "flex-shrink": 0,
          }}
        >
          <span style={{ color: muted, ...font.meta }}>{props.selected().size} selected</span>
          <div style={{ width: "150px" }}>
            <c.ctx.ui.Select
              label="Move selected tasks to status"
              placeholder="Move to…"
              value={bulkColumn()}
              onChange={setBulkColumn}
              options={board().columns.map((col) => ({ value: col.id, label: col.name }))}
            />
          </div>
          <div style={{ width: "130px" }}>
            <c.ctx.ui.Select
              label="Set selected task priority"
              placeholder="Priority…"
              value={bulkPriority()}
              onChange={(v: Priority) => setBulkPriority(v)}
              options={PRIORITIES.map((p) => ({ value: p, label: PRIORITY_LABEL[p] }))}
            />
          </div>
          <input
            class="kb-input"
            aria-label="Assign selected tasks to"
            placeholder="Assign to..."
            value={bulkAssignee()}
            onInput={(e) => setBulkAssignee(e.currentTarget.value)}
            style={{ ...fieldStyle, width: "130px" }}
          />
          <div style={{ flex: 1 }} />
          <c.ctx.ui.Button size="small" variant="ghost" onClick={() => props.setSelected(new Set())}>
            Clear
          </c.ctx.ui.Button>
          <c.ctx.ui.Button size="small" disabled={!props.selected().size} onClick={applyBulk}>
            Apply
          </c.ctx.ui.Button>
        </div>
      </Show>

      <Show when={drag() && dragged()}>
        <div
          aria-hidden="true"
          style={{
            position: "fixed",
            left: `${drag()!.x - drag()!.dx}px`,
            top: `${drag()!.y - drag()!.dy}px`,
            width: `${drag()!.width}px`,
            "pointer-events": "none",
            "z-index": 1000,
            padding: "8px 10px",
            background: layer2,
            "border-radius": "var(--radius-md, 6px)",
            "box-shadow": `0 0 0 1px ${focus}, var(--v2-elevation-popover, 0 8px 24px rgba(0,0,0,0.35))`,
            color: text,
            ...font.title,
            transform: "rotate(1deg)",
          }}
        >
          {dragged()!.title}
          <Show when={dragged()!.priority !== "none"}>
            <div style={{ color: muted, ...font.meta, display: "flex", gap: "4px", "align-items": "center", "margin-top": "4px" }}>
              <Dot color={PRIORITY_TONE[dragged()!.priority]} />
              {PRIORITY_LABEL[dragged()!.priority]}
            </div>
          </Show>
        </div>
      </Show>
    </div>
  )
}
import { LinkedStatuses } from "./swarm"
