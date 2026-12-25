---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"desktop-bundle-freshness","title":"Rebuild the generated core after the last board-module edit and compare to committed bytes","tags":["kanban","desktop","release"],"kind":"decision","updated":"2026-12-20","verified":"2026-12-20","sources":["README.md","docs/TESTING.md","package.json","scripts/build-gui-core.mjs","scripts/stamp-build-id.mjs","gui/lib/core.js"],"claims":[{"id":"desktop-bundle-freshness","type":"decision","evidence":["README.md","docs/TESTING.md","package.json","scripts/build-gui-core.mjs","scripts/stamp-build-id.mjs"]}],"origin":"tested-lesson"}
---

# Rebuild the generated core after the last board-module edit and compare to committed bytes

Desktop 2.6 runs `gui/` as it is (the `./gui-experimental` export is `gui/plugin.toml`); the legacy 2.5 `dist/gui-experimental.cjs` Vite/SolidJS bundle was removed in K10 (`docs/TESTING.md`). The generated files committed with sources are `gui/lib/core.js` (compiled from `src/gui-core.ts` by `scripts/build-gui-core.mjs`) and `src/build-id.ts` (stamped by `scripts/stamp-build-id.mjs`). `bun run verify` runs the build-id check before building, rebuilds both, and runs `node scripts/build-gui-core.mjs --check`, so a stale generated file fails.

Build after the last board-module or `src/` edit, commit the generated files with the change, and require `git diff --exit-code HEAD -- gui/lib/core.js src/build-id.ts`. A build that silently replaces a stale file is not proof of the commit; compare the committed bytes with what the build produced.

Evidence: the historical 2.5 defect was a bundle whose Git helper still passed `-z` to `git check-ignore` with path arguments (exit 128) while the source already used `--no-index`; rebuilding produced the working bytes. The same freshness rule now protects the compiled core and build stamp (`docs/TESTING.md`, `README.md`).
