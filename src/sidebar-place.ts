/** The app's own Automations button in the sidebar. Not a stable API: without it, no entry is added. */
export const SIDEBAR_ANCHOR = '[data-action="vertical-tabs-automations"]'

/**
 * Puts the entry in the ordered group directly below Automations, even if the host moves that button
 * within the same sidebar. Keep the existing order of entries with the same `data-sidebar-entry` value.
 */
export function placeSidebarEntry(root: ParentNode, entry: HTMLElement): boolean {
  const anchor = root.querySelector<HTMLElement>(SIDEBAR_ANCHOR)
  if (!anchor) {
    if (entry.parentNode) entry.remove()
    return false
  }
  const order = Number(entry.dataset.sidebarEntry)
  let predecessor: Element = anchor
  let passedEntry = false
  for (let next = anchor.nextElementSibling; next?.hasAttribute("data-sidebar-entry"); next = next.nextElementSibling) {
    if (next === entry) {
      passedEntry = true
      continue
    }
    const nextOrder = Number(next.getAttribute("data-sidebar-entry"))
    // Don't move past an equal-order neighbor that was already after this entry.
    if (nextOrder > order || (passedEntry && nextOrder === order)) break
    predecessor = next
  }
  if (predecessor.nextElementSibling !== entry) predecessor.after(entry)
  // Follow the app's own row style, so an app update restyles the entry too.
  if (entry.className !== anchor.className) entry.className = anchor.className
  return true
}
