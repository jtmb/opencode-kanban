// Preload for the GUI tests (node --import ./tests/ui-props-guard.mjs --test tests/gui_*.test.mjs): every tree a test
// reads through the host stub's helpers (findAll, findByKey, findByType, textOf, walk, fire) is first checked against
// tests/ui-props.json, the contract's ui.* prop list (scripts/ui-props-schema.mjs). OpenCode 2.6.4 refuses to draw a
// node with an unknown prop ("unknown prop `keys`") or a wrongly typed one ("shrink must be a boolean, got number"),
// and stops the whole panel; the stub accepts both. The stub itself is shared by several plugins, so the check lives
// here and patches the cached stub module in place before any test file loads it.
import { createRequire } from "node:module"
import { readFileSync } from "node:fs"

const require = createRequire(import.meta.url)
const stub = require("./psychoscript-host.cjs")
const schema = JSON.parse(readFileSync(new URL("./ui-props.json", import.meta.url), "utf8"))
// Props the stub stores on a node for its own arguments: ui.icon's name, ui.rich's items.
const STUB_FIELDS = { icon: ["name"], rich: ["items"] }
const SCALAR = { "boolean | undefined": "boolean", "number | undefined": "number", "string | undefined": "string" }

const fieldsOf = (type, seen = new Set()) => {
  if (seen.has(type) || !schema.types[type]) return {}
  seen.add(type)
  const t = schema.types[type]
  return Object.assign({}, ...t.inherits.map((p) => fieldsOf(p, seen)), t.fields)
}
const allowed = Object.fromEntries(Object.entries(schema.nodes).map(([name, type]) => [name, fieldsOf(type)]))

/** Every problem 2.6.4 would refuse in this tree, as "type[key].prop: why". */
export function uiPropProblems(tree) {
  const problems = []
  const visit = (n) => {
    if (!n || typeof n !== "object") return
    if (Array.isArray(n)) return n.forEach(visit)
    if (typeof n.type !== "string") return
    const fields = allowed[n.type]
    const where = `${n.type}${n.key === undefined ? "" : `[${n.key}]`}`
    if (!fields) problems.push(`${where}: ui.${n.type} is not in contract ${schema.contract}`)
    else {
      for (const [prop, value] of Object.entries(n.props || {})) {
        if (value === undefined || (STUB_FIELDS[n.type] || []).includes(prop)) continue
        if (!(prop in fields)) { problems.push(`${where}.${prop}: unknown prop`); continue }
        const want = SCALAR[fields[prop]]
        if (want && typeof value !== want) problems.push(`${where}.${prop}: must be a ${want}, got ${typeof value}`)
      }
    }
    visit(n.children)
  }
  visit(tree)
  return problems
}

const checked = new WeakSet()
const guard = (tree) => {
  if (!tree || typeof tree !== "object" || checked.has(tree)) return
  checked.add(tree)
  const problems = uiPropProblems(tree)
  if (problems.length) throw new Error(`OpenCode ${schema.contract} would refuse to draw this tree:\n${[...new Set(problems)].join("\n")}`)
}
for (const name of ["findAll", "findByKey", "findByType", "textOf", "walk", "fire"]) {
  const original = stub[name]
  if (typeof original !== "function") continue
  stub[name] = function guarded(tree, ...rest) { guard(tree); return original.call(this, tree, ...rest) }
}
