---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"commit-on-done-reminder","title":"A move to Done in a Git repository returns a commit reminder","tags":["kanban","git","tools","goal","card-36"],"kind":"tested-lesson","updated":"2026-12-20","verified":"2026-12-19","sources":["src/tools.ts","src/tools.test.ts","src/goal-text.ts","README.md"]}
---

# A move to Done in a Git repository returns a commit reminder

- **Owner decision (2026-12-17, verbatim):** "if the current project is a git repo, agents should be told to commit work after a subtask or main card is move to done".
- `kanban.move` takes the calling session's `location.directory`. `gitRoot()` looks for `.git` (a folder, or a file in a worktree or submodule) there and in its parents with file-system checks only: no `git` process, no console window, no assumed binary.
- When a card or subtask moves to a done column (`done` flag, id `done` or name "Done") in a repository, the result adds `commit`, naming the card ID, saying named paths only and never `git add -A`, pushing only where approved, and reporting the hash. Other columns and non-repository projects return the unchanged result.
- The tool description says so, and the goal rules (`goal-text.ts` DELIVER) say to commit each card's or subtask's work when it moves to done, within the 4,000-character `/goal` limit.

## Evidence

- `src/tools.test.ts` covers repository versus non-repository (card and subtask; Review gets no reminder) and `gitRoot` (parents, a worktree `.git` file, relative paths, the real checkout). Goal-text length tests pass.
