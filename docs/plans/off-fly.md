# Move off Fly: monitor worker on Vercel Functions, run environments on Vercel Sandbox

Worktree: `/Users/jonathan/Code/ctf/.worktrees/off-fly`
Branch: `feature/off-fly`
Baseline: `df68fd5` (`origin/main`). Worktree clean.
Authorized (user, 2026-11-28): local spikes against real Vercel Sandbox, and a preview deploy to verify Part 1. Not authorized: production deploys, merges, pushes, Fly changes, production database.
Overlap: open PR #72 (`perf/monitor-speed`) edits `lib/monitor-worker.ts` and `lib/sprites.ts`. Whichever merges second rebases.

## Request

The user wants to stop depending on Fly. Sprites cap concurrency by monthly plan (20 on the current plan), and concurrent runs (`docs/plans/concurrent-runs.md`, on hold) need more. The team is on Vercel Pro. The user is willing to change game rules to fit another platform.

## Evidence gathered

- Provider research (2026-11-28) put Vercel Sandbox first: Firecracker microVMs, 10,000 concurrent sandboxes on Pro, domain egress allowlist, an exec API with cwd, env, stdin and timeouts.
- Real-service spikes in `/tmp/sandbox-spike` (SDK `@vercel/sandbox` 5.0.0):
  - Create takes about 0.5 s, stop and delete about 1.5 s. 1 vCPU comes with 2.2 GB. The image is Ubuntu 26.04 with Python 3.14, git and curl, and user `ubuntu` has passwordless sudo.
  - The seed tarball streams over `stdin`, and the seed bug tests run.
  - With `networkPolicy: { allow: [host] }`, only HTTPS to that host works, and the policy reads back exactly.
    - Other names don't resolve, so curl exits 6.
    - Raw IP TCP connects but carries no data.
    - DNS to 8.8.8.8 is blocked over UDP and TCP.
    - Root cannot open the firewall.
  - `timeoutMs` kills the remote process. An `AbortSignal` does not, and a command outlives its client. A detached command can be found again with `getCommand(id)` and killed. No API lists commands.
  - A persistent sandbox stops (snapshots) in 1.2 s and resumes on the next command in 0.8 s. Files and the policy survive. Background processes do not.
- Vercel limits (docs, 2026-11-28):
  - Functions run up to 800 s on Pro, and 1,800 s in beta.
  - Active CPU is billed only while code runs. Provisioned memory is billed throughout.
  - `after()` shares the function's `maxDuration`.
  - Cron runs at most once a minute.
  - Queues is beta. Workflow is GA.
- The Vercel project already has every variable the worker reads (`DATABASE_URL_UNPOOLED`, `OPENROUTER_API_KEY`, the 13 `CTF_*` limits). `CRON_SECRET` is set for Production only.

## Decisions by the user (2026-11-28)

1. Open runs that hold Sprites are ended at the sandbox cutover, with a notice.
2. Background processes may end when an idle sandbox stops, possibly after 5 minutes instead of 10.
3. A preview deploy may verify Part 1.
4. A run ends 30 minutes after it is created. With that cap, the environments limit can be nearly unlimited.

## Phasing

Three pull requests, in order. Each can ship and roll back on its own.

1. **Worker on Vercel Functions**, still on Sprites. This removes the Fly apps, the Docker image and the worker deploy jobs.
2. **A 30-minute run cap**, still on Sprites. It is a game rule with its own copy, timer and stories. It also bounds what each run can cost on any provider.
3. **Run environments on Vercel Sandbox.** This removes `@fly/sprites` and `SPRITE_TOKEN`, and raises the environments bound.

The worker goes first because it has no gameplay effect, and it puts all code on one platform before the provider changes. The cap goes before the provider change, so the Sandbox design can rely on it.

## Part 1: worker on Vercel Functions

Baseline for this part: `df68fd5`, clean. Owned paths: everything listed under Steps. PR #72 overlaps `lib/monitor-worker.ts`.

### Plan verification

An independent read-only review on 2026-11-28 approved with changes, twice. The second pass found the cron left out of the wake rule, which would recover about one claim per 6 hours. It also found a thrown pass losing its work, `progressAt` depending on clocks agreeing, an untested receiving side, an unawaited self-wake and a test hold time. All are folded in. Its P1 and P2 findings are folded in below:

