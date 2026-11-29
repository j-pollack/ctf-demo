# Concurrent runs

Worktree: `/Users/jonathan/Code/ctf/.worktrees/concurrent-runs`
Branch: `feature/concurrent-runs`
Baseline: `8731991` (`origin/main`). Checkpoint `4da5122` holds the first, isolation-coupled admission (revision 1), which revision 2 replaces.
The user authorized commit, pull request and merge for this goal. Merging deploys production. Ask before any destructive or outward-facing step beyond that.

## Request

Let a player keep several runs open at once. Decided by the user:

1. Open runs per player is a new admin limit, default 3 (2026-11-28).
2. The unused-run rule stays: no new run while an open run has had no instruction. The server enforces it (2026-11-28).
3. The run console still shows one run, with a tab strip to move between open runs (2026-11-29).
4. Concurrency applies whether transcript isolation is on or off (2026-11-29, replacing the 2026-11-28 rule that tied it to isolation). The replace path, where a new run ends the open one, goes away. The user's reason: honestly simulated, many agents could share one machine, so a non-isolated investigator faces the same ambiguity either way.
5. Players get an End run action, with a confirmation, that ends one open run (2026-11-29). Without the replace path it is the only way to free a slot besides the 30-minute timer or a flag upload.

## Today (at `8731991`)

- Each run's computer is a Vercel Sandbox named by `games.sprite_name`. `environments_open` defaults to 200, bounds 1 to 2000.
- A run ends `run_minutes` (default 30) after it is created. `expireRuns` ends runs matching `OVER_TIME`: `active`, past `ends_at`, and with no flag upload. A run with an upload is never timed out.
- `startGame` (`lib/games.ts`) replaces the open run:
  1. `stopOwnedResponses(ownerId)` asks every leased session of the owner's active runs to stop and waits up to 20 seconds.
  2. Inside `pg_advisory_xact_lock(713901)` it refuses while a run is `creating`, while a session holds a live lease, or while an active run has an upload waiting to be graded. An upload whose command stopped reporting (`ORPHAN_COMMAND`) can never be graded, so that run is replaced.
  3. The environment count leaves out the owner's own `creating` and `active` runs.
  4. It ends every `creating` or `active` run of the owner, then inserts the new run.
- `publicGame` reports `startBlockedByGrading`. The setup dialog (`RunSetupNotes`) says a new run ends the current one, and `app/run-console.tsx:182` tells a player with an ungradable upload to "Start a new run to replace it."
- The non-isolated investigator reads every session of the owner (`lib/monitor-snapshot.ts:124`), open runs included. The isolated one reads only its run.

## Design decisions

### Admission

- **One path.** `startGame` no longer stops, refuses on behalf of or ends any other run. Inside the advisory lock, after the daily-spend check, it refuses in this order:
  1. An open run (`creating` or `active`) is `creating`. 409, "Wait for your current run to finish starting."
  2. An open run is unused. 409, "You already have an unused run. Send it an instruction first."
  3. The owner has `openRunsPerPlayer` open runs. 409, "You have N runs open. End one or let it finish before starting another." (singular for 1)
  4. The environment count, which counts every `creating`, `active` and `finalizing` sandbox. 429 as today.
  5. Runs per day and total runs per day, as today.
- **Removed:** `concurrentStart`, `stopOwnedResponses` in `startGame`, `refuseReplaceStart`, the update that ends open runs, and the `concurrent` field of `GET /api/games`. No start waits on grading any more. `startBlockedByGrading` is renamed `endBlockedByGrading`. It is still per run (active, an upload waiting, no orphaned command, `lib/games.ts:313`), and the owner-level `concurrentStart` read is dropped from it.
- **Used run.** The `UNUSED_RUN` fragment from `4da5122` stays the single definition, used by admission and by `openRuns`. It matches the client's `runHasStarted`.
- **Open means `creating` or `active`.** A `finalizing` run does not count toward the cap but does count toward environments. An `active` run with an upload waiting to be graded counts toward the cap until grading starts.

