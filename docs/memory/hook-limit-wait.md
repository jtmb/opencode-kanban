---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"hook-limit-wait","title":"A review stopped by the hourly limit waits","tags":["hooks","reviewer","hourly-limit","retry","review-gate"],"kind":"decision","updated":"2026-12-30","verified":"2026-12-30","sources":["src/hooks-waiting.ts","src/hooks-server.ts","src/hooks-policy.ts","src/hooks-starters.test.ts","tests/live-hooks.mjs","docs/HOOKS.md"]}
---

# A review stopped by the hourly limit waits

- **Defect (cause), 2026-12-30:** `dispatchStarter` returned `hourly limit`, the engine logged the run as skipped and the
  queue moved on. A hook runs once per card event, so nothing tried again and nothing was written on the card: it sat in
  Review for over an hour.
- **Fix:** `hookWaiting:<project>` keeps the review; the one-minute scanner queues it as an ordinary review-gate job when
  the hour has room. Going through the queue keeps the same permission, duplicate and reservation checks.
- **Order matters:** the record is saved before the card comment, with the comment's ID in it, so a crash in between
  rewrites the same comment and never adds a second one.
- **One comment, edited:** a new comment for every change would be noise on the card.
- Docs and Memories runs stopped by the limit are still skipped. Only a review blocks a card.