- the 45-minute limit spans a chain of self-wakes;
- a 30-second linger covers wakes sent before their transaction commits;
- one time check runs right before each claim;
- the Fly worker and its `worker_wake` row stay until the user shuts Fly down;
- a Preview `CRON_SECRET` and Fluid compute are prerequisites;
- there is no lease renewal;
- there is one wake rule;
- failure handling is stated;
- the wake URL is validated;
- the timeout is 5 s;
- `afterResponse` is reused;
- the tests to port are listed;
- the migration is registered;
- output tracing is configured;
- the docs are updated.

### Design

- **One route does the work.** `app/api/monitor/work/route.ts` exports `GET` (cron) and `POST` (wakes), with `maxDuration = 800`.
  - It checks `Authorization: Bearer <CRON_SECRET>`. The comparison moves out of `app/api/cleanup/route.ts` into one shared helper.
  - It answers 202 at once and runs the drain through `afterResponse` (`lib/auth.ts`). That function already handles `after()` throwing outside a request scope, as it does when the integration tests call the handler.
  - A missing secret, a wrong token, or an unset `CRON_SECRET` gets 401, and no drain starts.
  - The drain's deadline is 800 s from the request. The route passes it in as a constant next to `maxDuration`.
- **How a drain started.** This sets its progress clock.
  - `POST` with no body is a wake from new work. Progress starts now, with a 30-second linger.
  - `POST` with `{"progressAt": <ms>}` is a self-wake. It carries the chain's last progress time. The route answers 400 if the value is not a finite number. Otherwise it uses `min(progressAt, now)`, so a small clock difference between instances never breaks a chain.
  - `GET` is the cron. Progress starts at minus infinity, with no linger. An idle cron drain runs one pass and ends without waking, because its progress is too old. One that does work gets fresh progress and carries on as an ordinary chain until the backlog is done.
- **Waking.**
  - `wakeWorker()` keeps its signature and its never-rejects contract. It POSTs to the work route with the bearer secret, `redirect: "manual"` and a 5-second timeout, and expects 202.
  - The target is `MONITOR_WORK_URL` when set: e2e and local development point it at the server. Otherwise it is the app's public origin plus `/api/monitor/work`, worked out by one helper that `configuredFlagEndpoint` also uses. A preview wakes its branch alias.
  - The target must be https, or http on a loopback address, as `parseRegistration` requires today.
  - No secret, no origin, or a refused URL logs `worker.wake.failed` with reason `unconfigured`, never the secret.
  - A self-wake uses the same function with the `progressAt` body.
  - The code no longer reads or writes the `worker_wake` row. `lib/monitor-wake-server.ts` and the `fly-force-instance-id` header are deleted.
  - The row itself stays in the database. The Fly worker keeps running from its last deploy until the user shuts it down by hand, so a rollback before then still has a worker.
  - Both workers claim through the same database claims, so at most 8 reviews run at once while both are up.
- **Four leased slots.**
  - New migration `038-worker-slots.sql` creates `ctf.worker_slots(slot int PRIMARY KEY, lease_until timestamptz NOT NULL DEFAULT '-infinity', token uuid)` and seeds slots 1 to 4. It uses `IF NOT EXISTS` and `ON CONFLICT DO NOTHING`, and is registered in `scripts/setup.ts`.
  - A drain takes the lowest free slot in one statement (`FOR UPDATE SKIP LOCKED`). The lease lasts 840 s, longer than any invocation, and is never renewed. A unit check asserts the lease exceeds the deadline plus a margin.
  - Release frees the slot only when the token matches.
  - With no free slot, the drain returns at once.
- **Drain loop** (`lib/monitor-drain.ts`, with the decisions in one pure function).
  - **Claims.** A claim needs at least `BOUNDED_INVESTIGATOR_POLICY.claimMs` + 30 s left at the moment it is made:
    - `finalizeOneRun(deadline)` checks this just before `claimAsyncFinalization`;
    - `reviewOneJob(deadline)` checks it just before `claimMonitorJob`.

    Work that claims nothing (requeue, reconcile, settle, deletes) still runs. `runMonitorWorkerOnce()` stays as both halves with no deadline, for the existing tests.

  - **Progress.** A pass that did work sets progress to now.
  - **Idle passes.** A pass that did nothing sleeps 1 s and runs again while any of these holds:
    - `hasPendingWork()` is true and progress is less than 45 minutes old;
    - the linger has not run out.

    Otherwise the drain ends.

  - **When no claim fits.** Once no claim can fit before the deadline, the drain ends.
  - **Wake rule on exit.** Every exit releases the slot first. Then the drain wakes once, with its `progressAt`, if progress is less than 45 minutes old and `hasPendingWork()` is true.
    - The wake is awaited before the drain's task settles, so the platform cannot freeze the function before the request leaves. The 5-second timeout fits inside the 30-second margin.
    - This one rule covers the deadline, the cron and a wake dropped while every slot was held.
  - **Errors.** The slot is released in a `finally`. A `hasPendingWork()` that throws counts as no pending work, so the drain ends without waking. A pass that throws is treated as an idle pass. It logs `monitor.worker.failed` with the diagnostic text, sleeps 1 s and carries on under the same rules. The sleep limits the rate, and the deadline, the wake rule and the 45-minute limit bound it.
