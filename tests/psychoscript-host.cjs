"use strict"
// Psychoscript host stub for OpenCode Desktop GUI contract 1.21 (OpenCode 2.6.x), for `node --test`.
//
// Reference copy: scripts/psychoscript-host-stub/psychoscript-host.cjs in veyra-core. A plugin vendors this
// file as test/psychoscript-host.cjs (plugins stay independent); scripts/psychoscript-host-stub/check-vendored.mjs
// reports any vendored copy that drifts from the reference.
//
// What it does, so a unit test can exercise a GUI plugin folder without Desktop:
//   - parses and validates plugin.toml against the contract 1.21 manifest schema;
//   - evaluates init.js / app.js in a fresh V8 context holding only the globals the contract declares
//     (task, console, setTimeout/setInterval and their clears, AbortController, AbortSignal, module, exports,
//     require) plus ECMAScript built-ins. `process`, `Buffer`, `fetch` and other Node or web globals are absent;
//   - resolves only the modules Psychoscript provides: @opencode/plugin, @opencode/ui, @rune/ui, @rune/signal,
//     @self/<path> and ./relative files inside the plugin folder. Anything else (electron, node:*, solid-js, npm
//     packages) throws, as it fails on the real host;
//   - records every ctx.Add* contribution; ui.* constructors return plain { type, key, props, children } trees;
//   - gives Store, Console and Toast in-memory defaults; any other service is a recording fake unless the test
//     passes its own;
//   - with `library: "es2019"`, deletes the built-ins added after ES2019 (`.at`, `matchAll`, `replaceAll`,
//     `Object.hasOwn`, `findLast`, ...) from the sandbox, so a call to one throws as on an ES2019 engine.
// What it does not do: lay out or paint, enforce capabilities per call, or load .tsx/.jsx. Live behaviour is
// checked on Desktop 2.6 (migration plan item M0.3).

const fs = require("node:fs")
const path = require("node:path")
const vm = require("node:vm")

const CONTRACT = "1.21"
const CAPABILITIES = new Set([
  "process", "network", "workspace-write", "terminal", "server-write", "servers",
  "secrets", "embeds", "windows", "microphone", "clipboard-read", "power",
])
const MANIFEST_KEYS = new Set([
  "id", "name", "version", "contract", "description", "entry", "app", "os", "channels",
  "capabilities", "authors", "homepage", "license", "stores", "settings_search",
])
const WINDOW_ADDS = [
  "AddCommand", "AddPanel", "AddSetting", "AddSettingsPage", "AddMenuItem", "AddLinkHandler",
  "AddTitlebarItem", "AddComposerPill", "AddCodeBlock", "AddCodeBlockAction", "AddSlot", "AddTheme",
  "AddFileViewer", "AddServerSource", "AddDialog", "AddPopover", "AddMcpTool", "AddWindow",
]
const APP_ADDS = ["AddMenubarItem", "AddServerSource", "AddMcpTool"]
const WINDOW_ONLY_SERVICES = new Set([
  "Popover", "Dialog", "Tabs", "Menu", "Layout", "Links", "Commands", "Diff", "Browser", "Composer",
  "Office", "Images", "Video", "Audio", "Embeds", "Windows", "Timeline", "Comments",
])
const APP_ONLY_SERVICES = new Set(["Askpass"])
const SHARED_SERVICES = new Set([
  "Sessions", "Models", "Server", "Servers", "Http", "Process", "Store", "Contracts", "Console", "Toast",
  "Theme", "App", "System", "Notifications", "Workspace", "Terminal", "Updater", "Diagnostics", "Power",
  "Qr", "I18n", "WebSocket", "Plugins", "Secrets",
])

// ui.* constructors by argument shape (opencode.d.ts UiLibrary, contract 1.21).
const UI_CONTAINERS = new Set(["box", "row", "col", "frame", "listbox", "option", "tooltip", "dragItem",
  "dropZone", "splitPane", "diffView", "panelSidebar"])
const UI_STYLED_CONTAINERS = new Set(["box", "row", "col", "frame"])
const UI_FALLBACK = new Set(["image", "surface"])
const UI_PROPS_ONLY = new Set(["spacer", "divider", "video", "metric", "keybind", "button", "iconButton",
  "switch", "checkbox", "radio", "field", "select", "segmented", "tabs", "loader", "progressCircle",
  "serverIndicator", "pill", "badge", "flyoutRow", "dialogHeader", "code", "markdown", "virtualList",
  "terminalSurface", "terminalTabLabel", "browserSurface", "codeView", "fileTree", "openInButton",
  "officePages", "officeSheet", "genUi", "embed", "perfChart"])
