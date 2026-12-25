// OpenCode 2.6.4 (contract 1.22) checks ui.* prop types when it draws: a boolean layout prop given a number stops the
// whole panel with "shrink must be a boolean, got number" (seen live on 2026-12-19: the Board panel's column dot,
// lib/theme.js `shrink: 0`). The host stub does not check prop types, so this test reads the GUI source and fails on
// any boolean-only layout prop written as a number literal. Types: the 1.22 plugin API reference (ui.* node props).
import { test } from "node:test"
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const gui = fileURLToPath(new URL("../gui/", import.meta.url))
const BOOLEAN_PROPS = ["shrink", "wrap", "center", "scrollX", "scrollY", "focusable", "truncate", "selectable"]
const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith(".js") ? [join(dir, e.name)] : [])

test("2.6.4: boolean-only layout props are never given a number", () => {
  const found = []
  const pattern = new RegExp(`\\b(${BOOLEAN_PROPS.join("|")})\\s*:\\s*-?\\d`, "g")
  for (const file of files(gui)) {
    readFileSync(file, "utf8").split("\n").forEach((line, i) => {
      if (/^\s*(\/\/|\*)/.test(line)) return
      for (const m of line.matchAll(pattern)) found.push(`${file.slice(gui.length)}:${i + 1}: ${m[0]}`)
    })
  }
  assert.deepEqual(found, [], `boolean props written as numbers (2.6.4 refuses to draw them):\n${found.join("\n")}`)
})
