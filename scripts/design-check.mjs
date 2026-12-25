// Static checks for the design rules (skills/opencode-visual-design-concepts) and portability rules.
// Usage: node scripts/design-check.mjs   (from plugins/kanban). Exit 1 on any violation.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { basename, dirname, join, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const walk = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (["node_modules", "dist", ".git"].includes(name)) return []
    return statSync(path).isDirectory() ? walk(path) : [path]
  })
const iconNames = new Set(
  [...readFileSync(join(root, "node_modules/@opencode/plugin/dist/gui/icon-name.d.ts"), "utf8").matchAll(/"([a-z0-9-]+)"/g)].map((m) => m[1]),
)

const problems = []
const report = (file, line, rule, text) => problems.push(`${relative(root, file)}:${line} [${rule}] ${text.trim()}`)

// The OpenCode 2.6 Psychoscript GUI (gui/): its source is the shipped interface. The compiled core (gui/lib/core.js)
// holds host-free board logic and draws nothing, so it is not scanned here.
const guiDir = join(root, "gui")
const guiFiles = existsSync(guiDir) ? walk(guiDir).filter((p) => p.endsWith(".js") && basename(p) !== "core.js") : []
const ui = guiFiles
for (const file of guiFiles) {
  const lines = readFileSync(file, "utf8").split("\n")
  lines.forEach((line, index) => {
    const n = index + 1
    if (/^\s*(\/\/|\*)/.test(line)) return
    // Hex colours are allowed only as a var() fallback.
    const stripped = line.replace(/var\(--[\w-]+,\s*[^)]*\)/g, "")
    for (const m of stripped.matchAll(/#[0-9a-fA-F]{3,8}\b/g)) {
      if (/["'`]#[0-9a-fA-F]/.test(stripped.slice(Math.max(0, m.index - 1), m.index + 1)) || /color|background|fill|stroke|border|shadow/i.test(stripped)) {
        report(file, n, "hex-outside-var", line)
      }
    }
    if (/cursor\s*:\s*pointer|"cursor":\s*"pointer"/.test(line)) report(file, n, "cursor-pointer", line)
    if (/text-transform\s*:\s*uppercase|"text-transform":\s*"uppercase"/.test(line)) report(file, n, "uppercase", line)
    if (/letter-spacing/.test(line)) report(file, n, "letter-spacing", line)
    if (/999px|9999px/.test(line)) report(file, n, "pill-radius", line)
    for (const m of line.matchAll(/"border-radius":\s*"(\d+)px"/g)) if (Number(m[1]) > 12) report(file, n, "radius>12", line)
    for (const m of line.matchAll(/"font-weight":\s*(\d+)/g)) if (![440, 530, 670].includes(Number(m[1]))) report(file, n, "font-weight", line)
    for (const m of line.matchAll(/"font-size":\s*"(\d+)px"/g)) if (![11, 13, 15].includes(Number(m[1]))) report(file, n, "font-size", line)
    for (const m of line.matchAll(/\bicon(?:=|:\s*)"([a-z0-9-]+)"/g)) if (!iconNames.has(m[1])) report(file, n, "icon-name", line)
    for (const m of line.matchAll(/<[\w.]*Icon\s+name="([a-z0-9-]+)"/g)) if (!iconNames.has(m[1])) report(file, n, "icon-name", line)
    const names = [
      ...[...line.matchAll(/\bmetaItem\("[^"]*",\s*"([a-z0-9-]+)"/g)].map((m) => m[1]),
      // ui.icon(name, ...), including a ternary of two names.
      ...[...line.matchAll(/\bui\.icon\(([^,]+),/g)].flatMap((m) => [...m[1].matchAll(/"([a-z0-9-]+)"/g)].map((x) => x[1])),
    ]
    for (const name of names) if (!iconNames.has(name)) report(file, n, "icon-name", line)
  })
}

// Portability: no usernames, fixed homes or assumed interpreters in shipped files.
// This script holds the patterns themselves, so it is not scanned.
const shipped = walk(root).filter((p) => !/\.test\.ts$|bun\.lock$|LICENSE$|design-check\.mjs$/.test(p))
const allowedBun = /npx --yes bun|bun test|bun run|"bun"|@types\/bun|bun:test|"test": "bun test"/
for (const file of shipped) {
  if (!/\.(ts|tsx|mjs|js|json|md|cjs)$/.test(file)) continue
  const lines = readFileSync(file, "utf8").split("\n")
  lines.forEach((line, index) => {
    if (/jdoe|owner-name|C:\\\\Users\\\\|C:\\Users\\|\/home\/[a-z]/i.test(line)) report(file, index + 1, "portability-path", line.slice(0, 160))
    if (/\bpython3\b/.test(line)) report(file, index + 1, "assumed-interpreter", line.slice(0, 160))
    if (/\bbun\b/.test(line) && !allowedBun.test(line) && !file.endsWith(".cjs")) report(file, index + 1, "assumed-bun", line.slice(0, 160))
  })
}

// Optional shared gate for the shipped README.md and setup.md (plugins/scripts).
// A standalone component checkout does not have it; a missing sibling disables
// only this extra integration, never the component's own checks.
const sharedGate = join(root, "..", "scripts", "check-plugin-portability.mjs")
if (existsSync(sharedGate)) {
  const { checkPlugins, formatReport } = await import(pathToFileURL(sharedGate).href)
  const report = checkPlugins({ root: resolve(root, ".."), only: [basename(root)] })
  if (report.findings.length) {
    console.log(formatReport(report).trimEnd())
    process.exit(1)
  }
}

const icons = new Set()
for (const file of ui) for (const m of readFileSync(file, "utf8").matchAll(/\bicon(?:=|:\s*)"([a-z0-9-]+)"|Icon\s+name="([a-z0-9-]+)"/g)) icons.add(m[1] ?? m[2])
console.log(`checked ${ui.length} UI files and ${shipped.length} shipped files`)
console.log(`icons used (${icons.size}): ${[...icons].sort().join(", ")} - all in IconName: ${[...icons].every((i) => iconNames.has(i))}`)
if (problems.length) {
  console.log(problems.join("\n"))
  console.log(`${problems.length} problem(s)`)
  process.exit(1)
}
console.log("0 problems")
