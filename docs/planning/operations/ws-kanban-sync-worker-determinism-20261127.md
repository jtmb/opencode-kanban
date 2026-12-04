# Sync-worker fake-clock determinism

Date: 2026-11-27
Component: `plugins/kanban`
Evidence class: local, synthetic, in-process tests only

## Finding and root-cause limit

`tests/sync_worker.test.ts` advanced its fake clock and then waited for ten real 2 ms timers. That made
20 ms of loaded-machine filesystem time part of every worker assertion. The existing
seventh-review evidence records the
same boundary causing the peer-change test to fail 5 of 6 focused runs before a bounded event-loop
drain was added.

The reported failing test, `a legacy saved identity is adopted atomically with pending IDs intact; a join
never reuses accepted history`, does **not** call the fake clock. It passed both the baseline focused file
and the baseline full suite in this session. Its failure was not reproduced, so the fixed clock budget is
not claimed as its proven cause. The shared helper's timing dependency was real and is removed here; the
legacy-identity test and every one of its assertions remain unchanged.

## Change

- `src/sync/worker.ts` exposes an additive `idle()` promise. It resolves after startup and current work
  reach a real or injected sleep, including a read-race backoff. Stopping drains the worker. Scheduling,
  transport and persistence behavior are unchanged.
- `src/sync/registry.ts` forwards `idle()` through the shared location worker.
- `tests/sync_worker.test.ts` tracks each fixture worker with its fake clock. `at(next)` advances time,
  wakes due sleepers and awaits all tracked workers' idle promises. The normal path does not wait for a
  wall-clock delay or guess how long filesystem work will take. A 4-second guard exists only to report a
  broken signal with the fake-clock time in the error.
- Two tests intentionally hold a transport request open. They use `advance(next)` without flushing and
  `waitFor()` on the exact head-request count, with a clear bounded failure message.
- The peer-change regression no longer uses the 50-turn pending-queue drain. It still asserts exactly
  two commits at `[32_000, 32_000]`, an empty pending queue and the same three card titles.

## Files changed

- `src/sync/worker.ts`
- `src/sync/registry.ts`
- `tests/sync_worker.test.ts`
- `docs/TESTING.md`
- `HANDOFF.md`
- `docs/planning/operations/ws-kanban-sync-worker-determinism-20261127.md`

No renderer source or `dist/` file was edited.

## Checks and results

Test commands ran from `plugins/kanban` on Windows with Node v24.18.0, npm 11.16.0 and Bun 1.4.5. The
baseline fingerprint command ran from the repository root. No app, service, browser, model, credential
or live GitHub request was used.

| Check | Exact command | Exit | Result |
|---|---|---:|---|
| Baseline bundle fingerprint | `Get-FileHash -Algorithm SHA256 -LiteralPath 'plugins/kanban/dist/gui-experimental.cjs' \| Format-List Algorithm,Hash,Path` | 0 | `BEFE3B5021E68F63122B06D05493214BA876F35554BC3B806756A374AFB53530` |
| Baseline focused file | `npm exec --offline --yes --package=bun -- bun test tests/sync_worker.test.ts` | 0 | 24 pass, 0 fail, 317 assertions, 4.16 s |
| Baseline full suite | `npm exec --offline --yes --package=bun -- bun test` | 0 | 258 pass, 0 fail, 1,756 assertions, 20.68 s |
| Typecheck | `npm exec --offline --yes --package=bun -- bun run typecheck` | 0 | `tsc --noEmit` clean |
| Final focused file | `npm exec --offline --yes --package=bun -- bun test tests/sync_worker.test.ts` | 0 | 24 pass, 0 fail, 317 assertions, 1.271 s |
| Bundle syntax | `node --check dist/gui-experimental.cjs` | 0 | No syntax error |
| Final bundle fingerprint | `Get-FileHash -Algorithm SHA256 -LiteralPath 'dist/gui-experimental.cjs'` | 0 | Same SHA-256 as baseline |
| Design check | `node scripts/design-check.mjs` | 0 | 17 UI files, 92 shipped files, 0 problems |
| Whitespace check | `git diff --check -- plugins/kanban/HANDOFF.md plugins/kanban/docs/TESTING.md` | 0 | Clean; Git reported only LF-to-CRLF working-copy warnings |

The final bundle guard also compared the hash to the baseline and exited 0 only when they matched.

### Five consecutive full-suite runs

The acceptance command was invoked unchanged in this PowerShell loop:

```powershell
$failed=$false; for ($i=1; $i -le 5; $i++) { Write-Output "=== FULL_SUITE_RUN_$i ==="; npm exec --offline --yes --package=bun -- bun test; $code=$LASTEXITCODE; Write-Output "FULL_SUITE_RUN_${i}_EXIT=$code"; if ($code -ne 0) { $failed=$true } }; if ($failed) { exit 1 }
```

| Run | Exit | Pass | Fail | Assertions | Time |
|---:|---:|---:|---:|---:|---:|
| 1 | 0 | 258 | 0 | 1,756 | 9.57 s |
| 2 | 0 | 258 | 0 | 1,756 | 7.91 s |
| 3 | 0 | 258 | 0 | 1,756 | 7.58 s |
| 4 | 0 | 258 | 0 | 1,756 | 7.62 s |
| 5 | 0 | 258 | 0 | 1,756 | 7.74 s |

Observed acceptance rate: **5/5 runs (100%)**. This is the honest observed rate, not proof that every
future loaded-machine failure is impossible. The focused file also passed alone after the change.

## Limits

- The originally reported legacy-identity failure was not reproduced, so no causal claim is made for it.
- The worker idle signal is exercised through local fake clocks, stores and scripted transports.
- Packaged Desktop, real provider behavior and live GitHub timing were not tested.
- No durable architecture decision or reviewed memory note was added; this is a test-determinism fix
  with an additive internal lifecycle signal.