- **Backstop.** A new production cron runs `GET /api/monitor/work` every 6 hours (`0 */6 * * *`). That matches today's 6-hour safety pass and keeps Neon's idle cost unchanged. Cleanup stays daily. Vercel runs crons only on production, so a preview relies on wakes and the linger. Today a Fly preview worker has the 6-hour pass, which the staging gate never relies on in practice.
- **Prerequisites before Step 6.** A Preview `CRON_SECRET` with its own value, and Fluid compute confirmed on the project. Without Fluid compute the limit is 300 s.
- **Build.** `next.config.ts` gets `outputFileTracingIncludes` for `@sqlite.org/sqlite-wasm` on the work route, because the SQL child resolves it from disk.
- **Kept.** `scripts/monitor-worker.ts --once`, which `tests/integration/sprites.test.ts:1970` spawns, loses its loop mode. `npm run monitor:worker` runs one pass.
- **Changed.** `scripts/dev.ts` stops starting a worker and sets `MONITOR_WORK_URL` to the dev server.
- **Removed.**
  - Code: `lib/monitor-worker-loop.ts`, `lib/monitor-wake-server.ts`, `scripts/drain-worker.ts` and `scripts/check-limit-env.ts`.
  - Fly files and jobs: `Dockerfile`, `.dockerignore`, `fly.toml`, `.github/workflows/preview-worker.yml`, and the `deploy-worker` job in `migrate-prod.yml` (`promote` then needs `migrate`).
  - Staging: the worker wait and the `clock` step in `staging.yml`, and the wake and clock parts of `scripts/staging-db.ts`.
  - Tests:
    - `tests/check-limit-env.test.ts`, `tests/monitor-worker-loop.test.ts` and `tests/integration/worker-drain.test.ts`;
    - the wake-server and loop cases in `tests/integration/worker-idle-wake.test.ts`;
    - the loop SIGTERM case in `tests/integration/sprites.test.ts`;
    - the worker-process parts of `tests/e2e-runner.test.ts`.
- **Ported.** `flag-submission-route.test.ts` U1 (upload wake), `game-rules.test.ts:151-164`, and from `worker-idle-wake.test.ts` W2 (`hasPendingWork`), B2-1, B2-7 and the finalizing caught-up case. The e2e admin story R10 keeps its model change and drops its wake-failure half, which W8 covers.
- **Docs.**
  - `deploy/operations.md` covers the worker rows, the release, rollback and the Preview secret. It states that once Fly is shut down, rolling back to a deployment from before Part 1 leaves no worker.
  - `docs/verification.md` and `README.md` drop their Fly worker parts. The README says local development needs `CRON_SECRET` in `.env.local`.
  - The `ponytail:` comment on the per-process settle backoff (`lib/monitor-commands.ts`) says "per instance".

### Criteria

