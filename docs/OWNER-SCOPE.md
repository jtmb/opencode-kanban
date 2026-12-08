# Owner scope: where Plan reads task state

The Plan appendix this plugin appends tells the planner where to read task state.
This page records the rule served by Kanban and its bundled planning skill.

## The rule as served

1. **Start from the session's persisted host location**, then resolve the owning
   component by documented containment: the nearest component that contains that
   path — including an ancestor for a nested component directory, or the
   canonical component a linked worktree belongs to.
2. **Routed work.** A task explicitly routed with a verified component path from
   a Git-root session uses that component, never the session's checkout. Standalone or
   root-owned work uses the repository's own files at its root.
3. **Read the owner's files**: `MEMORY.md`, the relevant `docs/memory` notes,
   `HANDOFF.md` and `docs/CURRENT-WORK.md`, plus existing plans and the current
   instructions.
4. **No fallback reads.** An absent `HANDOFF.md` or `docs/CURRENT-WORK.md` is a
   local gap to report. Never substitute the enclosing checkout's, the global
   config root's or a sibling component's task state.
5. **No verified owner**: skip scope-dependent reads and report the gap rather
   than guess. Reuse a trustworthy owner context when one exists, but never
   require another plugin and never invent a scope.

## Why the earlier wording failed

The first served text said the session's persisted location *is* its component
root. For example, a session in `plugins/example/nested-adapter` may belong to
`plugins/example`, where the handoff lives. A later review also removed the adapter that had tried to imitate the
host's shell permission check, so the guidance only describes reads, never
execution.

The [owner-scope tests](../test-planning/plan-owner-scope.test.mjs) pin this rule.

## The bundled skill follows the same rule

The [bundled skill](../skills/plan-accountability/SKILL.md), "When planning"
step 1, uses the same owner-containment rule:

> Read the task's verified component owner — resolved from the session's
> persisted host location by documented containment (the nearest containing
> component, including a nested component directory or the canonical component
> of a linked worktree), or the explicitly routed, verified component path for a
> Git-root session — and its `MEMORY.md`, `docs/memory/*.md` notes, `HANDOFF.md` /
> `docs/CURRENT-WORK.md`. An absent `HANDOFF.md` or `docs/CURRENT-WORK.md` is a
> local gap, never a reason to substitute the enclosing checkout's or a
> sibling's state; with no verified owner, skip scope-dependent reads and report
> the gap.

Keep repository memory local. A bare `MEMORY.md` entry in global configuration
can load the wrong repository's memory into other projects.
