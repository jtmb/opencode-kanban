# Owner scope: where Plan reads task state

The Plan appendix this plugin appends tells the planner where to read task state.
This page records the rule as served, the evidence behind it, and the matching
change the standalone skill still needs.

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
root. The nested case disproves it: `plugins/project-memory/plugins/repository-memory`
keeps its handoff at the owner `plugins/project-memory`, not at the persisted
location. A later review also removed the adapter that had tried to imitate the
host's shell permission check, so the guidance only describes reads, never
execution.

Evidence: `docs/planning/operations/ws-plan-owner-scope-20261126.md`; tests in
`test-planning/plan-owner-scope.test.mjs`.

## The standalone skill still needs this

`skills/plan-accountability/SKILL.md`, "When planning" step 1, still reads:

> Read the working repository's `MEMORY.md` and the relevant `docs/memory/*.md`
> notes, its `HANDOFF.md` / `docs/CURRENT-WORK.md`, …

Compatible replacement, for the skill owner:

> Read the task's verified component owner — resolved from the session's
> persisted host location by documented containment (the nearest containing
> component, including a nested component directory or the canonical component
> of a linked worktree), or the explicitly routed, verified component path for a
> Git-root session — and its `MEMORY.md`, `docs/memory/*.md` notes, `HANDOFF.md` /
> `docs/CURRENT-WORK.md`. An absent `HANDOFF.md` or `docs/CURRENT-WORK.md` is a
> local gap, never a reason to substitute the enclosing checkout's or a
> sibling's state; with no verified owner, skip scope-dependent reads and report
> the gap.

This component does not edit the skill.

## Config note, resolved

Earlier in this workstream `opencode.jsonc` `instructions` carried a bare
`"MEMORY.md"` entry alongside `~/.config/opencode/docs/RULES.md`; that entry
could feed the monorepo index to other projects. The entry was present when
first observed on 2026-11-26 and has since been removed: re-verified
2026-11-28, the root `opencode.jsonc` and this component's `opencode.json` each
list only `~/.config/opencode/docs/RULES.md`, and no `*.json`/`*.jsonc` file in
the checkout has an `instructions` entry naming `MEMORY.md`. Nothing is owed
here; the item is closed.
