// OpenCode 2.6 migration, plan item K5: the board panel's error screen in the Psychoscript GUI (panel.tsx 426-471 and
// 671-693): Diagnose (the server's read-only report in an alert), Export raw JSON (downloads folder, else the
// clipboard) and Start an empty board (a destructive confirmation bound to the board on screen). Loads gui/ through
// the vendored host stub at the ES2019 library level with a fake server holding an unreadable stored document.
// Synthetic data only. Run: node --test tests/gui_error_screen.test.mjs   (bun test runs it too)
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)
const { createHost, findByKey, fire, textOf } = require("./psychoscript-host.cjs")
const gui = join(dirname(fileURLToPath(import.meta.url)), "..", "gui")
const core = require(join(gui, "lib", "core.js"))

const settle = async (rounds = 16) => { for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve)) }
const UNREADABLE = "{\"columns\": [ this is not json"

function fakeServer(options) {
  let doc = options.readFails ? null : UNREADABLE
  let version = 1
  const calls = []
  const listeners = []
  const answer = (output) => ({ ok: true, status: 200, json: { output }, text: "" })
  return {
    calls,
    /** Another window saves a new version of the document while a confirmation is open. */
    elsewhere(next) {
      doc = next
      version++
      const saved = version
      Promise.resolve().then(() => { for (const listener of listeners) listener({ data: { projectID: "proj-1", version: saved } }) })
    },
    async RpcAsync(rpcId, method, input) {
      calls.push({ method, input })
      if (method === "read") {
        if (options.readFails) return { ok: false, status: 500, json: { type: "board_error", message: "The board store is locked." }, text: "" }
        return answer({ projectID: "proj-1", doc, version })
      }
      if (method === "diagnose") {
        if (options.diagnoseFails) return { ok: false, status: 400, json: { type: "board_error", message: "This chat is not in the project." }, text: "" }
        return answer({ report: "chat project proj-1 matches the plugin's project" })
      }
      if (method === "mutate" && input.op.change.kind === "reset") {
        doc = core.encodeBoard(core.emptyBoard())
        version++
        return answer({ doc, version })
      }
      return { ok: false, status: 400, json: { message: "no" }, text: "" }
    },
    OnEvent() { return { Connect(listener) { listeners.push(listener); return { Connected: true, Disconnect() {} } } } },
    IsLocal: () => true,
  }
}

async function withError(options, run) {
  const server = fakeServer(options)
  const alerts = []
  const confirms = []
  const saved = []
  const copied = []
  const host = createHost({
    root: gui,
    library: "es2019",
    options: { user: "tester" },
    services: {
      Server: server,
      Dialog: {
        Open() {}, Close() {},
        AlertAsync: async (spec) => { alerts.push(spec) },
        ConfirmAsync: async (spec) => {
          confirms.push(spec)
          if (options.beforeConfirm) await options.beforeConfirm(spec, host)
          return options.confirm ? options.confirm(spec, server) : true
        },
      },
      Menu: { OpenAsync: async () => null },
      System: options.noClipboard ? {} : { CopyText: (text) => copied.push(text) },
      Workspace: options.noDownloads ? {} : {
        SaveDownloadAsync: async (name, content) => { saved.push({ name, content }); return { path: `/downloads/${name}` } },
        PickFileAsync: async () => null,
        ReadFileAsync: async () => ({ error: "unused" }),
      },
      Sessions: { Routed: () => ({ id: "ses_err" }) },
    },
  })
  await host.startWindow()
  const panel = host.find("AddPanel", "main")
  const render = () => host.render(panel, { sessionId: "ses_err", directory: "/work/app", active: true, placement: "side", width: 900, height: 800 })
  render()
  await settle()
  try {
    await run({ host, server, render, alerts, confirms, saved, copied, toast: () => host.toasts.at(-1) })
  } finally {
    host.dispose()
  }
}

test("an unreadable stored board shows Diagnose, Export raw JSON and Start an empty board", () => withError({}, async (p) => {
  const tree = p.render()
  assert.ok(findByKey(tree, "error"), "the error notice")
  assert.equal(findByKey(tree, "diagnose").props.text, "Diagnose")
  assert.equal(findByKey(tree, "export-raw").props.text, "Export raw JSON")
  assert.equal(findByKey(tree, "reset").props.variant, "danger")
}))