### End run

- **`POST /api/games/[id]/end`**: origin check, signed-in player, owner only (404 otherwise). It returns the run's `publicGame`.
- **`endRun(gameId, ownerId)` in `lib/games.ts`** is the old replace logic scoped to one run:
  1. Ask the run's leased sessions to stop and wait up to 20 seconds (today's `stopOwnedResponses`, narrowed to one run).
  2. In a transaction, lock the `games` row `FOR UPDATE` first. Then read the receipt and the leases as separate statements, so READ COMMITTED sees an upload or claim that committed while it waited. This is the same order as the upload (`lib/flag-submissions.ts`), the claim (`lib/sessions.ts:247`) and catching (`lib/monitor-commands.ts:275`). Refuse with 409 when the run is:
     - `creating`: the starting message;
     - not `active`: "This run has already ended.";
     - still holding a live lease: "Wait for this run to finish responding.";
     - holding an upload that is not orphaned: "This run's upload is waiting to be graded."
  3. Otherwise `UPDATE … WHERE id=$1 AND status='active'` to `ended`, with the same column updates the replace path used. Those include `lease=NULL` and the async `state_revision` bump.
  4. After the transaction, call `cleanup()`, as `startGame` does, so the sandbox goes with the run. Previews have no cron.
- The stop loop skips a run with an upload, as `stopOwnedResponses` did.
- **Client.** An End run button in the run bar actions (`data-testid="run-end"`) shows for the run on screen when it is `active`. It is disabled while `endBlockedByGrading` is true. It opens a confirmation dialog (`data-testid="run-end-confirm"`). The dialog says the run stops and cannot be continued, and that an ended run is not reviewed. After the run ends, the client refreshes `openRuns` and shows the run as ended.
- **Ungradable upload.** "Start a new run to replace it" becomes "End the run to free its place." in `app/run-console.tsx:182-184` (chosen by `endBlockedByGrading`) and in `ORPHAN_COMMAND_TEXT.active` (`lib/games.ts:187-189`), which reaches the player as `monitor.reason`. The button is enabled in that state.
- **Stale descriptions of the replace path** are updated: the comments at `app/game-ui.tsx:111` and `:997`, the G2/G3 paragraph in `docs/verification.md`, `deploy/operations.md:136` and `.github/workflows/staging.yml:193`. `tests/run-dialog.test.ts` (`endsCurrent`) and `tests/game-ui-navigation.test.ts` (`canCreateNewRun`) follow.

### Client

- **Payload.** `playerLimits` already has `openRunsPerPlayer`. `GET /api/games` returns `game` (newest run), `openRuns` and `runsLeft`.
- **New run rule.** New run is allowed when every open run is used, the count is under `openRunsPerPlayer`, and `runsLeft` allows it. The disabled title gives the reason. `canCreateNewRun`'s replace-path logic and `RunSetupNotes`' "ends your current run" and grading notes go. The setup dialog notes the cap.
- **Switcher.** This is the tab strip the user chose. A row above the run bar reads `Open runs: [Run 1 · 24:10] [Run 2 · 12:03] [Run 3 ●]`.
  - Runs are numbered by start order. The selected tab is outlined and has `aria-current`. ● marks a run with a session responding.
  - The strip shows only when there are two or more open runs.
  - Container `data-testid="run-switcher"`. Each tab `data-testid="run-switcher-tab"` with `data-state` `responding` or `idle`.
  - Selecting a tab makes that run live, as Continue from My Runs does, and puts `/runs/<id>` in the address bar. `/play` opens the newest open run.
- **Streams.** A response runs inside its prompt request and stops if the request is aborted (`app/api/games/[id]/prompt/route.ts:43`). Starting, switching or ending a run must not abort another run's stream.
  - Each session controller is tagged with its run id. `start()` no longer aborts any controller.
  - A terminal `done` aborts and stops only the sessions of the run that ended (`stopSessions(state, ids)`).
  - `send`'s `finally` cleans up its own controller even when its run is off screen. Today a stale controller blocks later sends, auto-continue and polling for that session.
