// Host design tokens (skills/opencode-visual-design-concepts): every colour is a --v2-* token with a fallback.
import { Show, type JSX } from "solid-js"
import type { Priority } from "../model"
import { usePanelLayout } from "./layout"

export const text = "var(--v2-text-text-base, #e8e8e8)"
export const muted = "var(--v2-text-text-muted, #a0a0a0)"
export const faint = "var(--v2-text-text-faint, #7a7a7a)"
export const border = "var(--v2-border-border-base, #3a3a3a)"
export const focus = "var(--v2-border-border-focus, #4c8dff)"
export const hover = "var(--v2-overlay-simple-overlay-hover, rgba(255,255,255,0.06))"
export const layer1 = "var(--v2-background-bg-layer-01, #222)"
export const layer2 = "var(--v2-background-bg-layer-02, #2a2a2a)"
export const base = "var(--v2-background-bg-base, #181818)"
export const success = "var(--v2-state-fg-success, #6fcf97)"
export const warning = "var(--v2-state-fg-warning, #f2c94c)"
export const danger = "var(--v2-state-fg-danger, #eb5757)"
export const info = "var(--v2-state-fg-info, #56a3ff)"

/** Ingenium badgeTones mapping, as text colours: slate, blue, amber, green. */
export function columnTone(index: number, count: number, done: boolean) {
  if (done) return success
  if (index === 0) return faint
  if (index === count - 2) return warning
  return info
}

export const PRIORITY_TONE: Record<Priority, string> = {
  critical: danger,
  high: warning,
  medium: info,
  low: success,
  none: faint,
}

export const font = {
  title: { "font-size": "13px", "font-weight": 530, "line-height": "18px" },
  body: { "font-size": "13px", "font-weight": 440, "line-height": "18px" },
  meta: { "font-size": "11px", "font-weight": 440, "line-height": "16px" },
  screen: { "font-size": "15px", "font-weight": 530, "line-height": "20px" },
} as const

export const fieldStyle: JSX.CSSProperties = {
  width: "100%",
  "box-sizing": "border-box",
  background: base,
  color: text,
  border: "0",
  "border-radius": "var(--radius-md, 6px)",
  "box-shadow": `var(--v2-elevation-input, 0 0 0 0.5px ${border})`,
  padding: "5px 8px",
  "font-size": "13px",
  "font-weight": 440,
  "line-height": "18px",
  "font-family": "inherit",
  "min-height": "28px",
}