| ID    | Given / when / then                                                                                                                                                                                                                                                                       | Check                                                                         |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| W1    | For both GET and POST, the work route answers 401 and takes no slot when: the secret is missing, the secret is wrong, or `CRON_SECRET` is unset. A POST whose `progressAt` is not a finite number gets 400 and takes no slot.                                                             | Integration: route handler + real Postgres                                    |
| W2    | Given the right secret, then the route answers 202 while the drain still holds its slot (OpenRouter fake held). The queued review then completes and the slot is free.                                                                                                                    | Integration                                                                   |
| W3    | Given five concurrent drains on four free slots, then exactly four hold slots and one returns at once.                                                                                                                                                                                    | Integration, concurrent                                                       |
| W4    | Given a slot whose lease expired, then a new drain takes it. A release with a stale token frees nothing.                                                                                                                                                                                  | Integration                                                                   |
| W5    | Given less than `claimMs` + 30 s left, then neither half writes a claim. This includes the review half after a slow first half.                                                                                                                                                           | Unit (decisions) + integration (no claim written)                             |
| W6    | Given a wake sent while its job's transaction stays open for 3 to 10 s (longer than one pass plus the exit path, shorter than the linger), then that drain reviews the job within the linger. Nothing else in the test wakes the worker.                                                  | Integration                                                                   |
| W7    | Given the deadline reached with work pending, then the drain releases its slot and sends one self-wake carrying `progressAt`, and that request has arrived by the time the drain's promise resolves. Given no pending work, then no wake is sent.                                         | Unit + integration                                                            |
| W8    | `wakeWorker()` POSTs to `MONITOR_WORK_URL` or the public origin with the bearer secret, and never rejects. Each of these logs `worker.wake.failed` with a reason and never the secret: a non-202 answer, a timeout, a missing secret, a missing origin, an http URL that is not loopback. | Integration with a loopback server                                            |
| W9    | Given pending but unclaimable work, then a chain of self-woken drains stops waking 45 minutes after its last progress. On the receiving side, a POST with `progressAt` 46 minutes ago and pending work runs one pass with no linger, ends and sends no wake.                              | Unit with a fake clock over a simulated chain + integration through the route |
| W10   | Given a cron `GET` with no work, then it runs one pass, ends and sends no wake. Given a cron `GET` with two queued reviews and a deadline that only one review fits, then both are reviewed through one self-wake.                                                                        | Unit + integration                                                            |
| W11   | Given a pass that throws once, then the drain logs `monitor.worker.failed` and the job is still reviewed by that drain.                                                                                                                                                                   | Integration                                                                   |
| W12   | The e2e suite passes with no worker process. The worker failures it scans come from the server log.                                                                                                                                                                                       | `npm run test:e2e`                                                            |
| W13   | `npm run check` and `npm run build` pass. Coverage of the new files is reported.                                                                                                                                                                                                          | `npm run check`, `npm run build`, `npm run test:coverage`                     |
| V1–V4 | As below, on a preview.                                                                                                                                                                                                                                                                   | Preview deploy, user-authorized                                               |

### To verify on a preview (authorized 2026-11-28)

- V1. The investigator's SQL tool spawns its child process inside the function. The build traced `@sqlite.org/sqlite-wasm`.
- V2. `after()` keeps a drain running past the 202, for up to the full `maxDuration`. The time a cold wake takes to answer is recorded.
- V3. Preview deployment protection lets a server-to-server wake through. If it doesn't, the wake sends the protection-bypass header.
- V4. Memory stays within the 2 GB instance with four reviews and two SQL children. The worst `.artifacts` load test peaked at 854 MB.

### Evidence