const UI_SPECIAL = new Set(["text", "shimmer", "rich", "icon", "settingsRow", "settingsList"])

// ---------------------------------------------------------------------------------------------------------
// plugin.toml

function parseToml(source, file = "plugin.toml") {
  const root = {}
  let table = root
  const lines = source.replace(/^﻿/, "").split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    let line = stripComment(lines[i]).trim()
    if (!line) continue
    const arrayTable = /^\[\[\s*([A-Za-z0-9_.-]+)\s*\]\]$/.exec(line)
    if (arrayTable) {
      const name = arrayTable[1]
      if (root[name] !== undefined && !Array.isArray(root[name])) throw new Error(`${file}:${i + 1}: ${name} is not an array of tables`)
      root[name] = root[name] || []
      table = {}
      root[name].push(table)
      continue
    }
    const plainTable = /^\[\s*([A-Za-z0-9_.-]+)\s*\]$/.exec(line)
    if (plainTable) {
      table = root[plainTable[1]] = root[plainTable[1]] || {}
      continue
    }
    const eq = line.indexOf("=")
    if (eq < 1) throw new Error(`${file}:${i + 1}: expected key = value`)
    const key = line.slice(0, eq).trim().replace(/^"(.*)"$/, "$1")
    let raw = line.slice(eq + 1).trim()
    if (raw.startsWith("[")) {
      while (bracketDepth(raw) > 0 && i + 1 < lines.length) raw += " " + stripComment(lines[++i]).trim()
    }
    if (Object.prototype.hasOwnProperty.call(table, key)) throw new Error(`${file}:${i + 1}: duplicate key ${key}`)
    table[key] = parseValue(raw, `${file}:${i + 1}`)
  }
  return root
}

function stripComment(line) {
  let quote = null
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (quote) {
      if (c === "\\" && quote === '"') i++
      else if (c === quote) quote = null
    } else if (c === '"' || c === "'") quote = c
    else if (c === "#") return line.slice(0, i)
  }
  return line
}

function bracketDepth(text) {
  let depth = 0
  let quote = null
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quote) {
      if (c === "\\" && quote === '"') i++
      else if (c === quote) quote = null
    } else if (c === '"' || c === "'") quote = c
    else if (c === "[") depth++
    else if (c === "]") depth--
  }
  return depth
}

function parseValue(raw, where) {
  if (raw.startsWith('"')) {
    const end = findStringEnd(raw, 0)
    if (raw.slice(end + 1).trim()) throw new Error(`${where}: trailing text after string`)
    return JSON.parse(raw.slice(0, end + 1))
  }
  if (raw.startsWith("'")) {
    const end = raw.indexOf("'", 1)
    if (end < 0 || raw.slice(end + 1).trim()) throw new Error(`${where}: bad literal string`)
    return raw.slice(1, end)
  }
  if (raw === "true") return true
  if (raw === "false") return false
  if (/^[+-]?\d+(\.\d+)?$/.test(raw)) return Number(raw)
  if (raw.startsWith("[")) {
    const inner = raw.slice(1, raw.lastIndexOf("]")).trim()
    if (!inner) return []
    const items = []
    let start = 0
    let quote = null
    let depth = 0
    for (let i = 0; i <= inner.length; i++) {
      const c = inner[i]
      if (quote) {
        if (c === "\\" && quote === '"') i++
        else if (c === quote) quote = null
        continue
      }
      if (c === '"' || c === "'") quote = c
      else if (c === "[") depth++
      else if (c === "]") depth--
      else if ((c === "," && depth === 0) || i === inner.length) {
        const part = inner.slice(start, i).trim()
        if (part) items.push(parseValue(part, where))
        start = i + 1
      }
    }
    return items
  }
  throw new Error(`${where}: unsupported TOML value ${raw}`)
}

function findStringEnd(text, start) {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\\") i++
    else if (text[i] === '"') return i
  }
  throw new Error("unterminated string")
}

