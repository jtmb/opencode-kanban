---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"project-id-change-carries-board","title":"A project ID can change; the board follows","tags":["storage","project-id","data-loss","opencode-2.7","migration"],"kind":"decision","updated":"2026-12-30","verified":"2026-12-30","sources":["src/board-carry.ts","src/board-carry.test.ts","src/index.ts","src/tools.ts","docs/ARCHITECTURE.md"]}
---

# A project ID can change; the board follows

- **Defect (cause), 2026-12-30:** a 129-card board opened empty. Boards are saved as `board.<project ID>`. OpenCode 2.7.0
  began to write the repository address in lowercase before hashing it, so a repository with capitals got a new ID. The
  host moved its chats to the new ID; the board stayed under the old one. Nothing was deleted.
- **Same fault, older trigger:** the ID is the first commit until a remote is added, then the hash of the address.
- **Rule:** never treat a project ID as permanent. Anything saved under one needs a way to find the earlier ID.
- **How it is found:** the ID the folder had last time, the `origin` address in both spellings, and the first commit. Only
  one project may take a first-commit board, because copies of a repository share that commit.
- **Both boards have cards:** the old cards are added once and nothing present changes. The old copy is never written.
- **An empty board is a warning, not proof of loss:** look for other `board.*` keys before any write.
- **Everything keyed by the ID comes along:** hook settings, runs, reservations, waiting reviews and the webhook receipt, and chats
  that still report the earlier ID, Reviewer chats included. Carrying raises the board's version, so an equal or older earlier
  board never replaces it.
- **An empty old board still counts:** its hook settings and receipt come along even without cards. A first-commit board is
  claimed only after it was really taken.
- **A refusal is remembered:** an earlier ID whose board could not be taken waits in the folder's `place:` record and is tried
  at every start. Moving on without that note would lose the only pointer to it.
