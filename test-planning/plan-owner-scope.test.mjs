// The Plan appendix must send startup reads to the
// task's verified component owner, never to the enclosing checkout, the global
// config root or a sibling component, and never by guessing from the persisted
// location alone. These are prompt-contract assertions on the served text, not
// a model-following proof.

import assert from "node:assert/strict"
import { test } from "node:test"

import { BUILD_APPENDIX, BUILD_MARKER, PLAN_APPENDIX, PLAN_MARKER } from "../src/planning/prompt.ts"

const plan = PLAN_APPENDIX.replace(/\s+/g, " ")

test("containment: the owner is the nearest component that contains the path", () => {
  assert.match(plan, /verified component owner/i)
  assert.match(plan, /start from the session's persisted host location/i)
  assert.match(plan, /resolve the owning component by documented containment/i)
  assert.match(plan, /nearest component that contains that path/i)
  // The nested case: a directory inside another component belongs to the ancestor.
  assert.match(plan, /an ancestor or nested component directory/i)
  assert.match(plan, /canonical component a linked worktree belongs to/i)
})

test("local files: the verified owner's own files are read", () => {
  assert.match(plan, /owner's MEMORY\.md/i)
  assert.match(plan, /docs\/memory notes/i)
  assert.match(plan, /HANDOFF\.md/)
  assert.match(plan, /docs\/CURRENT-WORK\.md/)
})

test("missing files: an absent HANDOFF.md or docs/CURRENT-WORK.md is a local gap", () => {
  assert.match(plan, /absent HANDOFF\.md or docs\/CURRENT-WORK\.md is a local gap/i)
  assert.match(plan, /never substitute the enclosing checkout's, the global config root's or a sibling component's task state/i)
})

test("standalone root: root-owned work uses the repository's own files", () => {
  assert.match(plan, /standalone or root-owned work uses the repository's own files at its root/i)
})

test("routed session: a verified component path wins over the session's checkout", () => {
  assert.match(plan, /explicitly routed with a verified component path from a Git-root session/i)
  assert.match(plan, /use that component, never the session's checkout/i)
})

test("no verified owner: skip scope-dependent reads and report the gap", () => {
  assert.match(plan, /if no owner can be verified, skip scope-dependent reads and report the gap rather than guess/i)
})

test("optional integration absent: no plugin dependency and no invented scope", () => {
  assert.match(plan, /reuse a trustworthy owner context when one is available/i)
  assert.match(plan, /never require another plugin/i)
  assert.match(plan, /never invent a scope you cannot verify/i)
  assert.equal(/project-memory/i.test(plan), false, "the Plan appendix must not name a specific memory plugin")
})

test("regression: the disproved claims and ambiguous wording are gone", () => {
  // The review returned this claim: the persisted location is not always the
  // owner (a nested adapter's component root is its owning parent).
  assert.equal(/persisted location is its component root/i.test(plan), false)
  assert.equal(/working repository/i.test(plan), false)
  assert.equal(/its handoff, existing plans/i.test(plan), false)
})

test("unchanged contract: goal line, plan file and Build delivery gate survive", () => {
  assert.ok(PLAN_APPENDIX.startsWith(PLAN_MARKER))
  assert.ok(BUILD_APPENDIX.startsWith(BUILD_MARKER))
  assert.match(plan, /fenced `text` block containing exactly one line that starts with `\/goal `/)
  assert.match(plan, /put the plan's absolute path on the card that owns the work/)
  assert.match(plan, /Do not set the goal yourself and do not wait for the user to request the line/)
  assert.match(plan, /plan file where you are permitted to write/)
  assert.match(BUILD_APPENDIX, /\*\*Delivery gate\.\*\*/)
  assert.match(BUILD_APPENDIX, /never executes a command/i)
})
