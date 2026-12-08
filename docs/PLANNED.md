# Planned extensions (not built)

Planned means agreed as a requirement and not present in the code. Nothing here
is implemented, tested or implied by the README's contract sections.

## Scratch-leftover and scratch-budget failures — BUILT 2026-11-28

Card `mx0p9i3o-2h-9szb5n` (epic `mx0p8krj-25-yuemmf`, part 3). Built in
`src/planning/check.ts` as the `scratch` check: policy read from
`<artifacts>/temp/policy.json`, budget from a fresh `status` cache or a bounded
walk, ownership from the host session id and from leases, live-lease and
listening-port failures, and the GC `apply` command in every failure. See
README "Scratch gate" and `docs/DELIVERY-CHECK.md`. The evidence is in
`docs/planning/operations/ws-scratch-gate-20261128.md`.

## GC status cache — supplied by the root sweep

The budget check is exact only when `<policy dir>/.scratch-gc-status.json`
exists and is fresh:

- `scripts/scratch-gc.mjs status` computes the numbers but writes no cache.
- The root `scripts/scratch-sweep.mjs` writes pre- and post-sweep caches at the
  policy directory. This is an external integration; this component does not
  schedule or own the root sweep.

When the sweep has not run recently or the cache roots do not match, the gate
walks for at most 250 ms per call and reports `partial: true` with the command
that produces the exact total. This is a stated limit, not a silent pass.
