---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"board-hook-defaults","title":"Board hook defaults","tags":["kanban","hooks","reviewer","memory","docs","webhooks","owner-decision","budget"],"kind":"decision","updated":"2026-12-20","verified":"2026-12-20","sources":["docs/HOOKS.md"],"claims":[{"id":"review-gate-default","type":"decision"},{"id":"memory-docs-default-hooks","type":"decision"},{"id":"webhooks-https-off-by-default","type":"decision"}],"origin":"user-instruction"}
---

# Board hook defaults

Owner decisions for Kanban board hooks (2026-12-18), recorded in `docs/HOOKS.md`. That document is the design contract: it documents the decisions, but it is not evidence that a hook is installed or working.

- **Review gate starts the Reviewer automatically** (`review-gate-default`). When a card enters Review, the default Review-gate hook runs the @Reviewer agent on the current delivery comment and changed paths and posts its verdict on that delivery. It starts the agent; it does not just post a request. It is present by default and can be disabled or removed. An old verdict is never reused after a new delivery, and Done is never marked on dispatch.
- **Memory and Docs hooks are default, removable and budgeted** (`memory-docs-default-hooks`). On a Done transition for a subtask, card or epic, the Memories and Docs hooks consider recording durable decisions and updating the owning documentation. They skip state-only changes, deduplicate work already covered by children, and apply a per-board hourly dispatch limit before starting an agent. Consolidation and trimming batch at `epic.childrenDone` or an index-size threshold, never per subtask; budget skips are logged separately from failures. Both hooks can be disabled or removed. Disabling or deleting survives reopening, and an explicit "Add default hooks" restores missing starters without duplicates.
- **HTTPS webhooks stay off until the owner opts in** (`webhooks-https-off-by-default`). The webhook action accepts https addresses only. It is off by default and needs an explicit owner setting in Kanban Settings, never an agent-controlled flag. Credentials in URLs and redirects are rejected, time and payload are bounded, and each attempt is logged without secrets or response bodies.

## Sources

- Card `mxt1j7i4-as-5dratf`, comments `mxtpf1jm-1k-06eeg8` (webhooks off by default; the Review gate starts the Reviewer) and `mxt1lti7-aw-8xws0h` (Review gate, Memory and Docs default hooks, token-budget policy, starter pipeline).
- `docs/HOOKS.md` - the design contract for these defaults, not an implementation record.