// Validates a parsed manifest against plugin.schema.json (contract 1.21). Returns { errors, warnings }.
function validateManifest(manifest, hostContract = CONTRACT) {
  const errors = []
  const warnings = []
  for (const key of Object.keys(manifest)) if (!MANIFEST_KEYS.has(key)) errors.push(`unknown key "${key}"`)
  for (const key of ["id", "name", "version", "contract"]) {
    if (typeof manifest[key] !== "string") errors.push(`missing or non-string "${key}"`)
  }
  if (typeof manifest.id === "string" && !/^[a-z][a-z0-9-]{0,63}$/.test(manifest.id)) errors.push(`bad id "${manifest.id}"`)
  if (typeof manifest.version === "string" && !/^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(manifest.version)) errors.push(`bad version "${manifest.version}"`)
  if (typeof manifest.contract === "string") {
    const m = /^(\d+)\.(\d+)$/.exec(manifest.contract)
    const h = /^(\d+)\.(\d+)$/.exec(hostContract)
    if (!m) errors.push("`contract` must be MAJOR.MINOR")
    else if (Number(m[1]) !== Number(h[1])) errors.push(`targets contract ${manifest.contract}; this app implements ${hostContract}`)
    else if (Number(m[2]) > Number(h[2])) warnings.push(`targets newer contract ${manifest.contract}; host implements ${hostContract}`)
  }
  for (const key of ["entry", "app"]) {
    if (manifest[key] !== undefined && !(typeof manifest[key] === "string" && /^[A-Za-z0-9_./-]+\.js$/.test(manifest[key]))) errors.push(`bad ${key} "${manifest[key]}"`)
  }
  if (manifest.capabilities !== undefined) {
    if (!Array.isArray(manifest.capabilities)) errors.push("capabilities must be an array")
    else {
      for (const c of manifest.capabilities) if (!CAPABILITIES.has(c)) errors.push(`unknown capability "${c}"`)
      if (new Set(manifest.capabilities).size !== manifest.capabilities.length) errors.push("duplicate capability")
    }
  }
  if (manifest.stores !== undefined) {
    if (!Array.isArray(manifest.stores)) errors.push("stores must be an array of tables")
    else for (const s of manifest.stores) {
      if (typeof s?.name !== "string") errors.push("a store needs a name")
      if (s?.scope !== undefined && s.scope !== "global" && s.scope !== "session") errors.push(`bad store scope "${s.scope}"`)
      for (const k of Object.keys(s || {})) if (k !== "name" && k !== "scope") errors.push(`unknown store key "${k}"`)
    }
  }
  return { errors, warnings }
}

// ---------------------------------------------------------------------------------------------------------
// Signals, editors, stores

function createSignal(onFire) {
  const listeners = new Set()
  let version = 0
  const connect = (callback, once) => {
    const entry = { callback, once }
    listeners.add(entry)
    return {
      get Connected() { return listeners.has(entry) },
      Disconnect() { listeners.delete(entry) },
    }
  }
  return {
    Connect: (callback) => connect(callback, false),
    Once: (callback) => connect(callback, true),
    Wait: () => new Promise((resolve) => connect((...args) => resolve(args.length <= 1 ? args[0] : args), true)),
    Fire(...args) {
      version++
      for (const entry of [...listeners]) {
        if (entry.once) listeners.delete(entry)
        entry.callback(...args)
      }
      if (onFire) onFire()
    },
    Version: () => version,
    get listenerCount() { return listeners.size },
  }
}

function createEditor(initial = "") {
  let text = String(initial)
  let version = 0
  let focused = false
  let selection = { start: Buffer.byteLength(text), stop: Buffer.byteLength(text) }
  const undo = []
  const redo = []
  const Changed = createSignal()
  const Submitted = createSignal()
  const FocusChanged = createSignal()
  const KeyPressed = createSignal()
  const set = (next, record) => {
    if (record) { undo.push(text); redo.length = 0 }
    text = next
    version++
    Changed.Fire(text)
  }
  return {
    Text: () => text,
    SetText(next) { set(String(next), true) },
    Version: () => version,
    Focus() { if (!focused) { focused = true; version++; FocusChanged.Fire(true) } },
    Blur() { if (focused) { focused = false; version++; FocusChanged.Fire(false) } },
    SelectAll() { selection = { start: 0, stop: Buffer.byteLength(text) }; version++ },
    Focused: () => focused,
    Selection: () => ({ ...selection }),
    SetSelection(start, stop) { selection = { start, stop }; version++ },
    Insert(chunk) { set(text + String(chunk), true) },
    Undo() { if (undo.length) { redo.push(text); set(undo.pop(), false) } },
    Redo() { if (redo.length) { undo.push(text); set(redo.pop(), false) } },
    Changed, Submitted, FocusChanged, KeyPressed,
    // Test helpers (not part of the contract):
    __submit() { Submitted.Fire(text) },
    __key(key) { KeyPressed.Fire(key) },
  }
}

