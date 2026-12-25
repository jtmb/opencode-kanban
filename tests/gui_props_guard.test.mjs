// The ui-props guard (tests/ui-props-guard.mjs) is loaded before every test by `bun run verify` (bun test --preload) and
// by `npm run test:gui-props` (node --import). This test proves it is active and refuses what 2.6.4 refuses: if the
// preload is missing, the stub accepts both trees and the test fails.
// Run: bun test --preload ./tests/ui-props-guard.mjs tests/gui_props_guard.test.mjs
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const { findAll } = require("./psychoscript-host.cjs")
const node = (type, props, children = []) => ({ type, key: props.key, props, children })

test("the preloaded guard refuses an unknown prop and a wrongly typed one, and passes a valid tree", () => {
  assert.throws(() => findAll(node("col", { key: "card", keys: ["Enter"] }), () => true), /unknown prop/)
  assert.throws(() => findAll(node("box", { key: "dot", shrink: 0 }), () => true), /shrink: must be a boolean, got number/)
  assert.doesNotThrow(() => findAll(node("frame", { key: "card", direction: "col", keys: ["Enter"], shrink: false }), () => true))
})
