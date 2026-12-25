---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"gui-2-6-4-draw-time-rules","title":"What 2.6.4 refuses at draw time","tags":["kanban","opencode-2.6","gui","psychoscript","testing","lesson"],"kind":"lesson","updated":"2026-12-19","verified":"2026-12-19","origin":"tested-lesson","sources":["bunfig.toml","tests/gui_props_guard.test.mjs","gui/lib/board-view.js","src/dates.ts","tests/ui-props-guard.mjs","tests/gui_prop_types.test.mjs","tests/gui_live_parity.test.mjs","docs/ARCHITECTURE.md"],"claims":[{"id":"unknown-or-mistyped-prop-stops-panel","type":"tested-lesson","status":"active","evidence":["gui/lib/board-view.js","tests/ui-props-guard.mjs","tests/gui_prop_types.test.mjs"]},{"id":"no-locale-data-in-plugin-runtime","type":"tested-lesson","status":"active","evidence":["src/dates.ts","tests/gui_live_parity.test.mjs"]},{"id":"host-stub-is-not-proof-of-drawing","type":"tested-lesson","status":"active","evidence":["tests/ui-props-guard.mjs","docs/ARCHITECTURE.md"]}]}
---

# What OpenCode 2.6.4 refuses at draw time, and the plugin runtime's missing locale data

Tested lesson (card 12.5, live off-screen 2.6.4 captures, 2026-12-19).

- **One bad prop stops the whole panel** (`unknown-or-mistyped-prop-stops-panel`). 2.6.4 draws "Stopped drawing: Error: …" instead of the panel when any node has:
  - an unknown prop: `unknown prop keys` on `ui.col` (in contract 1.22 only `ui.frame` takes `keys` with `onKey`; `ui.field` takes `keys` with `onSubmit`);
  - a wrongly typed one: `shrink must be a boolean, got number` (`shrink: 0`).
  The fix is the contract's shape: `ui.frame({ direction: "col" })` for a focusable card, and `shrink: false`.
- **No locale data** (`no-locale-data-in-plugin-runtime`). `toLocaleDateString("en-US", { month: "short", day: "numeric" })` returns the ISO date (`2026-12-29`) in the plugin runtime. Spell dates out by hand (`src/dates.ts` `monthDay`).
- **The host stub is not proof that a panel draws** (`host-stub-is-not-proof-of-drawing`). The shared stub accepts unknown and wrongly typed props, so 274 passing GUI tests still shipped a panel that would not draw. `bunfig.toml` preloads `tests/ui-props-guard.mjs` for every `bun test` (Node: `--import`), and `tests/gui_props_guard.test.mjs` fails without it. The guard checks each rendered tree against `tests/ui-props.json`, which is generated from the contract's `api.md`. Then confirm with a live off-screen capture.
