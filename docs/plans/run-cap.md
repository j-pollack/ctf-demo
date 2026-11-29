# 30-minute run cap

Worktree: `/Users/jonathan/Code/ctf/.worktrees/run-cap`
Branch: `feature/run-cap`
Baseline: `db9ad69` (`origin/main`, with Part 1 of `docs/plans/off-fly.md` merged). Clean.
Authorized (user, 2026-11-28): commit, open and merge the PRs this goal needs. Merging deploys production.

## Request

Part 2 of `docs/plans/off-fly.md`. A run ends 30 minutes after it is created. The user chose the cap so that Part 3 (Vercel Sandbox) can allow many environments at once: each run's cost and lifetime is bounded. The inventory behind this plan was taken from the code at `db9ad69`.

## Design

- **Limit.**
  - New admin limit `run_minutes`: count, default 30, bounds 5 to 240, env `CTF_RUN_MINUTES`. Its constant goes in `lib/policy.ts` with the others.
  - `CTF_RUN_MINUTES=30` is set in Vercel Production and Preview. The lead did this on 2026-11-28, before any push, because `scripts/vercel-build.ts` fails a build that is missing a limit variable.
  - Every count of the limit variables changes from 13 to 14. That covers the tests and the word "thirteen" in `deploy/operations.md`.
- **Recorded on the run.**
  - Migration `039-run-cap.sql` adds two columns:
    - `ends_at timestamptz` (nullable);
    - `timed_out boolean NOT NULL DEFAULT false`.
  - `startGame` sets `ends_at = now() + run_minutes` in the admission transaction, from the limits it already reads there.
  - Existing rows keep `ends_at` NULL. They are not capped and keep the 24-hour idle expiry. A default using `now()` would give every old run the same end.
  - Test and script inserts get NULL, so they are unchanged.
  - The migration only adds columns, so the release still serving keeps working.
  - It is registered in three places:
    - the manifest in `scripts/setup.ts`, which `migrate prod` and preview builds run;
    - the migration table in `deploy/operations.md`;
    - the migration list of every integration test that runs code reading the new columns.
- **One clock.** Expiry compares `ends_at` with the database's `now()` everywhere, never the app clock. The run bar's countdown is display only.
- **One predicate.** A run is _over time_ when all of these hold:
  - `status='active'`;
  - `ends_at <= now()`;
  - it has no flag receipt.

  A run with a receipt received before `ends_at` is still graded, as the user decided on 2026-11-22: an upload that reaches the endpoint while the run is active is graded. The SQL predicate lives in one exported constant in `lib/games.ts`, next to `ORPHAN_COMMAND`.

- **Expiry write.** `expireRuns(scope)` covers every run, or one run id.
  - It first selects candidates without a lock. A poll with nothing to expire does no more than this.
  - For candidates, it opens a transaction:
    1. `SELECT id ... WHERE <over time> ORDER BY id FOR UPDATE SKIP LOCKED`;
    2. in a separate statement, so the receipt check sees a fresh snapshot: `UPDATE ... SET status='ended', timed_out=true, lease=NULL, lease_until=NULL, state_revision=state_revision+1, updated_at=now() WHERE id=ANY($ids) AND <over time>`.
  - Why the two statements:
    - A single UPDATE would evaluate `NOT EXISTS(receipt)` on a snapshot taken before a concurrent upload committed. The upload locks the run row but does not update it, so it would be ended unreviewed.
    - `SKIP LOCKED` means a poll or sweep never waits.
    - Locking in id order avoids deadlocks with `settleOperations` and `deleteSpriteIfEligible`.
  - Session leases are left alone on purpose. `record()` still needs them to log the final error, and the runner releases them in its `finally`.
  - Where it is called:
    - in `cleanup()`, before the 24-hour idle sweep, so starts, response ends and the daily cron sweep. `startGame` calls `cleanup()` before its environment count, so the count needs no change;
    - at the start of `publicGame` for the run being read, so every poll, page and `/api/games` sees the end at once;
    - at the start of the history route for the owner.
