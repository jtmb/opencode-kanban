import { expect, test } from "bun:test"
import { OFF_STATUS } from "../sync/status"
import { pageState, type PageInput, type PageState } from "./github-settings-state"

const owner = { owner: true, code: "owner" } as const
const denied = { owner: false, code: "not-sidecar" } as const
const ready = { remotePresent: false, quarantine: 0, writeAccess: "verified" } as const
const base: PageInput = { target: true, busy: false, access: owner, bound: false }
const config = { paused: false }
const paused = { paused: true }

const cases: [string, Partial<PageInput>, PageState][] = [
  ["no project takes priority", { target: false, busy: true, config, preview: ready }, "no-project"],
  ["access check running", { access: undefined, busy: true }, "checking"],
  ["access check failed", { access: undefined, message: "Could not read settings" }, "check-failed"],
  ["viewer is read-only even with a config and binding", { access: denied, config, bound: true }, "read-only"],
  ["owner before testing", {}, "not-configured"],
  ["choose a shared project", { preview: { ...ready, selection: { required: true } } }, "preview-needs-selection"],
  ["quarantined local data", { preview: { ...ready, quarantine: 1 } }, "preview-quarantined"],
  ["cannot seed without verified writes", { preview: { ...ready, writeAccess: "unknown" } }, "preview-seed-unverified"],
  ["ready to seed", { preview: ready }, "preview-ready"],
  ["setup saved but unbound", { config }, "configured-unbound"],
  ["connected", { config, bound: true }, "connected"],
  ["paused", { config: paused, bound: true }, "paused"],
  ["settled without an access record or message", { access: undefined }, "check-failed"],
  ["Desktop IPC unavailable", { access: { owner: false, code: "host-unavailable" }, message: "IPC failed" }, "read-only"],
  ["selection beats quarantine", { preview: { ...ready, selection: { required: true }, quarantine: 2 } }, "preview-needs-selection"],
  ["quarantine beats unverified write access", { preview: { ...ready, quarantine: 2, writeAccess: "unknown" } }, "preview-quarantined"],
  ["saved setup with a fresh preview", { config, preview: ready }, "preview-ready"],
  ["retry deadline does not hide Resume", { config: paused, bound: true, status: { ...OFF_STATUS, nextRetryAt: 1000 } }, "paused"],
  ["an existing remote document can be joined without seed permission", { preview: {
    ...ready, remotePresent: true, selection: { required: true }, writeAccess: "unknown",
  } }, "preview-ready"],
  ["bound config ignores an old preview", { config, bound: true, preview: { ...ready, quarantine: 1 } }, "connected"],
]

for (const [name, input, expected] of cases) test(name, () => {
  expect(pageState({ ...base, ...input })).toBe(expected)
})
