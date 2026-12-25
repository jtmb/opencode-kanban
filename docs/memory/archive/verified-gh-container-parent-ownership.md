---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"verified-gh-container-parent-ownership","title":"Docker can create the verified gh parent directory as root and reject the helper","kind":"tested-lesson","tags":["kanban","github-sync","gh","verified-binary","docker","container","permissions"],"updated":"2026-12-14","verified":"2026-12-14","origin":"tested-lesson","review":{"basis":"tested-lesson","reference":"2026-12-14 PI container inspection: docs/planning/evidence/ws-pi-board-join.txt section 6, through /proc/<server-pid>/root","reviewedAt":"2026-12-14"},"sources":["src/sync/verified-gh.ts","src/sync/github.ts"],"claims":[{"id":"container-parent-ownership-rejects-verified-gh","type":"tested-lesson","status":"active","evidence":["src/sync/verified-gh.ts","src/sync/github.ts"],"review":{"basis":"tested-lesson","reference":"2026-12-14 PI: container ~/.config owned by root while host was the service user; every other chain link and the pinned binary verified, yet syncPreview still reported the auth message","reviewedAt":"2026-12-14"}}]}
---

# Docker can create the verified gh parent directory as root and reject the helper

On the PI the OpenCode server runs in a Docker container with no `gh` on PATH, so the Board falls back to the pinned verified gh. `resolveVerifiedGh` requires HOME and every directory down to `bin` to be owned by the server uid and not group/other-writable (`protectedDirectory` in `src/sync/verified-gh.ts`). Docker creates the parent of nested bind mounts (`/home/<user>/.config`, parent of `~/.config/opencode` and `~/.config/gh`) as root, so the chain fails, the helper is never launched, and `syncPreview` reports "GitHub sign-in or repository access is unavailable." In `src/sync/github.ts` the `ENOENT` fallback maps a failed verification to `GitHubError("auth")`.

This looks like a credentials problem but is not: diagnose by stat'ing each chain link through `/proc/<server-pid>/root`, not on the host, and not by running `gh` directly (which bypasses the ownership check). Fix it in the container definition (make the parent 1000:1000 755, or provide `gh` on PATH); do not weaken the verification. Observed 2026-12-14.

## Sources

- `src/sync/verified-gh.ts` (`protectedDirectory`, `resolveVerifiedGh`)
- `src/sync/github.ts` (`ENOENT` fallback maps to `GitHubError("auth")`)
- Owner repository root, `../../docs/planning/evidence/ws-pi-board-join.txt`, section 6
