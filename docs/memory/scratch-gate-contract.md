---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"scratch-gate-contract","title":"delivery_check's scratch and lease gate","tags":["delivery","scratch","budget","leases"],"kind":"decision","updated":"2026-11-30","verified":"2026-12-19","origin":"observed-result","sources":["README.md","docs/DELIVERY-CHECK.md","docs/PLANNED.md","docs/planning/operations/plan-accountability-history/operations/ws-check-corroboration-20261128.md","src/planning/check.ts","test-planning/delivery-check.test.mjs"],"claims":[{"id":"policy-owned-by-gc","type":"decision","status":"active","evidence":["README.md","docs/DELIVERY-CHECK.md"]},{"id":"bounded-not-full-walk","type":"decision","status":"active","evidence":["src/planning/check.ts","docs/DELIVERY-CHECK.md","test-planning/delivery-check.test.mjs"]},{"id":"cache-is-sweep-owned","type":"decision","status":"active","evidence":["README.md","docs/PLANNED.md","docs/DELIVERY-CHECK.md"]},{"id":"never-executes","type":"decision","status":"active","evidence":["docs/DELIVERY-CHECK.md","test-planning/delivery-check.test.mjs"]}]}
---

# delivery_check fails a delivery that leaves scratch or a live lease behind

`delivery_check` evaluates scratch as part of delivery. It reads what `scripts/scratch-gc.mjs` owns and never re-derives the GC's eligibility, pinning or retention rules.

- **Policy is the single source of truth.** `<artifacts>/temp/policy.json` supplies `roots`, `maxBytes` and `maxFiles`. A project with no policy file passes with the explicit note `scratch not evaluated: no scratch policy at .`.
- **A normal call must not walk the whole tree.** It prefers a fresh GC status cache; otherwise a bounded one-entry-at-a-time walk reports a lower bound when it stops.
- **The cache producer is external.** The root `scripts/scratch-sweep.mjs` writes pre- and post-sweep caches; this plugin does not schedule that sweep, and absent, stale or mismatched cache data leaves the bounded walk as a lower bound.
- **Ownership and leases.** A directory is this run's when its name contains the host session id or a lease under `<policy dir>/leases/` records the session (or its agent when no session is recorded). Live owned leases and listening leased ports fail.
- **Changed-path eligibility is separate.** Checkout-wide Git observations do not prove documentation or memory ownership, and requested ranges do; neither changes how the GC-owned scratch policy, leases or live ports are evaluated.
- **Never executes; names the clearing command.** The plugin starts no process, and each scratch failure carries the GC `apply` command.