function plainData(value, where) {
  if (value === null || value === undefined) return
  const t = typeof value
  if (t === "boolean" || t === "string") return
  if (t === "number") { if (!Number.isFinite(value)) throw new Error(`${where}: non-finite number`); return }
  if (Array.isArray(value)) { value.forEach((v, i) => plainData(v, `${where}[${i}]`)); return }
  if (t === "object") {
    const proto = Object.getPrototypeOf(value)
    if (proto !== null && Object.getPrototypeOf(proto) !== null) throw new Error(`${where}: not a plain object`)
    for (const [k, v] of Object.entries(value)) plainData(v, `${where}.${k}`)
    return
  }
  throw new Error(`${where}: ${t} is not plain data`)
}

// Plugin code runs in its own V8 context, so its arrays and objects have that context's prototypes and fail
// deepStrictEqual against the test's literals. Data leaving the sandbox is copied into this realm: arrays and plain
// objects (of any realm) deeply, functions and other objects as they are.
function toHost(value, seen = new Map()) {
  if (value === null || typeof value !== "object") return value
  if (seen.has(value)) return seen.get(value)
  if (Array.isArray(value)) {
    const out = []
    seen.set(value, out)
    for (const item of value) out.push(toHost(item, seen))
    return out
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== null && Object.getPrototypeOf(proto) !== null) return value
  const out = {}
  seen.set(value, out)
  for (const [k, v] of Object.entries(value)) out[k] = toHost(v, seen)
  return out
}

// Wraps a service object a test passes in, so its methods receive host-realm arguments.
function hostArgs(service) {
  if (!service || typeof service !== "object") return service
  return new Proxy(service, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      return typeof value === "function" ? (...args) => value.apply(target, args.map((a) => toHost(a))) : value
    },
  })
}

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

function createStoreService(initial = {}) {
  const values = new Map()
  const sessions = new Map()
  const memory = new Map()
  const saved = { ...clone(initial) }
  const valueOf = (map, name, def, seeded) => {
    if (!map.has(name)) {
      let current = seeded && Object.prototype.hasOwnProperty.call(saved, name) ? clone(saved[name]) : clone(def)
      let version = 0
      const Changed = createSignal()
      map.set(name, {
        Get: () => clone(current),
        Set(next) {
          plainData(next, `Store "${name}"`)
          if (same(next, current)) return
          current = clone(next)
          if (seeded) saved[name] = clone(next)
          version++
          Changed.Fire(clone(next))
        },
        Version: () => version,
        Changed,
      })
    }
    return map.get(name)
  }
  return {
    Value: (name, def) => valueOf(values, name, def, true),
    Memory: (name, initialValue) => valueOf(memory, name, initialValue, false),
    SessionValue(name, def) {
      if (!sessions.has(name)) {
        const per = new Map()
        let version = 0
        const Changed = createSignal()
        sessions.set(name, {
          Get: (sessionId) => clone(per.has(sessionId) ? per.get(sessionId) : def),
          Set(sessionId, next) {
            plainData(next, `Store "${name}"[${sessionId}]`)
            if (per.has(sessionId) && same(per.get(sessionId), next)) return
            per.set(sessionId, clone(next))
            version++
            Changed.Fire(sessionId, clone(next))
          },
          Version: () => version,
          Changed,
        })
      }
      return sessions.get(name)
    },
    // Test helper: what Store.Value would have written to disk.
    __saved: () => clone(saved),
  }
}

// A callable, property-chaining fake that records every call. Methods ending in Async resolve to undefined.
function recordingFake(name, calls) {
  const make = (pathName) => new Proxy(function fake() {}, {
    get(_target, prop) {
      if (prop === "then" || typeof prop === "symbol") return undefined
      return make(`${pathName}.${String(prop)}`)
    },
    apply(_target, _this, args) {
      calls.push({ service: name, path: pathName, args: toHost(args) })
      return /Async$/.test(pathName) ? Promise.resolve(undefined) : undefined
    },
  })
  return make(name)
}

// ---------------------------------------------------------------------------------------------------------
// ui.* trees

function node(type, props, children) {
  const p = props && typeof props === "object" ? toHost({ ...props }) : {}
  const kids = []
  const add = (c) => {
    if (c === null || c === undefined || c === false || c === true) return
    if (Array.isArray(c)) { c.forEach(add); return }
    if (c && c.type === "fragment") { add(c.children); return }
    kids.push(c)
  }
  add(children)
  return { type, key: p.key === undefined ? undefined : String(p.key), props: p, children: kids }
}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v) && v.type === undefined

