---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"checkout-preparation-consent","title":"Checkout storage needs separate consent","tags":["kanban","sync","settings"],"kind":"decision","updated":"2026-12-12","verified":"2026-12-19","sources":["setup.md","src/settings/checkout-approval.ts","src/sync/github.ts","src/sync/repo-local.ts","tests/repo_local_wiring.test.ts"],"claims":[{"id":"checkout-preparation-consent","type":"decision","evidence":["setup.md","src/settings/checkout-approval.ts","src/sync/github.ts","src/sync/repo-local.ts","tests/repo_local_wiring.test.ts"]}],"origin":"tested-lesson"}
---

# Prepare fresh checkout storage only under separate, revalidated consent

Review checkout is read-only. The owner's explicit Prepare storage confirmation covers only the displayed changes, not checkout approval, Join or Seed. Normal checkpoint opening and sync workers cannot prepare storage. This is not a migration or recovery path.

Serialize preparation before validating consent. If validation runs before waiting for the writer, another window can create the missing branch while this window waits and the stale request can still change a local exclusion. Recheck the project, checkout, private repository and exact required actions inside the queue. If they changed, require a new review.

For a fresh checkout, never edit a tracked ignore file or change a shared worktree exclusion. Refuse conflicting rules. Create a missing private kanban/data branch only from a parentless commit containing an empty index, never from a code branch. Verify the result; on partial failure review again rather than undoing a possibly shared change.
