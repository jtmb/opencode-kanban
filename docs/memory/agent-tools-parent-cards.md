---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"agent-tools-parent-cards","title":"Agent tools can put tasks under a ticket","tags":["kanban","tools","subtasks","parent"],"kind":"decision","updated":"2026-12-02","verified":"2026-12-19","sources":["src/tools.ts","src/tools.test.ts","src/board.ts"],"origin":"user-instruction","review":{"basis":"user-instruction","reference":"2026-12-02 owner message: add any missing tools we find; a ticket should be able to have tasks (card mx5oeldp)","reviewedAt":"2026-12-02"},"claims":[{"id":"agent-tools-expose-parent","type":"decision","evidence":["src/tools.ts","src/tools.test.ts"],"review":{"basis":"user-instruction","reference":"2026-12-02 owner message: add any missing tools we find; a ticket should be able to have tasks (card mx5oeldp)","reviewedAt":"2026-12-02"}}]}
---

# Agent tools can put tasks under a ticket

## Decision

- The agent tools expose the board's parent field: create and update accept `parentID` (`null` on update removes it), list filters by it, and get returns `children` and `childCount`.
- The board and panel already stored `parentId`, but the tools left it out, so agents could not group cards.
- Parent checks stay in `src/board.ts` so panel and agent edits follow the same rules.

## Evidence

- `src/tools.ts` defines the fields. `src/tools.test.ts` covers grouping, paging, clearing and refused parents.
