---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"plan-owner-scope","title":"Plan startup reads resolve the owner by containment, not by location alone","tags":["plan","memory","scope","monorepo","skill"],"kind":"decision","updated":"2026-11-28","verified":"2026-11-28","sources":["docs/planning/operations/plan-accountability-history/operations/ws-plan-owner-scope-20261126.md"],"claims":[{"id":"owner-by-containment","type":"decision","status":"active","evidence":["docs/planning/operations/plan-accountability-history/operations/ws-plan-owner-scope-20261126.md"]},{"id":"no-fallback-reads","type":"decision","status":"active","evidence":["docs/planning/operations/plan-accountability-history/operations/ws-plan-owner-scope-20261126.md"]},{"id":"skill-wording-pending","type":"observation","status":"unresolved","evidence":["docs/planning/operations/plan-accountability-history/operations/ws-plan-owner-scope-20261126.md"]}]}
---

# Plan startup reads resolve the owner by containment, not by location alone

The Plan appendix this plugin appends tells the planner where to read task state. The rule as built:

- **Owner by containment.** Start from the session's persisted host location, then resolve the owning
  component by documented containment: the nearest component containing that path, including an ancestor for
  a nested component directory, or the canonical component a linked worktree belongs to. The persisted
  location alone is not the owner â€” `plugins/project-memory/plugins/repository-memory` owns at
  `plugins/project-memory`.
- **Routed work.** A task explicitly routed with a verified component path from a Git-root lane uses that
  component, never the lane's checkout. Standalone or root-owned work uses the repository's own files.
- **No fallback reads.** Read the owner's `MEMORY.md`, `docs/memory` notes, `HANDOFF.md` and
  `docs/CURRENT-WORK.md`. An absent `HANDOFF.md` or `docs/CURRENT-WORK.md` is a local gap to report; the
  guidance never substitutes the enclosing checkout's, the global config root's or a sibling's state.
- **No owner verified.** Skip scope-dependent reads and report the gap rather than guess. Reuse a
  trustworthy owner context when one exists, but never require another plugin and never invent a scope.
- **Standalone skill pending.** `skills/plan-accountability/SKILL.md` step 1 still says "the working
  repository's `MEMORY.md` â€¦ its `HANDOFF.md`"; the exact compatible replacement is recorded in the evidence
  file for that skill's owner. This component does not edit it.