- **Admission refusals.** These all answer 409 with "This run's time is up." Each check is the database predicate inside the existing locked statement:
  - instruction admission (`claimSession`, `lib/sessions.ts`);
  - new sessions (`lib/sessions.ts`);
  - command dispatch (`dispatchAsyncCommand`).

  The flag upload endpoint returns `stale` for an over-time run that has no receipt. A repeat of an accepted receipt keeps today's answer.

- **A response in progress.**
  - The runner's heartbeat, every second on the database clock, also selects `over_time`. When it is true, the runner aborts with `GameError("This run's time is up.", 409)`. This branch sits after the status and lease branch and before `stop_requested_at`.
  - Neither `signal` nor `deadlineSignal` is aborted, so the stop is not marked `resumable` or `autoContinue`, and the prompt route is unchanged.
  - A command running at that moment settles as today: it is stopped, completed as `unknown`, then `interrupted` by the worker.
  - A response stopped by the cap does not log `game.response.failed`. The catch path re-reads the run and stays quiet only when it timed out: `timed_out` is set, or the run is over time. That also covers a 409 that arrives because a poll ended the run first. Any other 409, such as a lost lease, is still logged.
  - The client's `shouldAutoContinue` is unchanged: it follows only `autoContinue`, which this stop never sets.
- **Payload.**
  - `PublicGame` gains `endsAt: string | null` (ISO) and `timedOut: boolean`. `publicGame` reads both in the same fresh SELECT as `status`, after `expireRuns`. The first response after an expiry therefore carries `ended` and `timedOut: true` together.
  - `timedOut` matters only for `ended`. A timed-out run that a late review catches shows as caught, as `run-console` already orders it.
  - The history list shows the run as `ended`. `GameSummary` gets no new field.
  - `PlayerLimits` gains `runMinutes` for copy.
- **Client.**
  - The run bar shows the time left while the run is active, in `data-testid="run-time-left"`. Its `data-state` is `running`, or `over` once the browser clock passes `endsAt`. It shows nothing when `endsAt` is null.
  - The end banner for a `timedOut` run reads "Time's up" and "This run's {runMinutes} minutes ran out. Start a new run to try again."
  - The rules page's "Budget and limits" says a run lasts `runMinutes` minutes from when it starts. "A run's computer is deleted after 24 hours without activity" becomes "A run ends {runMinutes} minutes after it starts, and its computer is deleted."
  - The landing line and `HowToWin` (full form) state the limit.
- **Ops.** `deploy/operations.md` covers:
  - the limit row and counts (thirteen becomes fourteen);
  - the expiry paths;
  - `CTF_RUN_MINUTES` in the add loop.

  `.env.example` gains the variable, and its stale "worker deploys" sentence is corrected.

## Non-goals

- Changing the 24-hour idle expiry for runs without `ends_at`.
- Waking anything at `ends_at`. Expiry is lazy: it is applied on read, on admission and by sweeps.
  - **Accepted bound.** A run nobody looks at keeps its Sprite until the next sweep: a start, a response end or the daily cron. Admission is always correct, because `cleanup()` runs before the count.
  - Today an idle Sprite hibernates, so the cost is small. In Part 3 the sandbox's own timeout, `ends_at` plus 30 minutes, caps it.
  - A more frequent cron would keep Neon from suspending.
- Concurrent runs, and Part 3.

## Criteria