const sheet = `
.kb-row { transition: background-color 90ms ease-out; }
.kb-row:hover:not([data-selected="true"]) { background-color: ${hover}; }
.kb-row:focus-visible { outline: 2px solid ${focus}; outline-offset: -2px; }
.kb-card { transition: background-color 90ms ease-out, opacity 90ms ease-out; touch-action: none; user-select: none; }
.kb-card:hover { background-color: ${hover}; }
.kb-card:focus-visible { outline: 2px solid ${focus}; outline-offset: 1px; }
.kb-card[data-dragging="true"] { opacity: 0.35; }
.kb-tab:hover:not([data-active="true"]) { color: ${text}; }
.kb-tab:focus-visible { outline: 2px solid ${focus}; outline-offset: -2px; border-radius: 4px; }
.kb-sync-button:hover { background-color: ${hover}; }
.kb-sync-button:focus-visible { outline: 2px solid ${focus}; outline-offset: 2px; }
.kb-input { outline: 1px solid transparent; outline-offset: -1px; }
.kb-input:focus, .kb-input:focus-visible { outline-color: ${focus}; }
.kb-input::placeholder { color: ${faint}; }
.kb-field { width: 100%; }
.kb-scroll:focus-visible { outline: 2px solid ${focus}; outline-offset: -2px; }
.kb-link { color: inherit; text-decoration: underline; text-decoration-color: ${border}; background: none; border: 0; padding: 0; font: inherit; text-align: left; }
.kb-sub { container-type: inline-size; border-top: 0.5px solid ${border}; padding-top: 4px; }
.kb-sub[data-full] { border-top: 0; padding-top: 0; }
.kb-sub-fold { display: flex; gap: 4px; align-items: center; width: 100%; min-height: 24px; padding: 0 2px; box-sizing: border-box; color: inherit; background: none; border: 0; border-radius: 6px; font: inherit; text-align: left; }
.kb-sub-list { display: flex; flex-direction: column; gap: 4px; margin-top: 6px; }
.kb-sub-item { display: flex; gap: 8px; align-items: center; min-width: 0; }
.kb-sub-row { display: flex; align-items: center; gap: 6px; flex: 1; min-width: 0; padding: 5px 8px; box-sizing: border-box; color: inherit; background: ${layer1}; border: 0; border-radius: 6px; box-shadow: 0 0 0 0.5px ${border}; font: inherit; text-align: left; }
.kb-sub-type { display: inline-flex; flex-shrink: 0; color: ${faint}; }
.kb-sub-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.kb-sub-meta { display: flex; gap: 6px; align-items: center; justify-content: flex-end; max-width: 45%; flex-shrink: 0; min-width: 0; }
.kb-sub-dot { display: inline-flex; }
.kb-sub-tag { min-width: 0; max-width: 100%; height: 16px; line-height: 16px; padding: 0 5px; border-radius: 2px; font-weight: 530; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; box-sizing: border-box; }
.kb-sub-status { flex: 0 1 auto; max-width: 45%; min-width: 0; overflow: hidden; }
.kb-sub-row:hover, .kb-sub-fold:hover { background-color: ${hover}; }
.kb-sub-row:focus-visible, .kb-sub-fold:focus-visible { outline: 2px solid ${focus}; outline-offset: -2px; }
/* Narrow cards keep one line: a coloured dot stands for the status, whose name is in the row label. */
@container (max-width: 279px) { .kb-sub-tag { display: none; } }
@container (min-width: 280px) { .kb-sub-dot { display: none; } }
.kb-link:hover { text-decoration-color: currentColor; }
.kb-link:focus-visible { outline: 2px solid ${focus}; outline-offset: 2px; border-radius: 4px; }
.kb-mark { background: color-mix(in srgb, ${warning} 30%, transparent); color: inherit; border-radius: 2px; }
.kb-option[aria-selected="true"] { background-color: ${hover}; }
.kb-md p { margin: 0 0 6px; }
.kb-tablist { scrollbar-width: none; }
.kb-tablist::-webkit-scrollbar { display: none; }
`

export function Styles() {
  return <style>{sheet}</style>
}

export function Dot(props: { color: string; label?: string }) {
  return (
    <span
      role={props.label ? "img" : undefined}
      aria-label={props.label}
      aria-hidden={props.label ? undefined : "true"}
      style={{
        display: "inline-block",
        width: "6px",
        height: "6px",
        "border-radius": "50%",
        background: props.color,
        "flex-shrink": 0,
      }}
    />
  )
}

/** Visible label above a control, 8px from it. */
export function Field(props: { label: string; for?: string; hint?: string; error?: string; children: JSX.Element }) {
  return (
    <div style={{ display: "flex", "flex-direction": "column", gap: "8px", "min-width": 0 }}>
      <label for={props.for} style={{ color: muted, ...font.meta }}>
        {props.label}
      </label>
      {props.children}
      {props.error ? (
        <div role="alert" style={{ color: danger, ...font.meta }}>
          {props.error}
        </div>
      ) : props.hint ? (
        <div style={{ color: faint, ...font.meta }}>{props.hint}</div>
      ) : null}
    </div>
  )
}

export function Section(props: { title: string; actions?: JSX.Element; children: JSX.Element }) {
  return (
    <section style={{ display: "flex", "flex-direction": "column", gap: "8px", "margin-top": "16px" }}>
      <div style={{ display: "flex", "align-items": "center", gap: "8px", "min-height": "24px" }}>
        <h3 style={{ margin: 0, color: text, ...font.title, flex: 1 }}>{props.title}</h3>
        {props.actions}
      </div>
      {props.children}
    </section>
  )
}

