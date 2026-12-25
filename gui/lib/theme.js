// The board's visual vocabulary on 2.6 semantic tokens: the legacy theme (src/ui/theme.tsx) mapped from CSS
// variables to `Color` tokens, and the small pieces every view draws. Text the user wrote (titles, names, column
// names) is always passed as a `{1}` argument, never as the string itself, so the host never reads it as a
// placeholder pattern or a translation key.
const ui = require("@opencode/ui")
const core = require("./core")

/** The legacy font scale (theme.tsx `font`): title 13/530, body 13/440, meta 11/440. */
const FONT = Object.freeze({
  title: Object.freeze({ size: 13, weight: 530 }),
  body: Object.freeze({ size: 13, weight: 440 }),
  meta: Object.freeze({ size: 11, weight: 440 }),
  screen: Object.freeze({ size: 15, weight: 530 }),
})

/** Legacy `columnTone` (Ingenium badge tones): done green, first slate, second-to-last amber, the rest blue. */
function columnTone(index, count, done) {
  if (done) return "status-success"
  if (index === 0) return "text-weaker"
  if (index === count - 2) return "status-warning"
  return "status-info"
}

/** Legacy `PRIORITY_TONE`. */
const PRIORITY_TONE = Object.freeze({
  critical: "status-danger",
  high: "status-warning",
  medium: "status-info",
  low: "status-success",
  none: "text-weaker",
})

/** `timePie` tones (success / warning / danger) as status tokens. */
const PIE_TONE = Object.freeze({ success: "status-success", warning: "status-warning", danger: "status-danger" })

/** Eight avatar tokens, one per 45° of hue (kept for callers that need a theme token). */
const AVATARS = Object.freeze([
  "avatar-red", "avatar-orange", "avatar-yellow", "avatar-green",
  "avatar-cyan", "avatar-blue", "avatar-purple", "avatar-pink",
])

/** `hsl(h s% l%)` as `#RRGGBB`. */
function hslHex(h, s, l) {
  s /= 100; l /= 100
  const k = (n) => (n + h / 30) % 12
  const a = s * Math.min(l, 1 - l)
  const f = (n) => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))))
  return "#" + [f(0), f(8), f(4)].map((v) => v.toString(16).padStart(2, "0")).join("")
}

/**
 * The per-person colour, as the legacy board drew it: `color-mix(hsl(avatarHue(name) 55% 60%) 45%, surface)`, which is
 * that colour at 45% opacity (alpha 0x73) over the card. The 2.6 avatar tokens are full-strength and looked too loud
 * next to the old board (owner, 2026-12-19: "make sure it looks like it did before").
 */
function avatarColor(name) {
  const hue = ((core.avatarHue(name || "") % 360) + 360) % 360
  return `${hslHex(hue, 55, 60)}73`
}

/** Text the user wrote, in one of the legacy font roles. */
function label(content, role, props) {
  return ui.text("{1}", Object.assign({}, FONT[role || "body"], props || {}), String(content))
}

/** The 6 px status dot (theme.tsx `Dot`). */
function dot(color, key) {
  return ui.box({ key, w: 6, h: 6, radius: 3, fill: color, shrink: false })
}

/** Initials on the person's colour (board card 20×20, subtask rows 20×16). */
function avatar(name, key, height) {
  return ui.box({
    key, w: 20, h: height || 20, radius: 4, fill: avatarColor(name), center: true, shrink: false,
    label: `Assigned to ${name}`, help: name,
    // Legacy initials use the theme's text colour (dark on light, near-white on dark): over the 45% tint, the 2.6
    // avatar-text token is white in both themes and unreadable in light (live capture 2026-12-19).
  }, [ui.text("{1}", { size: 11, weight: 440, color: "text-strong" }, core.initials(name))])
}

/** An icon and a count or short text in the meta row. */
function metaItem(key, icon, value, accessible) {
  return ui.row({ key, gap: 3, align: "center", label: accessible }, [
    ui.icon(icon, { size: 12, color: "icon-weak" }),
    label(value, "meta", { color: "text-weak" }),
  ])
}

/** theme.tsx `EmptyState`. */
function emptyState(key, title, body) {
  return ui.col({ key, align: "center", justify: "center", gap: 8, px: 12, py: 32, grow: 1 }, [
    label(title, "title", { color: "text-base", textAlign: "center" }),
    body ? label(body, "body", { color: "text-weak", textAlign: "center", wrap: true }) : null,
  ])
}

// A scrolling box measures its children before clipping. Reserve its two
// 12-point insets and scroll gutter, and avoid each field's native 280pt width.
function formColumn(key, width, children) {
  return ui.col({ key, gap: 0, w: "full", maxW: width > 32 ? width - 32 : undefined }, children)
}
const inputField = (props) => ui.field(Object.assign({ w: "full", minW: 0 }, props))

module.exports = { AVATARS, FONT, PIE_TONE, PRIORITY_TONE, avatar, avatarColor, columnTone, dot, emptyState, formColumn, hslHex, inputField, label, metaItem }