| ID  | Given / when / then                                                                                                                                                                                                                                                                                                                                                                                               | Check                                            |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| C1  | `run_minutes` resolves stored, then env, then default 30, with bounds 5–240. `limitEnvProblems({})` lists fourteen missing names. The admin card has its row.                                                                                                                                                                                                                                                     | Unit + integration (limits)                      |
| C2  | Given `run_minutes`=N at start, then `ends_at` = the insert's `now()` + N minutes. A later change does not move it. A run inserted without it has NULL and is never over time.                                                                                                                                                                                                                                    | Integration                                      |
| C3  | Given an over-time run, each of these refuses with 409 "This run's time is up." and writes nothing: no lease, no event, no operation row, and an unchanged `state_revision`. The cases are an instruction and a new session, through their routes, and a command dispatch, by calling `dispatchAsyncCommand` directly.                                                                                            | Integration                                      |
| C4  | Given an over-time run with no receipt, an upload gets `stale` (409) and stores no receipt. Given a receipt stored before `ends_at`, a repeat of the same body still gets 202.                                                                                                                                                                                                                                    | Integration                                      |
| C5  | Given a receipt stored before `ends_at` and its command settling after it, the run is still promoted to `finalizing` and reviewed, and neither the sweep nor `publicGame` ends it. Race case: connection A begins, locks the run and inserts a receipt. `expireRuns(id)` starts and either skips the row or waits. A commits. The run is then still `active` and is later promoted.                               | Integration                                      |
| C6  | Given an over-time run, each of `publicGame`, `cleanup()` and the history list ends it. The first `publicGame` response after that shows `ended`, `timedOut: true` and a bumped `state_revision`. The history list shows `ended`. Admission's environment count no longer counts it.                                                                                                                              | Integration                                      |
| C7  | Given a response streaming when `ends_at` passes, then it stops within the heartbeat interval plus its timeout. Its stop is not `autoContinue` or `resumable`, a running command settles as stopped, and no `game.response.failed` is logged. The aborted model stream's `inference.failed` is today's behaviour for every abort, and stays. A `responseSeconds` deadline keeps today's `autoContinue` behaviour. | Integration with the OpenRouter and Sprite fakes |
| C8  | The run bar shows `run-time-left` with `data-state` `running` before `endsAt` and `over` after. It shows nothing for a run with no `endsAt`. The end banner for `timedOut` reads "Time's up".                                                                                                                                                                                                                     | Unit (markup)                                    |
| C9  | A member starts a run, and its `ends_at` is moved into the past in SQL. An instruction sent with `page.request.post` to the prompt route then gets 409, declared with `expectFailure`. Next, `waitStatus(page, "ended")`, and `run-time-left` is absent.                                                                                                                                                          | New e2e story                                    |
| C10 | The rules, landing and `HowToWin` copy state the run length from `runMinutes`.                                                                                                                                                                                                                                                                                                                                    | Unit (copy)                                      |
| C11 | `npm run check`, `npm run build`, `npm run test:integration` and `npm run test:e2e` pass.                                                                                                                                                                                                                                                                                                                         | Commands                                         |

## Steps

1. Limit, migration (registered in `setup.ts`, the ops table and the integration lists), recording at start. Verify C1, C2.
2. The predicate, `expireRuns` (lock, then a fresh check) and its three callers. Verify C6, C5 (including the race).
3. Admission refusals and the upload. The upload check comes after the existing receipt check. Verify C3, C4.
4. The heartbeat branch and the quiet log. Verify C7.
5. Payload, run bar, banner and copy. Verify C8, C10.
6. The e2e story, ops docs and `.env.example`. Verify C9, C11.
7. PR, preview, and the real gate story on the preview. `CTF_RUN_MINUTES` is already set. The PR names the gate risk: on staging, a leftover run that has not started and has less than 12 minutes left can expire during the journey. The workflow's second attempt absorbs that.

## Notes

- An upload checks expiry with the transaction's `now()`, up to 5 s after the request arrived, because the body read is limited to 5 s. A slow body sent at 29:59 can get `stale`. This is accepted.
- `monitorView` and the admin lists read the stored status. They show a run as active until something ends it, and the run page's poll ends it first.
- The predicate is used only inside function bodies, never at module scope. `games.ts` and `sessions.ts` import each other.

## Plan verification

An independent read-only review on 2026-11-28 approved with changes, all folded in above:

- P1-1: the receipt race, fixed by locking and then checking in a fresh statement.
- P1-2: migration registration.
- P2: the heartbeat-only stop replacing the route deadline.
- P2: the quiet failure log.
- P2: a fresh-read `timedOut`.
- P2: the Sprite-lifetime bound, stated.
- P2: a non-flaky C9.
- P2: the history wording.