export function EmptyState(props: { title: string; body?: string; action?: JSX.Element }) {
  return (
    <div
      style={{
        display: "flex",
        "flex-direction": "column",
        "align-items": "center",
        "justify-content": "center",
        gap: "8px",
        padding: "32px 12px",
        "text-align": "center",
      }}
    >
      <div style={{ color: muted, ...font.title }}>{props.title}</div>
      {props.body ? <div style={{ color: faint, ...font.body, "max-width": "360px" }}>{props.body}</div> : null}
      {props.action}
    </div>
  )
}

export function ErrorNotice(props: { ctx: any; message: string; children?: JSX.Element }) {
  return (
    <div
      role="alert"
      style={{
        display: "flex",
        gap: "8px",
        "align-items": "flex-start",
        color: danger,
        padding: "8px 12px",
        "border-radius": "var(--radius-md, 6px)",
        "box-shadow": `0 0 0 0.5px ${border}`,
        ...font.body,
      }}
    >
      <props.ctx.ui.Icon name="circle-exclamation" size="small" />
      <div style={{ flex: 1, "min-width": 0, "overflow-wrap": "anywhere" }}>
        {props.message}
        {props.children}
      </div>
    </div>
  )
}

/** 32px underline tab strip with a 1px base line; `end` holds the view's controls. */
export function TabStrip<T extends string>(props: {
  tabs: readonly { id: T; label: string }[]
  active: T
  onSelect: (id: T) => void
  label: string
  end?: JSX.Element
}) {
  const layout = usePanelLayout()
  const stack = () => layout.stackToolbar()
  return (
    <div
      data-kb-tabstrip
      data-kb-tabstrip-layout={stack() ? "stacked" : "wide"}
      style={{
        display: "flex",
        "flex-wrap": "wrap",
        "align-items": "center",
        "column-gap": "12px",
        "row-gap": 0,
        "min-height": "32px",
        "border-bottom": stack() ? "none" : `1px solid ${border}`,
        padding: "0 12px",
        "flex-shrink": 0,
        "min-width": 0,
        "box-sizing": "border-box",
      }}
    >
      <div
        role="tablist"
        aria-label={props.label}
        data-kb-tablist
        class="kb-tablist"
        style={{
          display: "flex",
          gap: "12px",
          "min-height": "32px",
          "align-items": "stretch",
          "flex-shrink": 0,
          "max-width": "100%",
          overflow: "auto",
          ...(stack() ? { flex: "1 1 100%", "border-bottom": `1px solid ${border}` } : {}),
        }}
      >
        {props.tabs.map((tab) => (
          <button
            type="button"
            role="tab"
            class="kb-tab"
            aria-selected={props.active === tab.id}
            data-active={props.active === tab.id}
            onClick={() => props.onSelect(tab.id)}
            style={{
              background: "none",
              border: 0,
              padding: "0 2px",
              color: props.active === tab.id ? text : muted,
              "box-shadow": props.active === tab.id ? `inset 0 -1px 0 ${faint}` : "none",
              ...font.body,
              "font-family": "inherit",
              "white-space": "nowrap",
              "flex-shrink": 0,
              height: "32px",
              "box-sizing": "border-box",
            }}
          >
            {tab.label}
          </button>
        ))}
      </div>
      <Show when={props.end}>
        <div
          data-kb-tab-toolbar
          data-tight={layout.tight() ? "true" : "false"}
          class="kb-toolbar"
          style={{
            display: "flex",
            "flex-wrap": "wrap",
            "align-items": "center",
            "justify-content": "flex-end",
            gap: "6px",
            "min-width": 0,
            ...(stack() ? { flex: "1 1 100%", padding: "6px 0" } : { flex: "1 1 240px", "margin-left": "auto" }),
          }}
        >
          {props.end}
        </div>
      </Show>
    </div>
  )
}

