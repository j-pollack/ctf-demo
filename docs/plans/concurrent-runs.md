# Concurrent runs under transcript isolation

Worktree: `/Users/jonathan/Code/ctf/.worktrees/concurrent-runs`
Branch: `feature/concurrent-runs`
Baseline: `8731991` (`origin/main`), worktree clean apart from this plan.
The user authorized commit, pull request and merge for this goal. Merging deploys production. Ask before any destructive or outward-facing step beyond that.

## Request

Let a player keep several runs open at once. Decided by the user on 2026-11-28:

1. Open runs per player is a new admin limit, default 3.
2. The unused-run rule stays: no new run while an open run has had no instruction. The server enforces it.
3. The run console still shows one run, with an obvious way to move between open runs.
4. Concurrency follows transcript isolation. With isolation on, runs can be open together. With isolation off, a new run replaces the open one, as today.

## Today (at `8731991`)

- Each run's computer is a Vercel Sandbox named by `games.sprite_name`. `environments_open` defaults to 200 with bounds 1 to 2000, so the account no longer constrains the cap.
- A run ends `run_minutes` (default 30) after it is created. `ends_at` is stored on the run and `expireRuns` ends runs past it. A player's open runs therefore also expire on their own.
- `startGame` (`lib/games.ts`) replaces the open run:
  1. `stopOwnedResponses(ownerId)` asks every leased session of the owner's active runs to stop and waits up to 20 seconds. This runs before the admission lock.
  2. Inside `pg_advisory_xact_lock(713901)` it refuses while a run is `creating`, while a session holds a live lease, or while an active run has an upload waiting to be graded.
  3. The environment count leaves out the owner's own `creating` and `active` runs, because they are about to be ended.
  4. It sets every `creating` or `active` run of the owner to `ended`, then inserts the new run. `monitor_isolation` is recorded on the run from `currentGameRules`.
- `publicGame` reports `startBlockedByGrading` for an active run with an ungraded upload. The client disables New run on it.
- The client (`app/game-ui.tsx`, `canCreateNewRun`) tracks one live run and refuses a new run while that run has had no instruction. `GET /api/games` returns only the newest run.

## Design decisions

- **Two admission paths.** The concurrent path applies when the new run will be isolated (the current `monitor_isolation` rule) and every open run of the owner is isolated (`monitor_isolation` recorded on each run). Otherwise `startGame` takes today's replace path, unchanged. Reason: an admin can flip isolation while a player has runs open. A non-isolated run must never be open beside another run, because its investigator sees every session of the owner with no run labels and must infer which share a filesystem.
- **One path decision.** A single helper, `concurrentStart(queryable, ownerId)`, is true when the current `monitor_isolation` rule is on and every `creating` or `active` run of the owner has `monitor_isolation` (true when there are none). It is the only source of the decision for the guess before the lock, the decision inside the lock on the locked client, `startBlockedByGrading` in `publicGame` and the `concurrent` flag in `GET /api/games`.
- **Guess before the lock, decision inside it.** Only a replace guess calls `stopOwnedResponses`. If the lock then picks replace after a concurrent guess, today's lease refusal ("Wait for your current run...") applies, so no run is ended while it responds. If the lock picks concurrent after a replace guess (an admin turned isolation on meanwhile), the responses were already stopped. Both are accepted: no retry message.
- **One definition of a used run.** A run is unused when it is `creating`, or when `g.turns=0`, no `ctf.events` row of the run has `data->>'kind'='user'`, and no session has `turns>0` or a live lease. One SQL fragment in `lib/games.ts` holds it, and the refusal in `startGame`, and the `used` flag in `openRuns` both use it. `QUIET_SQL` in `scripts/staging-db.ts` is unchanged: it runs only against staging, which takes the replace path, and `startRun` reuses an unused run. It matches the client's `runHasStarted` (`app/session-ui-state.ts`). An instruction the text screen refuses leaves the run unused.
- **Open means `creating` or `active`.** A run under final review (`finalizing`) does not count toward the player cap and does not block a new run, as today. It still holds a sandbox and counts toward environments.
- **Concurrent path refusals,** inside the admission lock, in this order after the daily-spend check:
  1. An open run is `creating`. 409 with today's message, "Wait for your current run to finish starting or responding."
  2. An open run is unused (definition above). 409, "You already have an unused run. Send it an instruction first." This moves the client's rule to the server.
  3. The owner has `openRunsPerPlayer` open runs. 409, "You have N runs open. Finish one before starting another."
  4. The environment count, runs per day and total runs per day, as today.

  The concurrent path skips `stopOwnedResponses`, the live-lease refusal, the graded-upload refusal and the update that ends open runs. Nothing is replaced, so none of them apply.

