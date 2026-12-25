---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"planning-merged-into-kanban","title":"Plan Accountability ships inside Kanban","tags":["planning","delivery-check","skill","owner-decision","migration"],"kind":"decision","updated":"2026-12-17","verified":"2026-12-17","sources":["src/planning/register.ts","skills/plan-accountability/SKILL.md","docs/PLANNING.md","src/planning/legacy-state.ts","src/planning/register.test.ts","docs/planning/operations/plan-accountability-history/operations/ws-plan-owner-scope-20261126.md"],"claims":[{"id":"owner-by-containment","type":"decision"},{"id":"no-fallback-reads","type":"decision"},{"id":"skill-wording-pending","type":"observation"}],"origin":"user-instruction"}
---

# Plan Accountability ships inside Kanban

Details: `docs/PLANNING.md` and `skills/plan-accountability/SKILL.md`.

## Ownership

Kanban owns the Plan and Build instructions, delivery_check, the files-changed reminder, the optional commit block and the plan-accountability skill, and publishes the planning layer with Kanban through its sanitized public repository. `planning: false` keeps the board and disables the whole planning layer.

## Moving the planning tool to a new plugin ID

OpenCode scopes plugin storage by ID, so reusing the same key does not preserve pending edits after an ID change. Use the temporary old-ID exporter and the opt-in Kanban import, keeping the old store intact.

- An old session-wide clear time is not proof that a legacy path was checked. Merge unseen paths; skip only paths covered by a passing check at or after the legacy edit, or already merged from that session row.
- Save merged paths and that row's transfer marker together; a retry rebuilds reminders from current pending paths without reopening paths checked after the merge.
- Regress the unrelated prior pass, reminder write failure and the optional commit guard with separately scoped fake stores; reject transfer paths relative to the working directory.

## Plan startup scope

The Plan appendix tells the planner where to read task state.

- **Owner by containment** (`owner-by-containment`): resolve the owning component from the session's persisted host location by documented containment - the nearest containing component, including an ancestor for a nested component directory, or the canonical component of a linked worktree. The persisted location alone is not the owner.
- **Routed work**: a task routed with a verified component path from a Git-root lane uses that component, never the lane's checkout; standalone work uses the repository's own files.
- **No fallback reads** (`no-fallback-reads`): read the owner's `MEMORY.md`, `docs/memory` notes, `HANDOFF.md` and `docs/CURRENT-WORK.md`. A missing work file is a local gap to report, never a reason to substitute the enclosing checkout's, the global config root's or a sibling's state, and with no verified owner skip scope-dependent reads and report the gap.
- `skill-wording-pending` is resolved: the skill now carries this wording.
