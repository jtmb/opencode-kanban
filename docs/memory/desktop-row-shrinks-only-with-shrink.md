---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"desktop-row-shrinks-only-with-shrink","title":"A Desktop row shrinks a child only with shrink: true, minW 0 is not enough","tags":["kanban","gui","layout"],"kind":"tested-lesson","updated":"2026-12-25","verified":"2026-12-25","sources":["gui/lib/panel.js","gui/lib/toolbar.js","src/ui/responsive.ts","tests/gui_views.test.mjs","tests/board-appearance.mjs","docs/planning/evidence/narrow-header-20261224/review.md"],"origin":"tested-lesson","claims":[{"id":"desktop-row-shrinks-only-with-shrink","type":"tested-lesson","status":"active","evidence":["docs/planning/evidence/narrow-header-20261224/review.md"]}]}
---

# A Desktop row shrinks a child only with shrink: true

- **Symptom (owner, 2026-12-24, card my2hkob4-0-0dz0d0).** In a narrow panel the project and machine name were drawn under the header's icons.
- **Cause.** A box sized by its content keeps its full width with `minW: 0` alone; it needs `shrink: true` as well. The `heading` box above them has `grow: 1` with `minW: 0` and narrowed without it.
- **Fix.** `shrink: true` on `project-menu` and `meta`; under 400 the machine is hover text only; under 340 (`PANEL_TIGHT`) New card is an icon and the tools go under the tabs.
- **Guard.** `tests/board-appearance.mjs` fails any capture whose header or toolbar boxes overlap. Desktop hides the side panel in windows under about 768, so a capture there proves nothing.