test("a read that fails offers Diagnose but nothing to export or reset", () => withError({ readFails: true }, async (p) => {
  const tree = p.render()
  assert.match(textOf(findByKey(tree, "error")), /The board store is locked\./)
  assert.ok(findByKey(tree, "diagnose"))
  assert.equal(findByKey(tree, "export-raw"), undefined)
  assert.equal(findByKey(tree, "reset"), undefined)
}))

test("Diagnose shows the server's report, or why it is unavailable", async () => {
  await withError({}, async (p) => {
    fire(findByKey(p.render(), "diagnose"))
    await settle()
    assert.deepEqual(p.alerts, [{ title: "Kanban diagnostic", body: "chat project proj-1 matches the plugin's project" }])
    assert.deepEqual(p.server.calls.filter((c) => c.method === "diagnose").map((c) => c.input), [{ sessionID: "ses_err" }])
  })
  await withError({ diagnoseFails: true }, async (p) => {
    fire(findByKey(p.render(), "diagnose"))
    await settle()
    assert.deepEqual(p.alerts, [{ title: "Kanban diagnostic", body: "Diagnostic unavailable: board_error: This chat is not in the project." }])
  })
})

test("Export raw JSON saves the document as stored, else copies it, else says it could not", async () => {
  await withError({}, async (p) => {
    fire(findByKey(p.render(), "export-raw"))
    await settle()
    assert.deepEqual(p.saved, [{ name: "kanban-board.json", content: UNREADABLE }])
    assert.equal(p.toast().title, "Board exported")
  })
  await withError({ noDownloads: true }, async (p) => {
    fire(findByKey(p.render(), "export-raw"))
    await settle()
    assert.deepEqual(p.copied, [UNREADABLE])
    assert.equal(p.toast().title, "Copied the raw board")
  })
  await withError({ noDownloads: true, noClipboard: true }, async (p) => {
    fire(findByKey(p.render(), "export-raw"))
    await settle()
    assert.deepEqual(p.toast(), { variant: "error", title: "Could not export the board", description: undefined })
  })
})

test("Start an empty board asks first, then resets; a board changed while asking is not replaced", async () => {
  await withError({}, async (p) => {
    fire(findByKey(p.render(), "reset"))
    await settle()
    assert.deepEqual(p.confirms, [{ title: "Replace the unreadable board?", body: "Export it first: this starts an empty board for app.", confirmLabel: "Replace", destructive: true }])
    assert.deepEqual(p.server.calls.filter((c) => c.method === "mutate").map((c) => c.input.op.change), [{ kind: "reset" }])
    assert.equal(p.toast().title, "Empty board started")
    await settle()
    assert.ok(findByKey(p.render(), "kanban"), "the empty board is shown")
  })
  await withError({ confirm: async (spec, server) => {
    server.elsewhere("{\"columns\": [ still not json, but different")
    await settle()
    return true
  } }, async (p) => {
    fire(findByKey(p.render(), "reset"))
    await settle(30)
    assert.equal(p.server.calls.filter((c) => c.method === "mutate").length, 0, "nothing is replaced")
    assert.deepEqual(p.toast(), { variant: "error", title: "Board was not reset", description: "The board changed while confirmation was open, so nothing was replaced." })
  })
  await withError({ confirm: async () => false }, async (p) => {
    fire(findByKey(p.render(), "reset"))
    await settle()
    assert.equal(p.server.calls.filter((c) => c.method === "mutate").length, 0, "cancelling writes nothing")
  })
})

test("closing the panel while the reset confirmation is open replaces nothing", () => withError({
  beforeConfirm: async (spec, host) => { host.dispose(); await settle(2) },
}, async (p) => {
  fire(findByKey(p.render(), "reset"))
  await settle(20)
  assert.equal(p.confirms.length, 1)
  assert.equal(p.server.calls.filter((c) => c.method === "mutate").length, 0, "a disposed board is never reset")
}))
