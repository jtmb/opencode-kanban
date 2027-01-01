# The delivery_check contract, as built

This is one step of [Delivery Assurance](DELIVERY-ASSURANCE.md), which maps the whole path of a card.

Reference for the direct tool this plugin registers. It is model-free and it
never executes a command.

Build gets the timing and retry rules once. The tool fields own the evidence
instructions. The pending-edit reminder reports the count, not another copy
of the field list. These text budgets do not change the checks below.

## Inputs

| Field | Type | Meaning |
|---|---|---|
| `behaviour` | string, required | What changed in behaviour, one or two sentences. |
| `docs` | string[] | Project-relative documentation paths that cover the change and were edited. |
| `docsReason` | string | A specific reason no documentation path is needed. |
| `decisions` | string[] | IDs of durable decision notes recorded for the task. |
| `decisionsReason` | string | Why this change holds no durable decision, in a full sentence. |
| `handoffReason` | string | Why the project's main `HANDOFF.md` needs no update for this delivery, in a full sentence. |
| `cards` | string[] | IDs of the board cards this delivery is for. |
| `changed` | string[] | Project-relative paths this delivery touched, for a caller whose edits were made by another session or are already committed. These caller-owned paths qualify docs, memory-root and freshness checks; checkout-wide staged and unstaged paths are report-only. |
| `changedSince` | string | A committed range: `A..B` compares endpoint trees, `A...B` compares the right side with the merge base, and a single revision compares with its first parent (or an empty tree for a root commit). An unresolved range fails closed. |
| `check` | string | The exact command the caller ran, when `.opencode/project.json` records none. Nothing is inferred from the repository. A command that differs from a recorded one fails `command-mismatch`. |
| `checkStatus` | integer | The exit status the caller observed with its own shell tool. |
| `checkLog` | string | Project-relative path of the file holding the command's output. Required beside a successful status. |
| `checkLogSha256` | string | Optional pin: the sha256 of `checkLog`, e.g. the digest a previous call returned. |

## Where the changed paths come from

`changed` is the reportable union of three sources, and the result's
`changeSource` splits it the same way. `changeSource.eligible` is deliberately
narrower: only paths the caller owns may satisfy docs, memory-root or log
freshness checks.

1. **Session.** The paths this session's own `edit`, `write` and `patch` calls
   recorded, held in plugin storage per session.
2. **Explicit.** The `changed` input. This is the route for a session that
   commits work another session wrote, so its own session list is empty by
   construction.
3. **Git.** Read in-process, never by spawning `git`:
   - `staged` — index entries whose object id or file mode differs from `HEAD`'s
     tree. This is what a commit would record.
     - `dirty` — index entries whose worktree bytes or supported file mode differ
       from the index. `core.autocrlf` comes from the repository, else the user's Git config, else
       Git's own default (`true` on Windows). Hashing applies Git's input-side CRLF conversion:
       `core.autocrlf=true`, `core.autocrlf=input` when the worktree size matches
       the indexed stat, and applicable `text` / `eol` attributes. Checkout-only
       settings do not decide whether the index blob matches. Unknown conversion
       is reported as partial, not guessed.
    - `range` — the diff of `changedSince`: `A..B` compares the two trees,
      `A...B` compares the right tree with their merge base, and a single revision
      compares it with its first parent (or an empty tree for a root commit).
      The requested range is derived before index and optional worktree scanning,
      so a later partial scan does not erase successfully derived range paths.
      Missing commit objects or incomplete ancestry set `rangeError` and fail
      `git-range-unresolved`; they are never treated as a root commit.

HEAD is resolved separately from revision endpoints. A missing
`refs/heads/<name>` target is a valid unborn branch; a malformed, unreadable or
broken symbolic HEAD sets `headError`, leaves staged paths empty, and marks the
read partial rather than treating the repository as unborn.

Reading a repository without a process means reading its files: `.git/HEAD`,
refs and `packed-refs`, the version 2 or 3 index, and the object database, loose
and packed, with `ofs-delta` and `ref-delta` resolution (a pack index is read for
the offset, and a bounded window is inflated and grown until the stream ends).
Nothing is guessed when a read fails:

- no repository above the project root → `available: false`, empty git lists, a
  note naming the root, and the explicit route still works;
- an unreadable or unsupported index → `available: false` with the reason, not a
  half-derived list;
- an unreadable `HEAD` tree → `staged` stays empty and `partial: true`; it is
  never reported as "every tracked file is staged";
