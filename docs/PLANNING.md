# Planning and delivery gate

Kanban loads the planning layer by default. It was formerly the separate
Plan Accountability plugin and merged into Kanban on 2026-12-07. It needs no
other plugin to register its instructions, tool, or skill.

- The Plan and Build appendices add planning and delivery instructions to the
  corresponding agents without adding a second copy. Their wording lives in
  [`src/planning/prompt.ts`](../src/planning/prompt.ts).
  The Plan appendix also links each plan from its board card and a handoff, when those tools are present.
- The direct [`delivery_check` tool](DELIVERY-CHECK.md) checks the caller's
  test evidence, documentation, a decision note or a specific reason there is
  none, and scratch cleanup. The board needs its pass before Review and Done,
  and refuses to create a card in either. The caller runs the project check; the tool never executes it. Its implementation
  lives in [`check.ts`](../src/planning/check.ts), [`git.ts`](../src/planning/git.ts) and
  [`paths.ts`](../src/planning/paths.ts).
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
Kanban merges the pending paths from the old plugin with its own paths. It skips
a legacy path only when a passing Kanban check already covered that path at or
after the legacy record's timestamp, or when the same transfer row was already
merged. A check for different paths cannot clear unseen legacy edits. Older
session-wide clear times cannot establish which paths were checked.

[`legacy-state.ts`](../src/planning/legacy-state.ts) saves the merged paths and
the transfer marker together for each session. A later delivery check clears
pending paths without clearing that marker. Reloading with the same transfer
resumes any unfinished rows and retries failed reminder updates using the
current pending paths. If the configured transfer cannot be imported,
`delivery_check` reports the failure and the optional `blockCommit` guard keeps
blocking commits and pushes until a reload can import it. Kanban never deletes
the old plugin's stored records. A new install needs no transfer.