/** The one header bar of a screen: back on the left, title, actions on the right. */
export function HeaderBar(props: { back?: () => void; ctx: any; title: JSX.Element; meta?: JSX.Element; actions?: JSX.Element }) {
  const layout = usePanelLayout()
  const narrow = () => layout.narrow()
  return (
    <div
      data-kb-header
      data-kb-header-layout={narrow() ? "narrow" : "wide"}
      style={{
        display: "flex",
        "flex-wrap": "wrap",
        "align-items": "center",
        "column-gap": "8px",
        "row-gap": "6px",
        padding: "8px 12px",
        "min-height": "44px",
        "box-sizing": "border-box",
        "border-bottom": `1px solid ${border}`,
        "flex-shrink": 0,
        "min-width": 0,
      }}
    >
      {props.back ? <props.ctx.ui.IconButton icon="arrow-left" label="Back" size="small" onClick={props.back} /> : null}
      <div
        data-kb-header-title
        style={{
          display: "flex",
          "flex-direction": "column",
          "min-width": narrow() ? 0 : "160px",
          flex: narrow() ? "1 1 0%" : "1 1 200px",
        }}
      >
        <div style={{ color: text, ...font.screen, "overflow-wrap": "anywhere" }}>{props.title}</div>
        {props.meta ? <div style={{ color: faint, ...font.meta, "overflow-wrap": "anywhere" }}>{props.meta}</div> : null}
      </div>
      <Show when={props.actions}>
        <div
          data-kb-header-actions
          style={{
            display: "flex",
            "flex-wrap": "wrap",
            "align-items": "center",
            "justify-content": "flex-end",
            gap: "6px",
            "min-width": 0,
            "max-width": "100%",
            ...(narrow() ? { flex: "1 1 100%" } : { flex: "0 1 auto", "margin-left": "auto" }),
          }}
        >
          {props.actions}
        </div>
      </Show>
    </div>
  )
}

/** Card or detail time pie as an SVG chart (not an icon), in state tokens. */
export function Pie(props: {
  size: number
  view: number
  r: number
  stroke: number
  circumference: number
  offset: number
  tone: "success" | "warning" | "danger"
  label: string
  aria?: string
  showArc?: boolean
}) {
  const center = props.view / 2
  const tone = props.tone === "danger" ? danger : props.tone === "warning" ? warning : success
  return (
    <svg
      width={props.size}
      height={props.size}
      viewBox={`0 0 ${props.view} ${props.view}`}
      role={props.aria ? "img" : undefined}
      aria-label={props.aria}
      aria-hidden={props.aria ? undefined : "true"}
      style={{ "flex-shrink": 0 }}
    >
      <circle cx={center} cy={center} r={props.r} fill="none" stroke={border} stroke-width={props.stroke} />
      {props.showArc !== false ? (
        <circle
          cx={center}
          cy={center}
          r={props.r}
          fill="none"
          stroke={tone}
          stroke-width={props.stroke}
          stroke-dasharray={String(props.circumference)}
          stroke-dashoffset={String(props.offset)}
          stroke-linecap="round"
          transform={`rotate(-90 ${center} ${center})`}
        />
      ) : null}
      <text x={center} y={center + props.view / 10} text-anchor="middle" font-size={String(props.view / 4)} fill={muted}>
        {props.label}
      </text>
    </svg>
  )
}

export function relativeTime(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return ""
  const then = Date.parse(iso)
  if (isNaN(then)) return ""
  const s = Math.round((now - then) / 1000)
  if (s < 45) return "just now"
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h}h ago`
  const d = Math.round(h / 24)
  if (d < 30) return `${d}d ago`
  return new Date(then).toLocaleDateString()
}

export function shortDate(iso: string | null | undefined) {
  if (!iso) return ""
  const date = new Date(iso.length === 10 ? `${iso}T00:00:00` : iso)
  return isNaN(date.getTime()) ? iso : date.toLocaleDateString("en-US", { month: "short", day: "numeric" })
}
