import { createMemo, onCleanup } from "solid-js"
import type { Plugin } from "@opencode/plugin/gui"
import { placeSidebarEntry } from "./sidebar-place"

type Host = Pick<Parameters<Plugin.Setup<{}>>[0], "sessions" | "layout" | "ui">
type Options = {
  id: string
  title: string
  icon: Parameters<Host["ui"]["Icon"]>[0]["name"]
  order: number
  panelKey: string
  /** Runs when no session is open. */
  fallback: () => void
}

/**
 * Adds a row below Automations in the app's sidebar. A click shows the panel, or hides it when it is showing.
 * The plugin API has no sidebar registry, so this places the row in the page itself and does nothing when the
 * app's Automations row is not there (for example with tabs along the top).
 */
export function addSidebarEntry(ctx: Host, options: Options) {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") return
  const { panelKey } = options
  const visible = createMemo(() => {
    const session = ctx.sessions.current()
    return !!session && ctx.layout.state(panelKey, session) === "visible"
  })
  const entry = (
    <button
      type="button"
      data-titlebar-tab-action=""
      data-action={`sidebar-entry-${options.id}`}
      data-sidebar-entry={String(options.order)}
      data-state={visible() ? "pressed" : undefined}
      aria-pressed={visible()}
    >
      <span class="flex shrink-0"><ctx.ui.Icon name={options.icon} /></span>
      <span class="min-w-0 truncate">{options.title}</span>
    </button>
  ) as HTMLButtonElement
  entry.addEventListener("click", () => {
    const session = ctx.sessions.current()
    if (!session) options.fallback()
    else if (visible()) ctx.layout.hide(panelKey, session)
    else ctx.layout.open(panelKey, session)
  })

  let frame: number | undefined
  // The app rebuilds its sidebar at times. At most one check runs per frame.
  const observer = new MutationObserver(() => {
    frame ??= requestAnimationFrame(() => {
      frame = undefined
      placeSidebarEntry(document, entry)
    })
  })
  observer.observe(document.body, { childList: true, subtree: true })
  placeSidebarEntry(document, entry)
  onCleanup(() => {
    observer.disconnect()
    if (frame !== undefined) cancelAnimationFrame(frame)
    entry.remove()
  })
}
