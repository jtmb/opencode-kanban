import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
const require = createRequire(import.meta.url)
const { createHost, findByKey, fire, textOf } = require("./psychoscript-host.cjs")
const gui = fileURLToPath(new URL("../gui", import.meta.url))
const core = require("../gui/lib/core.js")
const settle = async () => { for (let n = 0; n < 12; n++) await new Promise(r => setImmediate(r)) }

for (const theme of ["light", "dark"]) for (const width of [310, 760]) {
  test(`Hooks: load, retry, empty, restore, toggle, create, edit and history ${theme} ${width}`, async () => {
    let offline = true
    const calls = []
    const hooks = []
    let defaults = true
    const host = createHost({ root: gui, library: "es2019", theme, services: {
      Sessions: { Routed: () => ({ id: "ses_demo" }) }, Dialog: { ConfirmAsync: async () => true },
      Menu: { OpenAsync: async (spec) => (spec.label === "More" ? more.id : null) }, System: {}, Workspace: {},
      Server: { OnEvent() { return () => {} }, async RpcAsync(_, method, input) {
        const answer = output => ({ ok: true, status: 200, json: { output } })
        if (method === "read") return answer({ projectID: "one", doc: JSON.stringify(core.createCard(core.emptyBoard(),
          { title: "Sample" }, { id: () => "demo", now: () => "2026-12-20T12:00:00Z", actor: "Tester" }).board), version: 1 })
        if (method !== "hooks" || offline) return { ok: false, status: 500, json: { message: "Service offline" } }
        assert.equal(input.sessionID, "ses_demo")
        const op = JSON.parse(input.request)
        calls.push(op)
        if (op.kind === "test") return answer({ result: JSON.stringify({ preview: { execution: "blocked",
          blockedActions: ["move"], runtimeChecks: ["kanban.run-agent"], missingGrants: [] } }) })
        if (op.kind === "restore") hooks.push({ id: "review-gate", enabled: true, trigger: { type: "card.moved", to: "review" },
          conditions: [], actions: [{ type: "starter", agent: "Reviewer" }] })
        if (op.kind === "enable") hooks[0].enabled = op.enabled
        if (op.kind === "runner") hooks.find(h => h.id === op.hookID).actions.forEach(a => { a.runner = op.value })
          if (op.kind === "defaults") { defaults = op.enabled; return answer({ result: JSON.stringify({ hooks, defaults, revision: 0, runs: [] }) }) }
        if (op.kind === "save") hooks[1] = { ...op.hook, id: "custom" }
        return answer({ result: JSON.stringify({ hooks, defaults, runners: true, gates: { "delivery-check": true, "reviewer-approval": false }, revision: calls.length, runs: hooks.length ?
          [{ hookId: "review-gate", status: "success", cardId: "demo", event: "card.moved",
            started: "2026-12-20T12:00:00Z", durationMs: 73, sessionID: "ses_review", tokens: 123 }] : [] }) })
      } },
    } })
    try {
      await host.startWindow()
      const panel = host.find("AddPanel", "main")
      const draw = () => host.render(panel, { sessionId: "ses_demo", directory: "/example", placement: "side", active: true, width, height: 800 })
      const node = key => findByKey(draw(), key)
      const press = async key => { await fire(node(key)); await settle() }
      draw(); await settle()
      // Hooks is in the header's More menu at every width (owner, 2026-12-22).
      await pickMore(draw(), "hooks"); await settle()
      assert.match(textOf(draw()), /Service offline/)
      offline = false
      await press("hook-retry")
      assert.ok(node("restore-hooks"))
      assert.match(textOf(draw()), /No hooks on this board\. Add default hooks starts a Reviewer when a card enters Review, and creates a maintenance card for docs and memory when needed\./)
      assert.match(textOf(draw()), /Turns on Review gate and Docs and memory maintenance for every board/)
      assert.equal(node("defaults-switch").props.checked, true)
      node("defaults-switch").props.onChange({ checked: false }); await settle()
      assert.deepEqual([calls.at(-1).kind, calls.at(-1).enabled, node("defaults-switch").props.checked], ["defaults", false, false])
      calls.pop()
      await press("restore-hooks")
      hooks.push({ id: "docs", enabled: true, trigger: { type: "card.done" }, conditions: [], actions: [{ type: "starter", agent: "Docs" }] })
      await press("restore-hooks"); calls.pop(); hooks.splice(1); hooks.push({ id: "docs", enabled: true, trigger: { type: "card.done" }, conditions: [], actions: [{ type: "starter", agent: "Docs" }] })
      hooks.push({ id: "tidy", enabled: true, trigger: { type: "card.done" }, conditions: [], actions: [{ type: "starter", agent: "Tidy" }] })
      // Main agent is the default for Docs and Memories.
      assert.equal(node("runner:docs").props.value, "main")
      node("runner:docs").props.onChange({ value: "subagent" }); await settle()
      assert.match(textOf(draw()), /Run Docs/); calls.pop()
      node("runner:docs").props.onChange({ value: "main" }); await settle()
      assert.deepEqual([calls.at(-1).kind, calls.at(-1).hookID, calls.at(-1).value, node("runner:docs").props.value], ["runner", "docs", "main", "main"])
      // The Reviewer is never work for the main agent.
      assert.equal(node("runner:review-gate"), undefined)
      assert.match(textOf(draw()), /Main agent does Docs/)
      assert.match(textOf(draw()), /Run Reviewer/)
      // Maintenance opens a card; no agent does it, so there is nothing to choose.
      assert.match(textOf(draw()), /Docs and memory maintenance/)
      assert.match(textOf(draw()), /Create a maintenance card when an epic is completed/)
      assert.doesNotMatch(textOf(draw()), /tidy/i)
      // Both defaults are there, so nothing is offered to restore, although the retired hooks are absent.
      assert.equal(node("restore-hooks"), undefined)
      // The board's own gates are listed where they act, without any control.
      assert.match(textOf(node("stage:review")), /Delivery check\s*Always on[\s\S]*Review gate/)
      assert.match(textOf(node("stage:done")), /Delivery check\s*Always on[\s\S]*Reviewer approval\s*Off[\s\S]*Review gate is off, removed or not allowed to run/)
      for (const id of ["delivery-check", "reviewer-approval"]) for (const key of ["toggle", "delete", "test"]) assert.equal(node(`${key}:${id}`), undefined)
      assert.equal(node("runner:tidy"), undefined)
      calls.pop(); hooks.splice(1)
      assert.match(textOf(draw()), /Reviewer/)
      assert.match(textOf(draw()), /Success/)
      assert.doesNotMatch(textOf(draw()), /T12:00:00Z/)
      for (const detail of ["73 ms", "ses_review", "123 tokens", "Card moved · Sample"]) assert.ok(textOf(draw()).includes(detail), detail)
      await press("toggle:review-gate")
      assert.equal(hooks[0].enabled, false)
      await press("new-hook")
      node("hook-name").props.editor.SetText("Welcome")
      node("action-value:0").props.editor.SetText("Hello")
      await press("save-hook")
      assert.equal(hooks[1].name, "Welcome")
      await press("edit:custom")
      node("hook-name").props.editor.SetText("Greeting")
      await press("test-hook")
      assert.deepEqual(calls.at(-1), { kind: "test", revision: 4, hookID: "custom", cardID: "demo" })
      assert.match(textOf(draw()), /Blocked: Move/)
      assert.match(textOf(draw()), /Unchecked: kanban.run-agent/)
      assert.equal(node("hook-name").props.editor.Text(), "Greeting")
      await press("save-hook")
      assert.equal(hooks[1].name, "Greeting")
      assert.equal(calls.at(-1).hookID, "custom")
      await press("edit:custom")
      node("choose").props.onChange({ value: "run-agent" })
      node("agent:0").props.editor.SetText("Inspector")
      node("target:0").props.onChange({ value: "linked" })
      node("action-value:0").props.editor.SetText("Inspect {{card.id}}")
      await press("save-hook")
      await press("edit:custom")
      assert.equal(node("agent:0").props.editor.Text(), "Inspector")
      assert.equal(node("target:0").props.value, "linked")
      assert.equal(node("action-value:0").props.editor.Text(), "Inspect {{card.id}}")
      // A hook somebody adds has the same choice, in its editor and on its row.
      node("runner:0").props.onChange({ value: "main" })
      assert.equal(node("agent:0"), undefined)
      await press("save-hook")
      assert.deepEqual(calls.at(-1).hook.actions[0], { type: "run-agent", prompt: "Inspect {{card.id}}", agent: "Inspector", target: "linked", runner: "main" })
      assert.match(textOf(draw()), /Main agent follows the prompt/)
      node("runner:custom").props.onChange({ value: "subagent" }); await settle()
      assert.deepEqual([calls.at(-1).kind, calls.at(-1).hookID, calls.at(-1).value], ["runner", "custom", "subagent"])
      // Switching back with no agent named opens the editor to ask for one.
      Object.assign(hooks[1].actions[0], { agent: "", runner: "main" })
      await press("toggle:review-gate")
      const before = calls.length
      node("runner:custom").props.onChange({ value: "subagent" }); await settle()
      assert.equal(calls.length, before)
      assert.equal(node("agent:0").props.editor.Text(), "")
    } finally { host.dispose() }
  })
}/** Picks one entry of the header's More menu (Find card, Hooks, Board settings). */
const more = { id: null }
async function pickMore(tree, id) {
  more.id = id
  fire(findByKey(tree, "more"))
  await new Promise((resolve) => setImmediate(resolve))
}


