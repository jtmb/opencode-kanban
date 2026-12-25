// Date labels the board views show. Host-free with no imports, so the OpenCode 2.6 GUI runs the same code through
// gui-core.ts; ui/theme.tsx re-exports both for the legacy GUI.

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
  const date = new Date(then)
  return `${monthDay(date)}, ${date.getFullYear()}`
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/**
 * "Dec 19", spelled out by hand: OpenCode 2.6.4's plugin runtime has no locale data, so toLocaleDateString("en-US",
 * { month: "short", day: "numeric" }) printed the bare ISO date ("2026-12-29") on every card (seen live 2026-12-19).
 */
export function monthDay(date: Date): string {
  return `${MONTHS[date.getMonth()]} ${date.getDate()}`
}

export function shortDate(iso: string | null | undefined) {
  if (!iso) return ""
  const date = new Date(iso.length === 10 ? `${iso}T00:00:00` : iso)
  return isNaN(date.getTime()) ? iso : monthDay(date)
}
