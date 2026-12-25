---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"start-session-effort-and-defaults","title":"Start session reads the server's defaults and offers model effort levels","tags":["kanban","sessions","dialog","model","variant"],"kind":"decision","updated":"2026-12-09","verified":"2026-12-09","sources":["src/ui/session-link.tsx","tests/gui_smoke.test.mjs"],"claims":[{"id":"start-session-real-defaults","type":"decision","evidence":["src/ui/session-link.tsx","tests/gui_smoke.test.mjs"]},{"id":"start-session-effort-variant","type":"decision","evidence":["src/ui/session-link.tsx","tests/gui_smoke.test.mjs"]}]}
---

# Start session reads the server's defaults and offers model effort levels

- The last configured eligible agent wins; otherwise use the host's default-first agent list.
  Use the selected agent's model only if it is available in the chat catalog. Otherwise use the
  location-scoped `model.default`, or the configured base model when that endpoint gives no answer.
- The catalog default selects a base model only. Inherited effort comes from an available agent model,
  not the top-level config. Show **Host default** if no reliable name is exposed.
- Untouched defaults send neither `agent` nor `model`, even when lookups finish out of order.
  Keep explicit model picks when the agent changes. The effort control lists the chosen model's
  variants, sends intentional choices as `model.variant` and resets when the target or model changes.
- A searchable model picker answer from an earlier target load is ignored.

Evidence: owner request on card `mxflfa3p-6-ktb13q`; `tests/gui_smoke.test.mjs` exercises exact create
payloads, lookup order, the location endpoint, unavailable models, inherited effort and target changes.
