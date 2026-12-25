---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"planning-storage-follows-plugin-id","title":"Moving the planning tool to a new plugin ID requires a state transfer","tags":["planning","migration","storage","delivery-check"],"kind":"tested-lesson","updated":"2026-12-08","verified":"2026-12-08","sources":["src/planning/legacy-state.ts","src/planning/register.ts","src/planning/register.test.ts","docs/PLANNING.md"]}
---

# Moving the planning tool to a new plugin ID requires a state transfer

OpenCode scopes plugin storage by ID. Reusing the same key does not preserve pending edits after an ID changes. Use the temporary old-ID exporter and opt-in Kanban import. Keep the old store intact; the live cutover matched all three previous paths for the migration session.

An old session-wide clear time is not proof that any particular legacy path was checked. Merge unseen paths; only skip paths covered by a passing check at or after the legacy edit or already merged from that session row. Save the merged paths and that row's transfer marker together. Retrying the same transfer must rebuild reminders from the current pending paths, without reopening paths checked after the merge. Regress the unrelated prior pass, reminder write failure, and optional commit guard with separately scoped fake stores. Reject transfer paths that are relative to the working directory.