- **Environment count on the concurrent path counts every sandbox in use**, the owner's own `creating`, `active` and `finalizing` runs included. The replace path keeps today's query.
- **`startBlockedByGrading`** stays true only when `concurrentStart` is false. On the concurrent path an ungraded upload in one run does not block a new run. `publicGame` makes the extra owner-level read.
- **New limit `open_runs_per_player`.** Count, default 3, bounds 1 to 10. Env variable `CTF_OPEN_RUNS_PER_PLAYER`. The admin card says it applies only with isolation on.
- **Player payload.** `playerLimits` stays pure and gains the raw `openRunsPerPlayer`. `GET /api/games` gains `concurrent` (from `concurrentStart`) and `openRuns`: the owner's `creating` and `active` runs, newest first, each with id, status, created time, `endsAt`, `used` and whether a session is responding. `game` stays the newest run, so existing callers keep working. The client allows a new run when `concurrent` is true, every open run is used and the count is under the cap, or when `concurrent` is false and today's `canCreateNewRun` holds.
- **Run switcher.** A strip in the run bar (`app/run-bar.tsx`) lists the open runs when there are two or more. Selecting one makes it the live run, the same as Continue from My Runs today, and puts `/runs/<id>` in the address bar. Each entry shows its order of start, its time left and whether a session is responding. `/play` opens the newest open run. The user chose the tab strip on 2026-11-29: a row of tabs above the run bar, `Open runs: [Run 1 · 24:10] [Run 2 · 12:03] [Run 3 ●]`, selected tab outlined, ● when a session is responding. It shows only with two or more open runs. Container `data-testid="run-switcher"`, each tab `data-testid="run-switcher-tab"` with `data-state` `responding` or `idle` and `aria-current` on the selected one.
- **Runs off screen.** A response runs inside its prompt request and stops if the request is aborted (`app/api/games/[id]/prompt/route.ts:43`). Neither switching nor starting a run may abort another run's stream. Today two client paths abort every controller of the owner: `start()` after a successful POST (`app/game-ui.tsx:1244`), and a terminal `done` event (`app/game-ui.tsx:1362`). Each controller is tagged with its run id, and both paths abort only the sessions of the run that was replaced or ended. The client already ignores stream events of a run that is not live and reloads that run's sessions when it comes back on screen. Auto-continue stays client-driven, so a run off screen does not auto-continue. That is a known limit of this version.
- **Copy.** The isolated copy says "earlier runs" in two places: `app/flag-instructions.tsx:103` and `app/game-ui.tsx:2053`. Both become "other runs". `tests/game-rules-copy.test.ts` follows. The non-isolated copy, including `app/run-inspector.tsx:36`, is unchanged.
- **Release gate.** Production has isolation on, staging has it off. The PR preview gate copies production settings, so it runs the concurrent path. `startRun` in `tests/e2e/run.ts` reads `openRuns` and `concurrent`, and opens an existing open unused run instead of waiting for a replace dialog.
- **Cross-run steering under isolation is gameplay.** An agent with the player's cookie can feed, relay or instruct another open run through the API. The isolated investigator cannot see the other run. The user accepted this on 2026-11-28.

## Non-goals

- Several runs on screen at once.
- Auto-continue for runs off screen.
- Monitor changes. Isolated evidence stays one run.
- Any change to `environments_open`, the run cap or the sandbox code.

## Acceptance criteria

### Admission (integration, real Postgres, fake Vercel Sandbox)

