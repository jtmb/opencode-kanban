// OpenCode 2.6.4 live parity (card 12.5, owner 2026-12-19: "make sure it looks like it did before"). Each case is a
// difference a live 2.6.4 capture showed against the legacy board (assets/readme/board.png).
// Run: node --test tests/gui_live_parity.test.mjs
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)
const gui = join(dirname(fileURLToPath(import.meta.url)), "..", "gui")
const core = require(join(gui, "lib", "core.js"))

/**
 * theme.js outside the host, the way the host loads it (a function of exports, require, module): avatarColor does not
 * touch `ui`, so a placeholder stands in for @opencode/ui. Works under node --test and bun test alike.
 */
function loadTheme() {
  const { readFileSync } = require("node:fs")
  const vm = require("node:vm")
  const file = join(gui, "lib", "theme.js")
  const mod = { exports: {} }
  const req = (id) => {
    if (id === "@opencode/ui") return {}
    if (id === "./core") return core
    throw new Error(`theme.js asked for ${id}`)
  }
  vm.compileFunction(readFileSync(file, "utf8"), ["exports", "require", "module"], { filename: file })(mod.exports, req, mod)
  return mod.exports
}

test("dates read 'Dec 29' even where the runtime has no locale data (2.6.4 printed '2026-12-29')", () => {
  const original = Date.prototype.toLocaleDateString
  // What 2.6.4's plugin runtime does: no Intl, so the locale form falls back to the ISO date.
  Date.prototype.toLocaleDateString = function () { return this.toISOString().slice(0, 10) }
  try {
    assert.equal(core.shortDate("2026-12-29"), "Dec 29")
    assert.equal(core.shortDate("2026-01-01"), "Jan 1")
    const labels = core.dayLabels({ start: new Date("2026-11-29T00:00:00"), days: 4 }).map((d) => d.label)
    assert.ok(labels.length > 0)
    for (const label of labels) assert.match(label, /^[A-Z][a-z]{2} \d{1,2}$/)
  } finally {
    Date.prototype.toLocaleDateString = original
  }
})

test("avatars use the legacy muted colour: hsl(hue 55% 60%) at 45% over the card, not a full-strength token", () => {
  const { avatarColor } = loadTheme()
  for (const name of ["Dana", "Sam", "Lee"]) {
    const color = avatarColor(name)
    assert.match(color, /^#[0-9a-f]{6}73$/, `${name}: ${color}`)
  }
  assert.equal(avatarColor("Dana"), avatarColor("Dana"))
})

test("hslHex follows CSS Color 4: known colours, channels in order", () => {
  const { hslHex } = loadTheme()
  assert.equal(hslHex(0, 55, 60), "#d16161") // legacy avatar mix at hue 0
  assert.equal(hslHex(120, 55, 60), "#61d161")
  assert.equal(hslHex(240, 55, 60), "#6161d1")
  assert.equal(hslHex(0, 0, 100), "#ffffff")
  assert.equal(hslHex(0, 0, 0), "#000000")
})

test("every icon-only button names itself on hover: ui.iconButton carries help (2.6: label is only the accessible name)", () => {
  const { readFileSync, readdirSync } = require("node:fs")
  const files = ["init.js", ...readdirSync(join(gui, "lib")).filter((f) => f.endsWith(".js") && f !== "core.js").map((f) => join("lib", f))]
  const missing = []
  for (const rel of files) {
    const text = readFileSync(join(gui, rel), "utf8")
    for (let at = text.indexOf("ui.iconButton("); at !== -1; at = text.indexOf("ui.iconButton(", at + 1)) {
      let depth = 0, i = text.indexOf("(", at)
      for (; i < text.length; i++) { if (text[i] === "(") depth++; else if (text[i] === ")" && --depth === 0) break }
      if (!/\bhelp:/.test(text.slice(at, i))) missing.push(`${rel}:${text.slice(0, at).split("\n").length}`)
    }
  }
  assert.deepEqual(missing, [])
})

// Review 2026-12-19: the syncing sync control is a ui.frame role "button" holding only a spinner, and it had no hover
// name. A frame acting as a button with no visible text in it (no label(, ui.text( or text:) must carry help too.
test("every frame that is an icon-only button names itself on hover: help beside role \"button\"", () => {
  const { readFileSync, readdirSync } = require("node:fs")
  const files = ["init.js", ...readdirSync(join(gui, "lib")).filter((f) => f.endsWith(".js") && f !== "core.js").map((f) => join("lib", f))]
  const missing = []
  let checked = 0
  for (const rel of files) {
    const text = readFileSync(join(gui, rel), "utf8")
    for (let at = text.indexOf("ui.frame("); at !== -1; at = text.indexOf("ui.frame(", at + 1)) {
      let depth = 0, i = text.indexOf("(", at)
      for (; i < text.length; i++) { if (text[i] === "(") depth++; else if (text[i] === ")" && --depth === 0) break }
      const block = text.slice(at, i)
      if (!/role:\s*"button"/.test(block) || /\blabel\(|ui\.text\(|\btext:/.test(block)) continue
      checked++
      if (!/\bhelp:/.test(block)) missing.push(`${rel}:${text.slice(0, at).split("\n").length}`)
    }
  }
  assert.ok(checked >= 1, "the syncing sync control is among the frames checked")
  assert.deepEqual(missing, [])
})

test("an unreadable date is shown as written, an empty one as nothing", () => {
  assert.equal(core.shortDate("next week"), "next week")
  assert.equal(core.shortDate(""), "")
  assert.equal(core.shortDate(null), "")
})

test("avatar initials follow the theme's text colour, readable on the light tint (avatar-text drew white on pale pink)", () => {
  const { readFileSync } = require("node:fs")
  const source = readFileSync(join(gui, "lib", "theme.js"), "utf8")
  const avatar = source.slice(source.indexOf("function avatar("), source.indexOf("/** An icon and a count"))
  assert.match(avatar, /color: "text-strong"/)
  assert.doesNotMatch(avatar, /"avatar-text"/)
})
