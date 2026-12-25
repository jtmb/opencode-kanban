---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"nested-layout-root-seed-guard","title":"A root Seed or registration is refused beside a nested .kanban layout","tags":["kanban","sync","seed","join","nested-layout","migration","github"],"kind":"decision","updated":"2026-12-20","verified":"2026-12-20","sources":["src/sync/nested-layout.ts","src/sync/library.ts","src/sync/layout-remote.ts","src/sync/migration.ts","docs/ARCHITECTURE.md","tests/nested-layout-seed-guard.test.ts"],"origin":"inferred-lesson","review":{"basis":"inferred-lesson","reference":"2026-12-14 documentation pass over the independently accepted nested-layout guard; source review only, no test run claimed","reviewedAt":"2026-12-14"},"claims":[{"id":"join-not-seed","type":"decision","evidence":["src/sync/nested-layout.ts","docs/ARCHITECTURE.md"]},{"id":"exact-reads-authoritative","type":"decision","evidence":["src/sync/nested-layout.ts"]},{"id":"listing-is-cross-check-only","type":"decision","evidence":["src/sync/nested-layout.ts"]},{"id":"wrappers-never-double-prefixed","type":"decision","evidence":["src/sync/nested-layout.ts"]},{"id":"refuse-before-write","type":"decision","evidence":["src/sync/library.ts","src/sync/migration.ts"]}]}
---

# Nested-layout root Seed guard

## Decision

- An ordinary unscoped root connection must never Seed or register a duplicate project when `.kanban/boards/index.json` or `.kanban/board.json` already exists at the same head. The refusal names the publication path or paths and tells the owner to Join the existing project in GitHub Sync settings; nothing is written.
- The two exact-commit marker reads are authoritative. A directory listing is cross-check evidence only: a malformed or truncated listing fails closed, a marker the listing names can never be turned into "absent" by a missing or inconsistent read, and the exact reads run even when the listing looks empty.
- Approved scoped (checkout) and moved wrapper identities are classified and verified first, so they are never double-prefixed as `.kanban/.kanban/...` and their own scope, branch and moved-snapshot guards are not weakened.
- `create`, `migrateLegacy` and the offline queue migration all refuse before any write; the wired layout refuses before `catalog()` can report `absent`.

## Evidence

- `src/sync/nested-layout.ts` (`nestedLayoutPaths`, `listing`, `NestedLayoutError`), `src/sync/layout-remote.ts` (`refuseNestedLayout` from `load`), `src/sync/library.ts` and `src/sync/migration.ts` (`refuseNested`, `migrateLegacyQueue`), `docs/ARCHITECTURE.md`.

## Limits

- Source-backed design; `tests/nested-layout-seed-guard.test.ts` exercises the guard with in-memory fixtures; no live run is claimed.