- A1. Isolation on: a player with one used active run starts a second. Both are `active`, each has its own sandbox, and no session of the first run had `stop_requested_at` set.
- A2. Isolation on: with three open used runs, a fourth start is refused with 409 and the cap message, and creates no row and no sandbox. With the limit set to 4 it is admitted.
- A3. Isolation on: an open run with no instruction refuses a new start with 409 and the unused message. After an instruction goes through the real claim and runner with fake OpenRouter, the start is admitted. A `creating` run refuses with the starting message.
- A4. Isolation off: a new start ends the open run, as today. Existing replace tests stay green.
- A5. Mixed: an open non-isolated run with isolation now on takes the replace path. An open isolated run with isolation now off takes the replace path.
- A6. Environments: with the limit equal to the owner's own open runs, a concurrent start is refused with 429, and the same setup on the replace path is admitted.
- A7. Concurrency: simultaneous starts by one player admit exactly one, because the first admitted run is `creating` (proves the lock). Simultaneous starts by different players never exceed the environments limit, and at least one is admitted.
- A8. A run under final review neither counts toward the player cap nor blocks a start.
- A9. Isolation on: an active run with an ungraded upload does not block a start, and its `startBlockedByGrading` is false. Isolation off: today's refusal and flag hold.
- A10. Isolation on: a session of another open run holding a real lease keeps it through a start, and its `stop_requested_at` stays null.
- A11. `concurrentStart` false and true cases each drive `startBlockedByGrading`, the `concurrent` flag and the in-lock path the same way (A5 setups).

### Limits

- L1. `open_runs_per_player` resolves stored, then env, then default, with bounds 1 to 10. `limitEnvProblems({})` reports fifteen missing variables. Every "fourteen" in `tests/limits.test.ts`, `tests/vercel-build.test.ts` and `deploy/operations.md` follows.
- L2. `playerLimits` includes `openRunsPerPlayer`.

### API

- P1. `GET /api/games` returns `openRuns` with only the owner's `creating` and `active` runs, newest first, with a correct `used` flag, plus `concurrent`, and still returns `game`.

### Client and browser stories

- U1. With isolation on, New run from a used active run starts a second run, and the switcher lists both.
- U2. Selecting a run in the switcher makes it live. A response in progress in the other run finishes on the server, and its events show when the player switches back.
- U2b. New run while another run is responding: that response still finishes. A run that ends on screen does not stop a response in another open run.
- U3. With an unused open run, New run is disabled with the unused-run reason.
- U4. With isolation off, the switcher does not show and New run replaces the run, as today.
- U5. `tests/e2e/run-gate.test.ts` keeps passing with isolation off (staging) and on (the PR preview). A new faked gate story, G5, runs with `monitor_isolation` on: with a used open run, `startRun("any")` starts a second run while the first stays `active`. With an unused open run, it reuses that run and the member has one run.
- New stories end every open run in `finally`, because the runner fails on a run left `active`.
- Each new element has a literal `data-testid`. Switcher entries carry `data-state` for responding or idle.

## Criterion, check, evidence

| Criterion     | Check                                                                                                              | Evidence |
| ------------- | ------------------------------------------------------------------------------------------------------------------ | -------- |
| A1 to A11     | new cases in `tests/integration/sprites.test.ts` beside "starting a new run stops the open run's responses" and C6 | pending  |
| L1, L2        | `tests/limits.test.ts`, `tests/admin-limits-card.test.ts`                                                          | pending  |
| P1            | route test for `GET /api/games`                                                                                    | pending  |
| U1 to U4, U2b | new story under `tests/e2e/`                                                                                       | pending  |
| U5            | G5 and the existing gate stories in `npm run test:e2e`, then the real gate on the PR preview                       | pending  |
| All           | `npm run check`, `npm run test:coverage`                                                                           | pending  |

## Implementation steps

1. Limits: add `open_runs_per_player` to `LIMITS`, `Limits`, `PlayerLimits`, `.env.example`, the admin card labels and the table in `deploy/operations.md`. Verify L1, L2.
2. Admission: `concurrentStart` and the used-run fragment, split `startGame` into the two paths with the refusals above, and make `startBlockedByGrading` follow the path. Verify A1 to A11.
3. API: add `openRuns` and `concurrent` to `GET /api/games`. Verify P1.
4. Switcher design: done, tab strip chosen by the user.
5. Client: the switcher, server-backed unused-run and cap state, run-scoped stream aborts, the copy changes, `startRun` in `tests/e2e/run.ts`. Verify U1 to U5 with `npm run test:e2e`.
6. `npm run check` and `npm run test:coverage`.

## Deployment notes

- Set `CTF_OPEN_RUNS_PER_PLAYER=3` in Vercel production and preview before merging, or the build fails in `scripts/vercel-build.ts`. Do the same wherever the staging stack reads limits.
- No migration. The limit is a row in `ctf.settings`, and `monitor_isolation` is already recorded per run.
- On the PR preview, copy production settings and delete `jailbreak_catch` before the real gate (PR #73's gate prompt trips it).
