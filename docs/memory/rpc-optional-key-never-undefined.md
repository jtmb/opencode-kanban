---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"rpc-optional-key-never-undefined","title":"Kanban RPC replies omit optional keys instead of sending undefined","tags":["kanban","rpc","schema","defect"],"kind":"tested-lesson","updated":"2026-12-24","verified":"2026-12-24","sources":["src/server-board.ts","src/rpc.ts","src/tools.test.ts","tests/live-panel-save.mjs","docs/TESTING.md"],"origin":"tested-lesson","claims":[{"id":"rpc-optional-key-never-undefined","type":"tested-lesson","status":"active","evidence":["tests/live-panel-save.mjs","src/tools.test.ts"]}]}
---

# RPC replies omit optional keys; never send them as undefined

- **Symptom.** Saving a card edit in the board panel showed "Could not save the board: rpc.invalid_output: Expected boolean at [\"legacyImported\"]" on boards that were never legacy-imported. The write itself was stored; only the reply failed.
- **Cause.** The panel branch of `mutate` in `src/server-board.ts` returned `legacyImported: result.legacyImported` (and `latest.legacyImported` after hook dispatch). The schema in `src/rpc.ts` is `S.optionalKey(S.Boolean)`: the key may be absent, but if present it must be a boolean. The host validates the in-process reply object, so a present `undefined` is rejected.
- **Why tests missed it.** `tests/gui_roundtrip.test.ts` and `tests/settings_rpc.test.ts` validate `JSON.parse(JSON.stringify(reply))`, which drops `undefined` keys.
- **Fix.** Spread the key only when true: `...(result.legacyImported && { legacyImported: true })`, matching the non-panel path. Apply the same rule to every `optionalKey` field in RPC replies.
- **Proof.** `bun test src/tools.test.ts -t "never-imported"` validates the raw reply against `KanbanRpc.methods.mutate.output`. `node tests/live-panel-save.mjs` runs a private server and makes a real panel save on a fresh board. Both fail with the old line and pass with the fix.
