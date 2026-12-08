# Planning and delivery gate

Kanban loads the planning layer by default. It was formerly the separate
Plan Accountability plugin and merged into Kanban on 2026-12-07. It needs no
other plugin to register its instructions, tool, or skill.

- The Plan and Build appendices add planning and delivery instructions to the
  corresponding agents without adding a second copy. Their wording lives in
  [`src/planning/prompt.ts`](../src/planning/prompt.ts).
- The direct [`delivery_check` tool](DELIVERY-CHECK.md) checks the caller's
  test evidence, documentation, declared decisions, and scratch cleanup. The
  caller runs the project check; the tool never executes it. Its implementation
  lives in [`check.ts`](../src/planning/check.ts) and [`git.ts`](../src/planning/git.ts).
- [`register.ts`](../src/planning/register.ts) registers the tool, the
  files-changed reminder, the optional `blockCommit` permission rule, and the
  bundled [`plan-accountability` skill](../skills/plan-accountability/SKILL.md).
  The reminder tracks successful edit, write, and patch calls. A passing
  delivery check clears it.
- Set `planning: false` in the Kanban plugin's options to turn the whole
  planning layer off without disabling the board. `blockCommit` is off by
  default; enable it separately to prevent commit or push while a delivery
  check is pending. See the [setup guide](../setup.md#planning-and-delivery-gate).

Run `npx --yes bun run check:all` from the Kanban package to run its Bun tests,
the Node planning suite, and the design check.

## Preserve pending checks when upgrading

OpenCode stores each plugin's pending edits separately. If you used the former
Plan Accountability plugin, use the one-time [migration procedure](../setup.md#preserve-pending-planning-checks).
Kanban merges the pending paths from the old plugin with its own paths, preserves
checks already cleared by Kanban, and restores each imported reminder. It never
deletes the old plugin's stored records. A new install needs no transfer.