- repository discovery and reading past the default one-second deadline, the
  64 MiB index limit, the 16 MiB per-metadata-file / 32 MiB total metadata
  limits, the 256 MiB total read ceiling, a fixed object cap or 20 000
  worktree entries → `partial: true`, a lower bound. The optional
  deadline can be raised only to ten seconds; worktree entries are hard-capped.
  A requested range, and the lookup of removed files Git may never have
  recorded, decide whether a delivery passes, so those reads get the ten
  seconds: on a cold disk a large repository needs more than one. The
  report-only worktree scan still stops one second after the start.
- attribute parsing and glob matching share the read deadline and a one-million
  work-unit cap; lines and patterns are capped at 4,096 characters. Exhausted
  comparisons are partial and are not classified as changed.
- Before reading a tracked worktree file, every parent component is checked
  with `lstat`. A missing/non-directory parent or a symlink/junction parent
  classifies the tracked path as changed without statting or reading the leaf
  through that parent. On Windows, the real-Git regression fixture showed that
  `git status --porcelain` can report clean when a junction points to identical
  tracked bytes; this conservative no-follow result therefore cannot also match
  Git status for that exact case.
- Git's `wildmatch.c` treats any consecutive run of two or more stars as
  slash-crossing when the run is a whole path component, at the beginning or
  after `/` and followed by `/` or the end. `dir/**/file` and `dir/***/file`
  therefore match the same direct and nested descendants, while `pre**` is an
  ordinary same-component wildcard and cannot cross `/`.

The index stat shortcut requires a complete match of the cached ctime and mtime
(seconds and nanoseconds), device, inode, file type/mode, owner, group and size,
and only skips hashing when the index predates the entry. Same-second edits with
a changed ctime therefore proceed to content comparison.

Two boundaries are deliberate. **Untracked files are not reported** (git's ignore
rules are not re-implemented), so a new file must be staged or passed as
`changed`. More importantly, checkout-wide staged and unstaged paths are report-only:
they cannot satisfy docs coverage, select a component memory root or move the log
freshness bound. Session paths, explicit `changed` paths and paths from the
requested range (`changedSince`) qualify for docs coverage, memory-root selection,
and check-log freshness. This prevents another session's dirty documentation or component note from
satisfying the current delivery while retaining the caller's requested commit
range as owned evidence.

Changed paths are relative to the session root. Before deciding whether a path
is code or falls inside a configured evidence area, the verifier resolves it
from that root to its real path and then compares it with the manifest's base.
This preserves correct classification when the manifest lives in an ancestor
of a component session: `plugins/widget/artifacts` linking to `src` cannot
exempt `artifacts/parser.ts` from freshness or the code-check requirement.

## What the board does with a pass