function fillPlaceholders(content, args) {
  return String(content).replace(/\{(\d+)\}/g, (all, n) => (args[n - 1] === undefined ? all : String(args[n - 1])))
}

function createUi() {
  const lib = {}
  const ctor = (name) => (...args) => {
    if (UI_CONTAINERS.has(name)) {
      let [props, maybeProps, maybeChildren] = args
      if (UI_STYLED_CONTAINERS.has(name) && isPlainObject(maybeProps)) return node(name, { ...props, ...maybeProps }, maybeChildren)
      return node(name, props, maybeProps)
    }
    if (UI_FALLBACK.has(name)) {
      const [a, b, c] = args
      if (isPlainObject(b)) return node(name, { ...a, ...b }, c)
      return node(name, a, b)
    }
    if (UI_PROPS_ONLY.has(name)) return node(name, args[0], undefined)
    switch (name) {
      case "text":
      case "shimmer": {
        const [content, a, b, ...rest] = args
        if (isPlainObject(a) && isPlainObject(b)) return node(name, { ...a, ...b }, [fillPlaceholders(content, rest)])
        const extra = b === undefined ? rest : [b, ...rest]
        return node(name, a, [fillPlaceholders(content, extra)])
      }
      case "rich": {
        const [items, a, b] = args
        return node("rich", { ...(a || {}), ...(b || {}), items })
      }
      case "icon": {
        const [iconName, a, b] = args
        return node("icon", { ...(a || {}), ...(b || {}), name: iconName })
      }
      case "settingsRow": return node("settingsRow", args[0], args[1] === undefined ? [] : [args[1]])
      case "settingsList": return node("settingsList", args[0], args[1])
    }
    throw new Error(`ui.${name} is not in contract ${CONTRACT}`)
  }
  for (const name of [...UI_CONTAINERS, ...UI_FALLBACK, ...UI_PROPS_ONLY, ...UI_SPECIAL]) lib[name] = ctor(name)
  lib.hex = (color) => {
    if (!/^#([0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(color)) throw new Error(`ui.hex: bad color ${color}`)
    return color
  }
  lib.each = (items, key, version, build) => items.map((item, index) => {
    const built = build(item, index)
    const k = typeof key === "function" ? key(item, index) : item?.[key]
    if (built && typeof built === "object") built.key = String(k)
    return built
  })
  lib.Fragment = Symbol.for("__rune_frag")
  lib.h = (tag, props, ...children) => {
    if (tag === lib.Fragment) return node("fragment", {}, children)
    if (typeof tag === "function") return tag({ ...(props || {}), children: children.length <= 1 ? children[0] : children })
    if (typeof tag !== "string" || typeof lib[tag] !== "function" || tag === "hex" || tag === "each" || tag === "h") {
      throw new Error(`<${String(tag)}> is not a contract ${CONTRACT} element`)
    }
    if (tag === "text" || tag === "shimmer") return lib[tag](children.flat().join(""), props || {})
    if (tag === "icon") return lib.icon(children.flat().join(""), props || {})
    if (tag === "settingsRow") return node("settingsRow", props, children)
    if (tag === "settingsList") return node("settingsList", props, children)
    if (UI_CONTAINERS.has(tag) || UI_FALLBACK.has(tag)) return node(tag, props, children)
    return lib[tag](props || {})
  }
  return new Proxy(lib, {
    get(target, prop) {
      if (typeof prop === "symbol" || prop in target) return target[prop]
      throw new Error(`ui.${String(prop)} is not in contract ${CONTRACT}`)
    },
  })
}

// Tree helpers for assertions.
function walk(tree, visit) {
  const list = Array.isArray(tree) ? tree : [tree]
  for (const n of list) {
    if (!n || typeof n !== "object") continue
    visit(n)
    walk(n.children || [], visit)
    for (const v of Object.values(n.props || {})) if (v && typeof v === "object" && (v.type || Array.isArray(v))) walk(v, visit)
  }
}
function findAll(tree, predicate) { const out = []; walk(tree, (n) => { if (predicate(n)) out.push(n) }); return out }
function findByKey(tree, key) { return findAll(tree, (n) => n.key === String(key))[0] }
function findByType(tree, type) { return findAll(tree, (n) => n.type === type) }
function textOf(tree) {
  const parts = []
  const visit = (n) => {
    if (n === null || n === undefined || n === false) return
    if (typeof n === "string" || typeof n === "number") { parts.push(String(n)); return }
    if (Array.isArray(n)) { n.forEach(visit); return }
    if (typeof n !== "object") return
    for (const k of ["label", "title", "text", "content", "placeholder", "description"]) {
      if (typeof n.props?.[k] === "string") parts.push(n.props[k])
    }
    visit(n.children)
  }
  visit(tree)
  return parts.join(" ").replace(/\s+/g, " ").trim()
}
// Calls a node's handler prop (onPress by default) with a UiEvent, as the host would.
function fire(target, prop = "onPress", event = {}) {
  if (!target) throw new Error("fire: no such node")
  const handler = target.props?.[prop]
  if (typeof handler !== "function") throw new Error(`fire: ${target.type}${target.key ? `#${target.key}` : ""} has no ${prop}`)
  const kind = event.kind || { onPress: "press", onChange: "change", onSubmit: "submit", onSelect: "select", onHover: "hover" }[prop] || "press"
  return handler({ kind, key: target.key, ...event })
}

// ---------------------------------------------------------------------------------------------------------
// Library level

// Built-ins added after ES2019. The engine level of the real host is not documented, so `createHost({ library:
// "es2019" })` deletes these from the plugin's sandbox: a plugin that calls one throws in the test as it would on an
// ES2019 engine. Syntax is a separate question (a syntax error fails to load either way). Default: keep everything.
const POST_ES2019_BUILTINS = Object.freeze({
  globals: [
    "globalThis", "AggregateError", "WeakRef", "FinalizationRegistry", "Iterator",
    "BigInt", "BigInt64Array", "BigUint64Array", "DisposableStack", "AsyncDisposableStack", "SuppressedError",
  ],
  statics: {
    Promise: ["allSettled", "any", "withResolvers", "try"],
    Object: ["hasOwn", "groupBy"],
    Map: ["groupBy"],
    Array: ["fromAsync"],
    RegExp: ["escape"],
    Atomics: ["waitAsync"],
    // ECMA-402 constructors and functions added after the 2019 edition.
    Intl: ["DisplayNames", "ListFormat", "Locale", "RelativeTimeFormat", "Segmenter", "DurationFormat", "supportedValuesOf"],
  },
  prototypes: {
    Array: ["at", "findLast", "findLastIndex", "toSorted", "toReversed", "toSpliced", "with"],
    String: ["at", "matchAll", "replaceAll", "isWellFormed", "toWellFormed"],
    Set: ["union", "intersection", "difference", "symmetricDifference", "isSubsetOf", "isSupersetOf", "isDisjointFrom"],
    ArrayBuffer: ["resize", "transfer", "transferToFixedLength"],
    SharedArrayBuffer: ["grow"],
  },
  typedArray: ["at", "findLast", "findLastIndex", "toSorted", "toReversed", "with"],
  iterator: ["map", "filter", "take", "drop", "flatMap", "reduce", "toArray", "forEach", "some", "every", "find"],
})

// Runs inside the sandbox, where `this` is its global object. Written in ES5 so it runs at any level.
const STRIP_SOURCE = `(function (list) {
  var g = this
  list.globals.forEach(function (name) { delete g[name] })
  Object.keys(list.statics).forEach(function (owner) {
    list.statics[owner].forEach(function (name) { if (g[owner]) delete g[owner][name] })
  })
  Object.keys(list.prototypes).forEach(function (owner) {
    list.prototypes[owner].forEach(function (name) { if (g[owner]) delete g[owner].prototype[name] })
  })
  var typed = Object.getPrototypeOf(g.Int8Array.prototype)
  list.typedArray.forEach(function (name) { delete typed[name] })
  var iterator = Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()))
  list.iterator.forEach(function (name) { delete iterator[name] })
})`

/** Removes the built-ins newer than `level` from a vm context. `"latest"` (or nothing) keeps them all. */
function stripLibrary(context, level) {
  if (level === undefined || level === "latest") return
  if (level !== "es2019") throw new Error(`library level "${level}" is not supported (use "es2019" or "latest")`)
  vm.runInContext(`${STRIP_SOURCE}.call(this, ${JSON.stringify(POST_ES2019_BUILTINS)})`, context)
}

// ---------------------------------------------------------------------------------------------------------
// The host

function createTask(abort, report) {
  const handle = (cancel) => ({ cancel })
  return {
    get signal() { return abort.signal },
    // Runs now, catching synchronous and Promise errors into the plugin console (contract: TaskLibrary.spawn).
    spawn(callback, ...args) {
      try {
        const result = callback(...args)
        if (result && typeof result.then === "function") result.then(undefined, report)
      } catch (error) { report(error) }
      return handle(() => {})
    },
    defer(callback, ...args) { let live = true; queueMicrotask(() => { if (live) callback(...args) }); return handle(() => { live = false }) },
    delay(seconds, callback, ...args) { const id = setTimeout(callback, Math.max(0, seconds) * 1000, ...args); return handle(() => clearTimeout(id)) },
    wait(seconds) { const start = Date.now(); return new Promise((r) => setTimeout(() => r((Date.now() - start) / 1000), Math.max(0, seconds || 0) * 1000)) },
    cancel(h) { h?.cancel?.() },
  }
}

function createHost(options = {}) {
  const root = path.resolve(options.root || process.cwd())
  const manifestFile = path.join(root, "plugin.toml")
  const manifest = parseToml(fs.readFileSync(manifestFile, "utf8"), manifestFile)
  const { errors, warnings } = validateManifest(manifest, options.contract || CONTRACT)
  if (errors.length) throw new Error(`plugin.toml refused: ${errors.join("; ")}`)

  const calls = []
  const contributions = []
  const logs = []
  const toasts = []
  const hotState = []
  const abort = new AbortController()
  const ui = createUi()
  const pluginLib = Object.freeze({
    contract: options.contract || CONTRACT,
    defineWindow: (setup) => ({ __half: "window", setup }),
    defineApp: (setup) => ({ __half: "app", setup }),
  })
  const signalLib = Object.freeze({ new: () => createSignal() })
  const log = (level) => (...a) => logs.push({ level, args: toHost(a) })
  const stdConsole = { log: log("log"), info: log("info"), warn: log("warn"), error: log("error"), debug: log("debug") }
  const sandbox = vm.createContext({
    console: stdConsole,
    task: createTask(abort, (error) => logs.push({ level: "error", args: [String(error?.stack || error)] })),
    setTimeout, clearTimeout, setInterval, clearInterval,
    AbortController, AbortSignal,
  })
  stripLibrary(sandbox, options.library)
  if (Number.isFinite(options.fixedNow)) {
    vm.runInContext(`this.Date = class extends Date {
      constructor(...args) { super(...(args.length ? args : [${options.fixedNow}])) }
      static now() { return ${options.fixedNow} }
    }`, sandbox)
  }
  const provided = options.services || {}
  const serviceCache = new Map()
  const defaults = {
    Store: () => createStoreService(options.store || {}),
    Console: () => ({
      Log: log("log"),
      Warn: log("warn"),
      Error: log("error"),
      Lines: () => logs.map((l) => ({ level: l.level, text: l.args.join(" ") })),
      Clear: () => { logs.length = 0 },
      Eval: () => { throw new Error("Console.Eval is local and beta builds only") },
    }),
    Toast: () => {
      const show = (variant) => (title, description) => { toasts.push({ variant, title, description }); return { Dismiss() {} } }
      return {
        Show: (spec) => { toasts.push(toHost({ ...spec })); return { Dismiss() {} } },
        Info: show("default"), Success: show("success"), Error: show("error"),
      }
    },
  }
  const service = (name, half) => {
    if (half === "app" && WINDOW_ONLY_SERVICES.has(name)) throw new Error(`${name} is a window-half service`)
    if (half === "window" && APP_ONLY_SERVICES.has(name)) throw new Error(`${name} is an app-half service`)
    if (!WINDOW_ONLY_SERVICES.has(name) && !APP_ONLY_SERVICES.has(name) && !SHARED_SERVICES.has(name)) {
      throw new Error(`no service "${name}" in contract ${CONTRACT}`)
    }
    if (!serviceCache.has(name)) {
      const given = provided[name]
      const value = given !== undefined
        ? hostArgs(typeof given === "function" && !given.prototype ? given(host) : given)
        : defaults[name] ? defaults[name]() : recordingFake(name, calls)
      serviceCache.set(name, value)
    }
    return serviceCache.get(name)
  }

  const moduleCache = new Map()
  const resolveLocal = (fromDir, id) => {
    const base = id.startsWith("@self/") ? path.join(root, id.slice(6)) : path.resolve(fromDir, id)
    const rel = path.relative(root, base)
    if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`module "${id}" is outside the plugin folder`)
    for (const candidate of [base, `${base}.js`]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        if (!/\.js$/.test(candidate)) throw new Error(`module "${id}": the stub loads .js files only`)
        return candidate
      }
    }
    throw new Error(`module "${id}" not found in the plugin folder`)
  }
  const load = (file) => {
    if (moduleCache.has(file)) return moduleCache.get(file).exports
    const mod = { exports: {} }
    moduleCache.set(file, mod)
    const requireFn = (id) => {
      if (id === "@opencode/plugin") return pluginLib
      if (id === "@opencode/ui" || id === "@rune/ui") return ui
      if (id === "@rune/signal") return signalLib
      if (id.startsWith("@self/") || id.startsWith("./") || id.startsWith("../")) return load(resolveLocal(path.dirname(file), id))
      throw new Error(`Psychoscript has no module "${id}" (contract ${CONTRACT} provides @opencode/plugin, @opencode/ui, @rune/ui, @rune/signal, @self/* and ./ files)`)
    }
    const fn = vm.compileFunction(fs.readFileSync(file, "utf8"), ["exports", "require", "module"], {
      filename: file,
      parsingContext: sandbox,
    })
    fn(mod.exports, requireFn, mod)
    return mod.exports
  }

  const contribute = (kind, spec, half) => {
    const record = {
      kind, half, spec: toHost(spec), withdrawn: false, refreshes: 0,
      Withdraw() { record.withdrawn = true },
      Refresh() { record.refreshes++ },
    }
    if (kind === "AddServerSource") {
      record.entries = []
      record.ready = false
      record.SetEntries = (entries, ready) => { record.entries = clone(entries); record.ready = !!ready }
    }
    contributions.push(record)
    return record
  }
  const makeContext = (half) => {
    const Disposing = createSignal()
    const ctx = {
      id: manifest.id,
      half,
      contract: pluginLib.contract,
      options: Object.freeze({ ...(options.options || {}) }),
      CreateSignal: () => createSignal(),
      BindHotState: (save, loadState) => { hotState.push({ half, save, load: loadState }) },
      GetService: (name) => service(name, half),
      Disposing,
    }
    ctx.services = new Proxy({}, { get: (_t, name) => (typeof name === "string" ? service(name, half) : undefined) })
    if (half === "window") {
      ctx.CreateEditor = (initial) => createEditor(initial)
      ctx.FocusChanged = createSignal()
    }
    for (const kind of half === "window" ? WINDOW_ADDS : APP_ADDS) ctx[kind] = (spec) => contribute(kind, spec, half)
    return ctx
  }

  const halves = {}
  const start = async (half) => {
    const entry = half === "window" ? manifest.entry || "init.js" : manifest.app
    if (!entry) throw new Error("plugin.toml declares no app half")
    const exported = load(resolveLocal(root, `./${entry}`))
    if (!exported || exported.__half !== half) {
      throw new Error(`${entry} must export plugin.define${half === "window" ? "Window" : "App"}(...) as module.exports`)
    }
    const ctx = makeContext(half)
    halves[half] = ctx
    await exported.setup(ctx)
    return ctx
  }

  const view = {
    dark: !!options.dark,
    reducedMotion: !!options.reducedMotion,
    memos: [],
    Memo(key, version, build) { this.memos.push({ key, version }); return build() ?? null },
    Handler: (callback) => callback,
  }

  const host = {
    root, manifest, warnings, calls, contributions, logs, toasts, hotState, ui, view,
    service: (name, half = "window") => service(name, half),
    startWindow: () => start("window"),
    startApp: () => start("app"),
    get window() { return halves.window },
    get app() { return halves.app },
    contributionsOf: (kind) => contributions.filter((c) => c.kind === kind && !c.withdrawn),
    find(kind, id) {
      return contributions.find((c) => c.kind === kind && !c.withdrawn && (c.spec?.id === id || c.spec?.slot === id || c.spec?.title === id))
    },
    render(contribution, ...args) {
      const fn = contribution?.spec?.render
      if (typeof fn !== "function") throw new Error(`${contribution?.kind} has no render`)
      view.memos = []
      return fn(view, ...args)
    },
    dispose(reason = "reload") {
      for (const half of ["window", "app"]) halves[half]?.Disposing.Fire(reason)
      abort.abort(reason)
      for (const c of contributions) c.withdrawn = true
    },
  }
  return host
}

module.exports = {
  CONTRACT,
  POST_ES2019_BUILTINS,
  stripLibrary,
  createHost,
  parseToml,
  validateManifest,
  createSignal,
  createEditor,
  createStoreService,
  walk,
  findAll,
  findByKey,
  findByType,
  textOf,
  fire,
}
