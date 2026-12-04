# Migrate a legacy shared board with a queued backlog

The sync worker stops at `legacy_layout` if the configured branch has `board.json` but no
`boards/index.json`. The operator command below reads that board and replays the saved local queue with the
same rules as the worker. It does not seed from the optimistic local working copy or discard older receipts.
It handles one bound board on the private repository's default branch. It replaces that branch's
`board.json` with a retirement notice and preserves the original file on a backup branch. Other branches
are left untouched; do not bind sync clients to the backup branch.

## Dry run (the default)

From the Kanban component, with Bun available through npm and `gh` already signed in:

```text
npx --yes bun scripts/migrate-legacy-sync.ts <board-id> "<board-name>"
```

The script selects the unique matching binding in `OPENCODE_KANBAN_HOME/sync.json` (or the normal Kanban
settings directory), looks up exactly that board in the OpenCode SQLite store, and opens SQLite read-only.
The default database is `opencode/opencode.db` under `XDG_DATA_HOME` or `~/.local/share`. Set
`OPENCODE_KANBAN_MIGRATION_DB` to the correct database file for a non-default installation. The report
contains counts, file paths, and branch references, not board contents or operation IDs.

A clean plan lists `board.json` (the retirement notice), `boards/index.json`, `boards/<slug>.json`, and any new `receipts/<board-hash>/epoch-<n>.json`
files, the exact branch commit it read, the proposed backup branch, and an approval fingerprint.
A refused dry run changes nothing and exits nonzero.
`replayedOps` counts changes that replayed successfully in memory; `opsToPublish` and `fileCount` are zero
when the migration refuses. A differing board ID, incomplete layout, unavailable history, unsafe data,
edit conflicts, missing receipts, or overflow of a storage limit are not reasons to force a publish.

### Sealed receipt epochs

The active set holds at most 2,000 exact operation IDs per replica (a copy of the board). When it would
overflow, migration and ordinary worker publication move the oldest full window into a sealed file.
The new file, the index and the active set land in the same commit. The index stores the SHA-256 hash
of each file's exact bytes; a marker on the board must match the index's epoch count. Each file is
numbered, bound to its board and replica, and validated before use. The worker loads each segment
once per observed branch head for that board, reuses the validated view for its own writes, and checks
both active and sealed receipts before replay or acknowledgement. Missing, corrupt, mismatched or
duplicate receipts cause refusal. A new epoch path must be unused; no code replaces a published segment.

The index becomes schema 3 only when the first segment is sealed. Index-aware clients that only support schema
2 refuse that index. Clients from before the index instead read default-branch `board.json`: the migration
replaces it with a notice that points to `boards/index.json` and is not a valid board. Their reader and publisher
refuse it; a write based on the earlier valid board also loses the branch-head check. This protects the
migrated default branch, not other branches or direct Git writes. Update old clients before applying.
Unsealed boards keep the schema-2 board format. There are hard limits of 128 epochs per
board, 2,048 per repository index, and 600,000 bytes per epoch, in addition to the existing file and commit
limits. At those limits the tool refuses rather than dropping history or publishing part of the queue.

## Apply only after owner approval

1. Pause GitHub sync for the selected board. Stop all local board writers, including agent tools and other
   OpenCode instances that use that database. Keep them stopped until the command returns; pausing GitHub
   sync alone does **not** prevent local edits or Undo. No script-level lock spans SQLite and GitHub.
2. Dry run again against the paused, quiet copy. Review the fresh output; a changed record, branch head, or
   result needs a new review. With owner approval, repeat the command with `--apply <approval>`, using the
   exact fingerprint from that run.
3. The command rechecks the saved record, creates `kanban-legacy-backup/<board-id>` at the reviewed head,
   then checks the backup and record again. It writes the retirement notice, index, board, and any new epochs
   in one commit only if GitHub still
   has the expected branch head. It never clears or changes the SQLite queue. After success, dry run again
   before resuming writers; the same queue should report `no-op` with all of its operations acknowledged by
   exact receipts. When normal sync resumes, the worker reads those receipts and drains the local queue.

If GitHub times out, dry run before retrying. A refusal after backup creation may leave that backup in
place; the command can reuse it only when it matches the exact old head. Do not force-push to roll back:
another writer could have advanced the branch. Keep the backup and both histories for a separate operator
recovery decision.

## Rehearse on a local copy

```text
npx --yes bun scripts/rehearse-legacy-sync.ts <board-id> "<board-name>" [last-sequence]
```

This command clones the private repo read-only into a temporary bare Git repository, removes its network remote,
and copies only the queue and migration metadata it needs from the read-only local database. It applies to the
mirror, verifies each prior and newly accepted receipt by exact ID, checks the retired path, backup and repeat no-op,
and removes the mirror and queue in a `finally` cleanup. A last sequence can reproduce a contiguous prefix
of a growing queue for historical evidence; the regular dry run always uses the full current queue.