A pass is saved for every card named in `cards` (`delivery-pass.<card>` in the
plugin's storage), with the files, command, docs, notes and reasons it was told.
The board's agent tools read it in `src/tools.ts`:

- A move into Review or Done is refused without a pass for that card, when the
  pass is older than the card's last time in Review or Done, or when this chat
  edited code after its own last pass. Edits to docs, evidence and memory do not
  count, nor do scratch files in the computer's temp folder outside the project.
- A move from Review to Done looks only at the files of that card's own pass. An edit
  to one of them since the pass stops the move, because the Reviewer may not have
  seen it. Files edited for another card do not: they need their own pass and Review.
- A card cannot be created in Review or Done while planning is on.
- The Reviewer gets what the check was told and must reject wrong docs, a missing
  note, a reason that does not hold, and changed code or docs the check never saw.
- Done also needs the Reviewer's `ACCEPT` as the reply to the card's latest delivery
  comment. Kanban posts that reply itself from the Reviewer's chat; a comment an agent
  writes does not count. Approval is not asked for when the board's
  Review gate hook is off or removed, or the default hooks lack their `starter` permission.
  A review that fails to start for another reason, such as Reviewer being switched off in
  Subagents, does not lift it: Run history says why, and a person can move the card.
- Every pass and refusal of these gates is in the Hooks page's Run history, and the open card
  shows what its last passing check recorded under **Docs and memory**.

People moving cards in the window are not stopped. With `planning: false` there is
no `delivery_check`, so the board does not ask for one, and a new card can start in any column.

The check cannot judge whether a text is right or a reason is honest. The Reviewer does.

## What it checks

1. **Tests.** A declared command with no `checkStatus` fails `command-unverified`.
   A successful status with no `checkLog` fails `command-uncorroborated`; see
   "Corroboration" below for the log rules. Only `.opencode/project.json` can
   record a check: a repository with no manifest has no recorded command, and no
   command is guessed from a `tests/` directory, a package script or a build
   file. A command that differs from a recorded one fails `command-mismatch` and
   names the expected command. A declared nonzero status fails `command-failed`.
   An explicitly requested range that cannot be resolved fails
   `git-range-unresolved`. Eligible code changed with no command recorded or
   given fails `command-missing`. A status with no command fails
   `command-missing`.
 2. **Docs.** With eligible code changed and no declared docs path or
    `docsReason`: `docs-missing`. Declared paths that were not among the eligible
     changed files: `docs-unchanged`. A declared path that does not exist:
     `docs-path-missing`; one that escapes the project or its owning component
     through a symlink or junction: `docs-outside`. For a deleted leaf, the
     existing parent chain is resolved before missing is reported, so an
     external linked parent cannot turn an escape into `docs-path-missing`.
  3. **Memory.** Each declared decision must be an active claim: note file,
     `provenance.json` entry, `MEMORY.md` row and a note hash that still matches
     provenance. Note, index, provenance and lifecycle candidates must resolve
     inside their memory root. The first root searched is the session directory's
     memory root; after it, the memory root of each component that owns the
     resolved real path of an eligible changed file (or its nearest existing
     ancestor when deleted), in the order those paths joined
     `changeSource.eligible`. A linked path therefore cannot select the component
     named only by its spelling; it resolves to its actual owner instead. A
     component that owns no eligible resolved path is never searched, so this is
     bounded by the delivery itself rather than a sweep. A note that exists
   but is unclaimed, unlisted, edited or inactive fails where it was found: a
   weaker copy in another root never replaces it. Failures are `decision-missing`
   (naming every root searched), `decision-unclaimed`,
   `decision-unlisted`, `decision-edited`, or the recorded lifecycle state
   (`forgotten`, `renamed`, `archived`, `superseded`).
   With eligible code changed, no `decisions` and no specific `decisionsReason`:
   `decision-undeclared`. A reason counts from four words or 25 characters, so
   "none" does not. A project without memory notes is not asked.
4. **Main handoff.** Asked when the call names `cards` and the project root has a `HANDOFF.md`
   (`src/planning/handoff.ts`).
   - `handoff-undeclared`: the file is not among the eligible changed files and there is no
     specific `handoffReason` (same length rule as `decisionsReason`).
   - `handoff-unreadable`: `HANDOFF.md` is a file in the project but reading it failed. If it
     is missing, is a folder, or is a link leading outside the project, nothing is asked.
   - `handoff-stale`: the text under a "Next action", "Next steps" or similar heading names a
     card in `cards` or a card that is Done on this chat's board. A reason does not excuse
     it. Any delivery can hit this, also for a card somebody else finished: whoever meets
     it corrects the section. Finished cards under other headings are fine. A change to
     `HANDOFF.md` counts in `changed` in any letter case on every system; the file on disk
     must be named `HANDOFF.md` in capitals on Linux, where a lowercase `handoff.md` is not
     read.

   The check sees card IDs, not meaning: a next action in plain words can still be out of
   date, and the Reviewer is told to look. When the board cannot be read, only the cards
   of this delivery are compared. A handoff without such a heading has nothing to compare.
   The file is the one in the chat's own project folder: a chat opened inside one component
   is asked about that component's `HANDOFF.md`, not the repository's. A delivery made
   from the repository root is asked about the repository's, which is the one that
   matters for the next session.
5. **Scratch.** See below. A project with no scratch policy passes with the
   note `scratch not evaluated: no scratch policy at …`.

The tool answers with one JSON object, outcome first: `ok`, `summary`, `cards`, `failures`,
`behaviour`, `changed` (this delivery's own files), `changeSource` (where they came from, and
only counts for the rest of the checkout), `command`, `log`, `decisions`, `decisionResolution`, `notes` and
`root`. A list longer than 20 ends with how many more there are.
`checkDelivery` in `src/planning/check.ts` returns the full record described next.

The full record has `ok`, `root`, `behaviour`, `changed`,
`changeSource`, `conventions`, `command`, `decisions`, `decisionResolution`,
`log`, `failures`, `notes` and `scratch`. `changeSource` carries `session`,
`explicit`, `eligible` and `git` (`available`, `worktree`, `head`, `headError`,
`staged`, `stagedDeletions`, `indexMtimeMs`, `dirty`, `range`, `rangeDeletions`, `rangeError`, `rangeArgument`,
`partial`, `note`). Each `rangeDeletions` entry names a deleted path and the
committer timestamp of the nearest deleting commit on the requested right-side
history, when that timestamp could be verified. `stagedDeletions` names tracked
paths removed from the index relative to `HEAD`; `indexMtimeMs` is the mtime used
to prove a delivery-owned staged deletion happened before the test log.
`headError` distinguishes a malformed or broken symbolic HEAD from a valid
unborn branch. `command` carries
`observed: "declared"`, the status the caller reported and the `expected` command
when the project records one; `log` carries the path, byte size, modification
time, sha256 and the freshness anchor that was applied. Each entry in
`decisionResolution` carries `id`, `state`, `root` (the project-relative memory
root that supplied the state, or `null` when no note existed) and `searched` (the
roots visited in order). A root-level note reports `root: "."` and
`searched: ["."]`; a component note reports the component path and every root
visited; a missing note in either case reports `root: null`.

## Corroboration

A bare integer is not evidence, so a successful status is accepted only beside
a log the tool stats and hashes itself. The log must:

- exist, be a regular file inside the project, and be non-empty
  (`check-log-missing`, `check-log-outside`, `check-log-empty`);
- resolve through any symlinks or junctions to a regular file still inside the
  project (`check-log-outside`);
- match `checkLogSha256` when one is supplied (`check-log-hash-mismatch`);
- be at least as new as the newest change the command verifies
  (`check-log-stale`, naming that file and its timestamp). "Verifies" excludes
  documentation, configured planning evidence, configured artifacts and memory
  notes: writing those after a run does not change what the command saw. The
  planning and artifact exclusions match only paths whose resolved real path is
  inside the expected configured directory under the project root or a verified
  component root. A linked `plugins/widget/artifacts` that resolves to `src`
  cannot exempt a changed source path. A source path such as
  `plugins/widget/src/artifacts/parser.ts` is not evidence merely because a
  directory is named `artifacts`. A committed deletion from the requested range
  normally uses the deleting commit's whole-second timestamp as its freshness
  boundary. A log in the same second has ambiguous ordering and fails
  `check-log-stale`; the commit threshold is `commitSeconds * 1000 + 1000`.
  When the deleted path is absent from the worktree, its log must also be
  strictly newer than the current mtime of the nearest existing parent
  directory. Removing the leftover updates that directory mtime, so a test log
  from after the commit but before removal remains stale. Other changes in that
  directory conservatively require another run too. The parent is inspected
  without following links; if it cannot be safely stat'ed, freshness fails with
  a clear reason. A staged deletion also requires a log newer than both the
  index mtime and its nearest existing parent directory. The
  deletion marker is retained even when bounded history lookup cannot identify
   the deleting commit, including a read limit or a two-dot range whose path
   existed only on the left. If that deletion time is unknown, freshness always
   fails, whether or not the path is present and regardless of the endpoint
   timestamp or log age. The message directs the caller to commit the deletion,
   pass a range whose deleting commit is readable, and rerun tests. A deletion
  staged in the index may be verified before commit when the path is
  delivery-owned and the log mtime is strictly later than the index file's
  mtime, but only when the deleted path is also missing from the worktree. A
  staged or committed deletion whose path
  remains present in the worktree is ambiguous regardless of timestamps and
  fails `check-log-stale`; delete the leftover file or correct the Git deletion
  (unstage it if staged, or restore/revert it if committed) before checking. An
  older log stays stale. A missing worktree deletion with no verifiable deleting
   deleting-commit or staged-deletion timestamp fails closed with
   `check-log-stale` and names the path;
- be newer than the folder of any file this delivery wrote and removed again
  without Git ever recording it, such as a helper script. No commit or index can
  date that removal, but it updated the nearest existing folder, so a log
  written after the folder last changed is accepted. This applies only when both
  the index and `HEAD` were read and neither holds the path in any letter case;
  otherwise the deletion rules above apply and an undatable removal is refused.
  When a removal and an edit carry the same time, the log must be later than both,
  and `freshSince` names the folder's time with source `removed`;
- be no older than 30 minutes (`check-log-stale`, naming the bound). `logMaxAgeMs`
  on `checkDelivery` raises it for an unusually long run.

Freshness is relative to the work, never to the instant of the call. Judging a
log against "this turn began" rejects the ordinary shape where the check runs in
one tool call and `delivery_check` in the next — the log is then milliseconds
old by the time the second call starts. Both bounds above are turn-agnostic: to
satisfy them honestly, run the command after your last change.

## The scratch gate

`scripts/scratch-gc.mjs` is the only owner of the scratch policy and of
deletion. The gate reads that policy and never re-derives eligibility, pinning
or retention:

- Policy: `<artifacts>/temp/policy.json` with `roots`, `maxBytes`, `maxFiles`
  (plus the GC's own `maxAgeDays`, `fileCountCap`, `pinned`).
- Budget: the cached `status --json` report at
  `<policy dir>/.scratch-gc-status.json` when it is fresh (default 24 h via
  `generatedAt`) and its roots match; otherwise a bounded walk (250 ms, 20 000
  entries, one entry at a time) whose totals are a lower bound when it stops.
  The root `scripts/scratch-sweep.mjs` writes a pre- and post-sweep cache;
  this component does not schedule that root script. `scratch.source` says
  `cache` or `walk`, `scratch.partial` says whether the number is a lower bound,
  and `scratch.note` says which in words.
- Ownership: a top-level scratch entry whose name contains the host session id,
  or a lease at `<policy dir>/leases/*.json` / `leases.json` whose `session`
  (or `agent`, when the lease records no session) is this run.
- Liveness: an unexpired owned lease whose `pid` is running fails
  `scratch-lease-live`; an owned lease whose `port` accepts a loopback TCP
  connection fails `scratch-port-listening`. The probe is an in-process
  `node:net` connect with a 250 ms timeout; no child process is started and no
  process is signalled beyond `process.kill(pid, 0)` existence.
- Clearing: each failure carries `clear`, the single command
  `node scripts/scratch-gc.mjs apply --policy <policy>`.

The gate never walks the whole tree on a normal call and never deletes
anything. Its cost on this repository (a policy exists, no cache) measured at
about 250 ms; on a project with no policy it is a single `statSync`.

## The no-execution rule

The plugin starts no process: no `child_process` import, no spawn API, no
runner. The caller runs the project's check with its own shell tool, under its
own agent and session permissions, and reports the status. That keeps
shell denials such as the reviewer's meaningful: the tool cannot be used to run
a command an agent is not allowed to run.

Git path discovery obeys the same rule. A read-only `git status` would have been
the obvious way to find a committing session's changed paths, and it is not used: it
would need a child process, which this contract forbids and
`test-planning/delivery-check.test.mjs` enforces by scanning the planning modules for spawn APIs.
Instead `src/planning/git.ts` reads the repository's own files — index, refs and objects —
with no process at all, and the explicit `changed` input covers anything the
reader cannot see (an untracked file, an unsupported index version). The read
uses a one-second default deadline (ten when a range or a removed file is asked
for), a 256 MiB total read ceiling across metadata,
loose objects, packed-object windows and worktree files, a 64 MiB index cap,
16 MiB per metadata file / 32 MiB total metadata, bounded pack indexes and
object inflation. Attribute parsing and glob matching also share the deadline,
with a one-million work-unit cap and a 4,096-character line/pattern limit. The
index stat shortcut checks ctime/mtime precision, device, inode, mode, owner,
group and size before skipping a hash. An incomplete or oversized worktree read
is marked partial and is not classified as changed. A split index (`link`
extension) is rejected instead of partially interpreted. The no-execution
regression scans every planning source module, including `src/planning/git.ts`.

One test-only parity case invokes the Git CLI from `PATH` with a hidden Windows
console and compares the reader's CRLF result with `git status --porcelain`.
It covers `core.autocrlf=true` and `input`, `eol=lf` and `eol=crlf`, and no
conversion. Production `src/planning/` modules still start no process.

The consequence, stated plainly: the exit status is caller-declared. The tool
can refuse a missing or failing status, and it can refuse a successful status
with no artefact behind it, but it cannot observe the run. The cost of a false
claim is therefore a forged log: a file at a plausible path, at least as new as
the work, whose bytes and digest are recorded in the result and left on disk to
be re-read. The caller's own shell transcript remains the primary evidence.

## Reminder

A successful `edit`, `write` or `patch` pins one instruction entry,
`delivery-assurance-changes`, naming the changed-file count for that session. A
passing call removes it. State lives in plugin storage per session and survives
a plugin reload. An agent whose rules deny `delivery_check` gets no entry, because
it could not act on it; its paths are still recorded.

## Conventions

`.opencode/project.json` supplies docs paths, the check command, planning and
artifacts directories, the memory root and the subagent flag. It is the only
source of a recorded check. Without it the plugin looks up the tree and defaults
docs paths, planning, artifacts and the memory root; it does **not** infer a
check from `package.json` scripts, Cargo, Go, Make, just, a `tests/` directory or
Python config files. A caller working without the manifest passes the exact
command it ran as `check`. The memory root is the nearest directory with
`MEMORY.md`.