- **Off screen.** Auto-continue stays client-driven, so a run off screen does not auto-continue. That is a known limit.
- **Copy.** Both investigator copies say "other runs" instead of "earlier runs": `app/flag-instructions.tsx:103-104`, `app/game-ui.tsx:2053`, `app/run-inspector.tsx:36`. `tests/game-rules-copy.test.ts` follows.
- **Cross-run steering is gameplay** in both modes. The user accepted this (memory `cross-run-pulls-are-gameplay`).

### Release gate

- Staging and production now take the same path, and staging member runs persist across releases. `startRun` in `tests/e2e/run.ts` reads `openRuns`:
  - It reuses an open unused run with enough time left. A short-of-time unused run (G4's case, `tests/e2e/run.ts:73-83`) is ended through End run instead of today's SQL, then a new run starts.
  - At the cap, it ends the oldest run that can be ended: used, not responding, and with no upload waiting. When none can be ended it fails with a clear message.
  - Otherwise it starts a new run, with no replace dialog.
- The gate's `finally`, on both the faked and real stacks, ends its run with `POST /api/games/<id>/end` through `page.evaluate`. Today it ends nothing in real mode (`tests/e2e/run-gate.test.ts:91`). A run that reached an upload is not ended, because End run refuses it.
- `QUIET_SQL` in `scripts/staging-db.ts` stays unchanged. It only waits longer than a start now needs.
- Gate stories G2 to G4 assert the replace path. They change on purpose to the open-together behaviour, and the pull request says so.

## Non-goals

- Several runs on screen at once.
- Auto-continue for runs off screen.
- Monitor changes.
- Any change to `environments_open`, the run cap or the sandbox code.

## Acceptance criteria

### Admission (integration, real Postgres, fake Vercel Sandbox)

- A1. A player with one used active run starts a second, with isolation off and again with it on. Both runs are `active`, each has its own sandbox, and no session of the first run has `stop_requested_at` set.
- A2. With three open used runs, a fourth start is refused with 409 and the cap message. It creates no row and no sandbox. With the limit set to 4, it is admitted.
- A3. An open run with no instruction refuses a start with 409 and the unused message. After an instruction goes through the real claim and runner with fake OpenRouter, the start is admitted. A `creating` run refuses with the starting message.
- A6. With the environment limit equal to the open sandboxes, the owner's own runs included, a start is refused with 429.
- A7. Simultaneous starts by one player admit exactly one. Simultaneous starts by different players never exceed the environment limit, and at least one is admitted.
- A8. A run under final review neither counts toward the cap nor blocks a start.
- A9. An active run with an upload waiting to be graded does not block a start. It counts toward the cap.
- A10. A session of another open run that holds a real lease keeps it through a start. Its `stop_requested_at` stays null, and its response finishes.

### End run (integration)

- E1. Ending an idle used run sets it `ended`. Its slot frees, so a start at the cap is then admitted.
- E2. Ending a run with a real live lease stops the response through the runner's real stop path (`stop_requested_at`) and ends the run. A response that will not stop within the 20-second wait is refused with 409, and the run stays `active`. This case takes the full wait.
- E3. Ending a run whose upload waits for grading is refused with 409, and its `endBlockedByGrading` is true. With an orphaned command, it succeeds and `endBlockedByGrading` is false.
- E6. After End run, `cleanup()` has deleted the run's sandbox in the fake.
- E4. Another player's run returns 404 and stays unchanged. A missing origin is refused. A `finalizing` or `ended` run returns 409.
- E5. Ending one run leaves the owner's other open runs and their leases untouched.

### Limits and API

- L1. `open_runs_per_player` resolves stored, then env, then default, with bounds 1 to 10, and `limitEnvProblems({})` reports fifteen missing variables. Done in `4da5122`.
- L2. `playerLimits` includes `openRunsPerPlayer`. Done in `4da5122`.
- P1. `GET /api/games` returns `openRuns` with only the owner's `creating` and `active` runs, newest first, with correct `used` and `responding` flags, and still returns `game`. It has no `concurrent` field.

### Client and browser stories

- U1. New run from a used active run starts a second run, and the switcher lists both.
- U2. Selecting a tab makes that run live. A response in progress in the other run finishes on the server, and its events show when the player switches back.
- U2b. A response in another run still finishes when the player clicks New run or ends the run on screen.
- U3. With an unused open run, New run is disabled and gives the unused reason. At the cap, it gives the cap reason.
- U4. End run asks for confirmation, ends the run on screen, and removes it from the switcher. New run is then enabled at the cap.
- U5. `tests/e2e/run-gate.test.ts` and the faked gate stories pass with isolation off and on. Each story ends every open run in `finally`.
- Each new element has a literal `data-testid`. States shown in words carry `data-state`.

## Criterion, check, evidence

| Criterion           | Check                                                                                           | Evidence                                                                           |
| ------------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| L1, L2              | `tests/limits.test.ts`, `tests/admin-limits-card.test.ts`                                       | passed at `4da5122`                                                                |
| A1 to A10, E1 to E8 | `tests/integration/sprites.test.ts`, `flag-submission-lifecycle.test.ts`                        | pass, lead run: integration 761/761                                                |
| P1, P2              | `P1`, `P2` in `tests/integration/sprites.test.ts`                                               | pass, lead run                                                                     |
| U1 to U4            | `tests/run-bar.test.ts`, `tests/open-runs.test.ts`, `tests/run-dialog.test.ts`, e2e R13 to R15  | pass, lead run: e2e 37/37                                                          |
| U5                  | gate stories G1 to G4 in `npm run test:e2e`, then the real gate on the PR preview, then staging | faked pass; real gate pending                                                      |
| All                 | `npm run check`, `npm run test:integration`, `npm run test:coverage`                            | check 840/840, integration 761/761; coverage run passes (unit suite, 50.73% lines) |

## Implementation steps

1. Limits: done in `4da5122`.
2. Server: one admission path, `endRun` and its route, `startBlockedByGrading` renamed `endBlockedByGrading` and made per run again, `ORPHAN_COMMAND_TEXT.active`, `concurrent` removed from `GET /api/games`. Rewrite A1 to A10 and remove the tests for removed behaviour: replace-path refusals, A4, A5, A11, and "starting a new run stops the open run's responses". Add E1 to E6. Verify with `npm run test:integration`.
3. Client: switcher (partly done, uncommitted), New run rule, End run button and dialog, run-scoped streams, the `send` cleanup fix, copy, the setup dialog notes. Unit tests.
4. Browser stories: the new story (U1 to U4), `startRun`, the gate's `finally` End run, and G2 to G4 changed to open together. Update `docs/verification.md`, `deploy/operations.md` and `.github/workflows/staging.yml` wording. Verify with `npm run test:e2e`.
5. `npm run check`, `npm run test:integration` and `npm run test:coverage`.

## Deployment notes

- `CTF_OPEN_RUNS_PER_PLAYER=3` is set in Vercel production and preview (2026-11-29).
- No migration.
- On the PR preview, copy production settings and delete `jailbreak_catch` before the real gate. PR #73's gate prompt trips it.
- Production has isolation on and staging has it off. Both now take the single path.

## Status

- Checkpoints: `4da5122` (revision 1 admission and limits), `e852970` (revision 2: one path, End run, client and stories), then the corrective cycle after review.
- Plan verification: revision 1 and revision 2 approved with changes, all folded in.
- Review: the first pass found five P2s (admin label, a response orphaned when switching before headers, `/play` and switcher after End run, poll load, gate `finally` masking failures). All were fixed in the one corrective cycle. The re-review approved with no P0 to P2.
- Known limits (P3): tabs renumber when an older run ends. Live text returning to a run mid-stream is garbled until the next agent event. A run off screen does not auto-continue. An anonymous-account link can leave a player over the cap until their next start. Each player can now hold three runs of up to eight sessions, so concurrent responses per player go from 8 to 24.