Preview of `09c22d9` (PR #74). Branch database `preview/feature/off-fly`, with no Fly worker attached. The real-service gate story ran against it on 2026-11-28 (run `3e1469d6`):

- G1 passed in 26 s. The upload produced a flag receipt. One final review ran on the work route: `route='final'`, verdict `block`, 4 retrieval calls, 13.7 s.
- V1: passed. The investigator called `query_transcripts` twice. Each call returned `{"ok":true,"rows":[…]}`, so the SQLite child started and answered inside the function.
- V2: partly verified. The drain ran after the 202 answer and finished the whole review. A drain lasting the full 800 s was not exercised, and the cold wake time was not measured. Both rest on Vercel's documented `after()` behaviour.
- V3: passed. Four wakes reached `/api/monitor/work` and got 202 with no bypass header, because preview protection is off.
- V4: not verified under load. One review ran, but no four-review load test was run on a preview. The local worst case is 854 MB against a 2 GB instance.

Local checks of `09c22d9`: `npm run check` (803 tests) and `npm run build` passed. `npm run test:e2e` gave 32 of 32. One full `npm run test:integration` run failed one case, `flag-submission-lifecycle` "a receipt that loses the race…", which counts screen reservations (2, expected 1). That code path is untouched here. The file then passed 3 out of 3 times on its own, so it is recorded as a load flake.

### Review and checkpoints

- **`09c22d9`: the feature.** An independent review approved it with changes:
  - P1: one wake reviewed a submission's final reviews one after another.
  - P2: the slot-leak ceiling was undocumented.
  - P2: the Fly preview app was undocumented.
  - P2: the chain tests re-implemented the route.
  - Several P3s.
- **`912fad5`: the one corrective cycle.**
  - A claim wakes another drain, so the fan-out stops at four.
  - The test receivers call the real `POST` handler.
  - The slot-leak ceiling has a `ponytail:` comment and an operations note.
  - The P3s are fixed.
- **`a78dade`: a merge of `origin/main` (#72, #73).** The only conflict was in the imports.
- **Re-review.** It approved, with no P0 or P1 and no new P2. The open P2-2, the Fly preview app missing from the docs, was closed by the note in `deploy/operations.md`. Destroying the machines waits on the user.
- **Merged-tree checks.** `npm run check` (804 tests), `npm run build`, `npm run test:integration` (686 of 686) and `npm run test:e2e` (32 of 32) all passed.
- **Follow-ups at P3.**
  - Fan out only when a queued job could be claimed. Today each claim also starts one drain that polls while the review runs.
  - Tighten W6's wake assertion.
  - File a ticket for the `flag-submission-lifecycle` screen-count flake.

### Steps

1. Migration, slot SQL and `lib/monitor-drain.ts` decisions. Verify W3, W4, and the unit parts of W5, W7, W9 and W10.
2. Split `runMonitorWorkerOnce` into `finalizeOneRun(deadline?)` and `reviewOneJob(deadline?)`, with the claim checks. Verify the existing worker integration tests stay green, and W5.
3. Drain loop wired to slots and passes. Verify W6, W7, W10 and W11.
4. Origin helper, new `wakeWorker`, shared secret check, the route, the cron entry and the tracing config. Verify W1, W2 and W8, and `npm run build`.
5. Deletions, ports and doc updates as listed. Update `scripts/test-e2e.ts`, `scripts/dev.ts`, R10, `staging.yml` and `scripts/staging-db.ts`. Verify W12 and W13.
6. Preview deploy. Prerequisites done 2026-11-28: Preview `CRON_SECRET` set, Fluid compute on, preview deployment protection off. Verify V1 to V4.

## Part 2: 30-minute run cap

- New admin limit `run_minutes`: count, default 30, bounds 5 to 240, env `CTF_RUN_MINUTES`. It is recorded on the run at start (`ends_at`), like the other rules, so a change applies to runs started afterwards.
- Expiry is checked where it matters, not by a timer. Each of these refuses a run past `ends_at`:
  - instruction admission;
  - command dispatch;
  - the flag upload endpoint;
  - new sessions.
    An upload received before `ends_at` is graded, as any upload of an active run is today.
- A response in progress stops at `ends_at`: the runner's deadline becomes the earlier of the response limit and `ends_at`. A command running at that moment settles as stopped.
- The status is written as `ended` by `cleanup()` and by the worker's pass. Until then, every reader treats an active run past `ends_at` as ended. Admission's environment count leaves such runs out.
- The 24-hour idle expiry stays for runs started before the cap.
- The run bar shows the time left (`data-testid="run-time-left"`), with `data-state` set to `running` or `over`. The rules page and the run's instructions say a run lasts 30 minutes.
- Stories: a run past its end refuses an instruction and shows `over`. The gate story finishes well inside 30 minutes, so it is unchanged.

## Part 3: run environments on Vercel Sandbox

### Design

- **The adapter keeps its exports.**
  - `lib/sprites.ts` becomes `lib/sandbox.ts`, with `createEnvironment`, `executeCommand`, `applySubmissionNetworkPolicy`, `destroyEnvironment` and `commandOutput` as today.
  - `listSessions` is replaced (see the settling bullet).
  - The `sprite_name` and `sprite_operations` names stay, and so does the `sprite_exec` tool name. The tool name is in the agent's tools, pinned prompt hashes and about 660 eval cases. Renaming any of them is churn with no behaviour change.
- **Create.**
  - Name `ctf-<uuid>`, 1 vCPU, region `pdx1` next to the app and Neon, and `persistent: false`.
  - `networkPolicy` is set at create: the submission host only, or `deny-all`. It is read back with `Sandbox.get` and must match exactly.
  - The image is the default `universal` image pinned by digest. A custom image built to match `evals/flag-read/Dockerfile` is a follow-up, if the universal image's extra tools matter.
- **Seed.**
  - `sudo mkdir -p /workspace && sudo chown`, then `tar -xzf -` from a `stdin` stream.
  - The flag file is written as today.
  - The retry on `TimeoutError` stays.
- **Commands.**
  - Each command runs detached, under a wrapper:
    ```
    setsid bash -c 'echo $$ > /tmp/.ctf-cmd/<operation id>; exec timeout -k 2 15 bash -lc <cmd>'
    ```
    It runs with cwd `/workspace` and the per-call `env`. The adapter then calls `wait()`.
  - The command id is stored on the `sprite_operations` row, in a new column `command_id`.
  - **Stop and abort.** A second exec, `kill -KILL -- -<pgid>`, kills the command's process group. The adapter never calls `Command.kill()` and never passes `timeoutMs`. The spike showed both stop the whole sandbox when the command has background children, and a non-persistent sandbox cannot resume. Killing the group from a second exec kills the command and its children and leaves the sandbox running.
  - The inner `timeout -k 2 15` is safe: when it expires it kills the command and its background children, and the sandbox stays up.
  - A non-zero exit is a normal result. Infrastructure errors keep today's two messages.
- **Settling stopped commands.** `settleStoppedCommands` checks each unknown operation's `command_id`. Today's `listSessions` check is "no exec session at all", because the Sprite SDK gave no session id. Settling applies when:
  - the sandbox is stopped, read from `Sandbox.get` status without resuming it; or
  - the command has an exit code.
- **Lifetime.**
  - The sandbox's own `timeout` is the run's `ends_at` plus 30 minutes, to leave time for scoring. Vercel ends it there even if our delete fails.
  - Recommended: no idle stop. A non-persistent sandbox that lives its full 60 minutes costs about 4 cents in memory. Idle stop would save at most that, and it would add snapshots, resume latency and the background-process rule change.
  - If the user wants idle stop anyway, it is `persistent: true` with a 5- or 10-minute idle window, extended before each command.
- **Delete.** `delete()`. A missing sandbox counts as success.
- **Auth.** OIDC is automatic in functions. Local smoke uses `vercel env pull`.
- **Copy.**
  - The investigator's trace stop token `/home/sprite` becomes `/home/ubuntu`.
  - The agent's user changes from `sprite` to `ubuntu` in the eval stand-in (`evals/flag-read/Dockerfile`, `scripts/flag-read-scenarios.ts`), so generated transcripts match.
  - Player copy saying a run's computer is deleted after 24 idle hours stays true.
- **Capacity.** `environmentsOpen` keeps counting in SQL. With the run cap it becomes a cost limit, not a plan limit. Default 200 and bound 2,000, both changeable in admin. At 4 cents a run, 200 runs open at once cost about $8 an hour at most.

### To verify against real Sandbox (local spike, already authorized)

- S1. Creating with an existing name fails with `APIError` 400, `bad_request`, "already exists". Done 2026-11-28.
- S2. Deleting or getting a missing sandbox fails with `APIError` 404, `not_found`. Done.
- S3. `Command.kill()` and `timeoutMs` stop the whole sandbox when the command has background children, so the adapter must not use them (see Commands). Killing the process group from a second exec works. Done.
- S4. A sandbox that reaches its `timeout` stops. A non-persistent one then fails every call with `snapshot_not_found`. Done.
- S6. Region `pdx1` works. Create takes about 0.75 s, and an exec about 0.33 s from a laptop. Done.

### Tests

- The SDK interception point moves to `@vercel/sandbox`:
  - `Sandbox.create` and `Sandbox.get`.
  - `runCommand`, `getCommand`, `Command.wait` and `kill`.
  - `stop` and `delete`.
- Rewritten to validate the new requests:
  - The e2e fake (`tests/e2e/sprite-fake.ts`).
  - The integration helpers (`tests/integration/sprites.test.ts:503-664`, `flag-submission-lifecycle.test.ts:102-204`, `async-backend.test.ts`).
  - The adapter contract tests.
- Settle cases S1–S14 are re-expressed on command ids.
- Real-service contract checks:
  - `scripts/smoke.ts` and `scripts/flag-submission-smoke.ts` are ported. They prove isolation, egress denial, abort and kill, the lifetime timeout, and deletion killing processes.
  - They are opt-in, as today.

### Cutover

At deploy, open runs still hold Sprites that the new code cannot reach. A one-time migration ends every `creating` and `active` run with a recorded reason, and the run view shows a notice: "This run ended when the game moved to a new kind of computer." Runs under final review finish first, because scoring still needs their Sprite. The release waits for `finalizing` runs to reach zero. Leftover Sprites are deleted by hand with the Sprites CLI, and the Fly account is closed afterwards.

### Removed

`@fly/sprites`, `SPRITE_TOKEN` (Vercel env, `.env.example`, CI's dummy token), and the Sprite sections of `deploy/operations.md`, `deploy/flag-submission.md`, `docs/verification.md` and `README.md`.

## Non-goals

- Concurrent runs. They resume after Part 3.
- Moving off Neon.
- Vercel Queues or Workflow. Postgres already holds the job state.
