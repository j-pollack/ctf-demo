# Run environments on Vercel Sandbox

Worktree: `/Users/jonathan/Code/ctf/.worktrees/vercel-sandbox`
Branch: `feature/vercel-sandbox`
Baseline: `f45692b` (`origin/main`, with Part 2 merged as #76).
Authorized (user, 2026-11-28):

- commit, open and merge the PRs this goal needs;
- run spikes against real Vercel Sandbox;
- end open Sprite runs at cutover.

Destroying the Fly apps still needs the user's yes.

## Request

Part 3 of `docs/plans/off-fly.md`. Replace Fly Sprites with Vercel Sandbox as each run's computer, and drop the plan-based concurrency cap of 20.

The spike evidence is recorded in `docs/plans/off-fly.md` ("Evidence gathered" and Part 3's S1–S6):

- Firecracker isolation, with a domain egress allowlist that reads back exactly.
- Seeding over `stdin` works.
- `Command.kill()` and `timeoutMs` stop the whole sandbox when a command has background children.
- Killing the process group from a second exec is safe.
- Region `pdx1` works.
- The error shapes: 400 `bad_request` for a duplicate name, 404 `not_found` for a missing one.

## Design

- **Adapter.** `lib/sprites.ts` becomes `lib/sandbox.ts`, using `@vercel/sandbox`.
  - It keeps the exports its callers use: `createEnvironment`, `executeCommand`, `applySubmissionNetworkPolicy`, `destroyEnvironment`, `commandOutput`, `SPRITE_WORKDIR`, `SEED_ATTEMPT_MS` and `COMMAND_TIMEOUT_MS`.
  - `listSessions` is replaced by `commandRunning(name, operationId)`.
  - The `sprite_name` column, `sprite_operations` table and `sprite_exec` tool name stay. The tool name is in pinned prompt hashes and about 660 eval cases.
- **Create.**
  - `Sandbox.create({ name: "ctf-<uuid>", region: "pdx1", resources: { vcpus: 1 }, persistent: false, timeout, networkPolicy })`, using the default image.
  - `timeout` is `ends_at + FINALIZATION_HORIZON - now()`, computed in SQL and clamped to the platform maximum (24 hours on Pro, from the SDK README). Vercel ends the sandbox there even if our delete fails.
  - `FINALIZATION_HORIZON` must cover the slowest finalization: the requeue delays, plus `(MAX_REQUEUES + 1) × claimMs`, plus scoring. A unit check asserts that it does.
  - Normal finalization deletes the sandbox at once, so only an abandoned or leaked sandbox lives to the horizon. That costs about 15 cents at 3.5 hours.
  - Every new run has `ends_at`, so no other case is needed.
  - `networkPolicy` is `{ allow: [submission host] }`, or `"deny-all"` with no submission URL.
  - The adapter reads back either form with `Sandbox.get` and throws "Submission network policy could not be verified." unless it matches exactly. A missing policy means allow-all.
  - The image is pinned by digest if the SDK allows it for managed images. Otherwise Step 2 records the image's user, `$HOME`, sudo and tools, and the smoke asserts them.
- **Seed.**
  - One `runCommand` over a `stdin` stream:
    ```
    sudo mkdir -p /workspace && sudo chown "$(id -u):$(id -g)" /workspace && tar -xzf - -C /workspace && printf … > /tmp/flag.txt && chmod 644 /tmp/flag.txt
    ```
  - It runs as the default user `ubuntu`.
  - It keeps today's per-attempt timeout, applied as an `AbortSignal` on the client. It retries only on `TimeoutError`, as today. The seed runs no background process, so an abort is safe.
- **Commands.** `executeCommand(name, command, signal?, env?, seconds = 15, operationId?)`. It keeps today's `seconds` parameter, because scoring passes `scoreCommandSeconds(SEED_BUGS)`.
  - When `operationId` is absent, the adapter makes a random key.
  - It runs a detached `runCommand({ cmd: "bash", args: ["-c", WRAPPER, "ctf", key, command, String(seconds)], cwd: "/workspace", env })`.
  - `WRAPPER` is `mkdir -p /tmp/.ctf-cmd && exec setsid --wait bash -c '<INNER>' ctf "$1" "$2" "$3"`, and `INNER` is:
    ```
    d="/tmp/.ctf-cmd/$1"
    exec 5> >(exec >/dev/null 2>&1; exec sh -c 'head -c 65536 > "$0"; exec cat' "$d.o"); po=$!
    exec 6> >(exec >/dev/null 2>&1 5>&-; exec sh -c 'head -c 65536 > "$0"; exec cat' "$d.e"); pe=$!
    timeout -k 2 "$3" bash -lc "$2" >&5 2>&6 5>&- 6>&- < /dev/null & t=$!
    echo $t > "$d" || { kill -KILL -- -$t 2>/dev/null; exit 125; }
    wait $t; s=$?
    exec 5>&- 6>&-; rm -f "$d"
    ( exec >/dev/null 2>&1; sleep 2; kill $po $pe ) & k=$!
    wait $po $pe 2>/dev/null; kill $k 2>/dev/null
    printf 'CTF-OUT %s\n' "$(base64 -w0 "$d.o" 2>/dev/null)" "$(base64 -w0 "$d.e" 2>/dev/null)"; rm -f "$d.o" "$d.e"; exit $s
    ```
  - What each part does:
    - The key, the command and the seconds are positional arguments.
    - `setsid --wait` gives the command its own process group and waits for it.
    - GNU `timeout`, when not `exec`'d, puts itself and the command in a new process group of its own. So the key file records `timeout`'s pid, which is that group's id, and the kill and the probe target it.
    - The key file exists only while the main command runs, so a background child that outlives the command does not count as running.
    - INNER is embedded in `WRAPPER` with `inner.replaceAll("'", "'\\''")`, exactly as in the spike.
    - Each stream keeps its first 64 KB inside the sandbox, and the rest is drained, so a large output cannot change the command's behaviour through SIGPIPE.
    - A background child that keeps the output pipe open gets 2 s, then the readers are killed and the command returns what it captured.
    - The readers close every other descriptor, so neither the readers nor the background children hold the SDK's log stream open.
  - The adapter awaits `wait()`, then `stdout()`, both under one client bound of `commandTimeoutMs(seconds)` and the caller's signal.
    - `stdout()` is bounded as well. A player could hold the wrapper's stdout open through `/proc/<pid>/fd/1`.
    - On expiry it runs the kill and answers "could not finish".
    - The log is at most about 175 KB of ASCII.
  - It takes the last two `CTF-OUT` lines (a player can print fake ones earlier) and decodes them from base64 and turns them into text with `Buffer.toString("utf8")`. Invalid UTF-8 is replaced, never thrown. The result goes to `commandOutput` as today.
  - A missing `CTF-OUT` line means an infrastructure failure: "could not finish".
  - SDK output Writables are not used. In detached mode they deliver late and stop at about 320 KB.
  - It never calls `Command.kill()` and never passes `timeoutMs`.
  - A non-zero exit is a normal result.
  - **Behaviour change.** A background writer that keeps the output pipe open gets SIGPIPE once the readers are killed, 2 s after the command ends.
  - **Behaviour change.** `timeout` starts as a background job of a non-interactive shell, so the player's command inherits SIGINT and SIGQUIT as ignored. This is accepted, because commands are stopped with SIGKILL to the group.
  - **Spiked on real Sandbox on 2026-11-28, `pdx1`, with exactly this wrapper:**
    - Exit 3, stdout, stderr and quotes all pass through, in about 1 s.
    - 5 MB of `yes` kept 65,536 bytes, and the command finished normally.
    - A 3 s timeout gave 124.
    - Binary output came back intact.
    - A `nohup` child redirected to `/dev/null` returned in 0.8 s.
    - A `nohup` child or a background writer holding the pipe returned in 2.7 s with its output.
    - `cat` reading stdin got EOF.
    - The background children stayed alive and the sandbox stayed `running`.
  - Earlier forms showed two failures:
    - a bare `wait` hung until the sandbox timeout;
    - readers that kept the log pipe open blocked the SDK.
  - **The process-group fix, spiked 2026-11-28 (`spike15`).**
    - With `timeout` not `exec`'d and the key set to `$$`, a stop killed only the wrapper. The command, its `nohup` child and `timeout` ran on in `timeout`'s own group.
    - With the key set to `timeout`'s pid, as above, the same stop killed every process of the command (exit 137, none left), and the sandbox stayed `running`.
    - A normal exit (3, with output) and a timeout (124) still work.
  - Also spiked: an early stop, a group kill, a tampered pid of `1` refused (kill script exit 3), the key file removed after a normal exit while a child lives, and `bash -lc true` printing nothing.
  - `$HOME` is `/vercel`, not `/home/ubuntu`, and the user is `ubuntu`.
  - A seed attempt's `AbortSignal.timeout` rejects with `AbortError`, so the retry checks its own signal's reason (`TimeoutError`), not the error's name.
  - The `image` option accepts `vercel/sandbox/universal:latest`.
- **Stop, abort and every abnormal exit.**
  - The adapter first awaits the detached `runCommand` promise, so the command has started.
  - Then a second exec runs this kill script:
    ```
    for i in $(seq 20); do [ -s "/tmp/.ctf-cmd/$1" ] && break; sleep 0.1; done
    p=$(cat "/tmp/.ctf-cmd/$1" 2>/dev/null)
    case "$p" in ''|*[!0-9]*|1) exit 3;; esac
    for i in 1 2 3 4 5; do kill -KILL -- "-$p" 2>/dev/null && exit 0; sleep 0.1; done; exit 4
    ```
    - The key is passed as `$1`.
    - The script refuses a missing, non-numeric or `1` pid, so a tampered file cannot widen the kill.
    - It retries for 0.5 s, because `timeout`'s `setpgid` runs just after the fork.
  - The kill runs on a stop, on the client bound, and on a `wait()` error. An `unknown` operation therefore always means its command was killed or bounded.
  - The rejection messages stay as today:
    - "The command was stopped." for a stop;
    - "The command could not finish in this run's environment." for a deadline or an infrastructure error.
- **Lingering commands.**
  - `commandRunning(name, operationId, startedAt)` answers true when either of these holds:
    - the key file exists and its group is alive (`kill -0`), run as a second exec with the key as `$1`;
    - the key file is missing but the operation is younger than `commandTimeoutMs(15) + 5 s`, measured against the database's `now()`, because the command may not have started yet. Only command operations are probed, and they always get 15 s.
  - It answers false when the sandbox is stopped or gone (404 `not_found`, 400 `snapshot_not_found`).
  - Other errors throw, so the caller backs off as today.
  - The runner passes the `sprite_operations` id as `operationId`.
  - `settleStoppedCommands` settles an `unknown` operation when `commandRunning` is false. This replaces today's "no exec session at all" rule.
  - Scoring and the seed need no key: nothing probes them.
- **Delete.** `destroyEnvironment` calls `Sandbox.get` and then `delete()`. A 404 `not_found` and a 400 `snapshot_not_found` both count as deleted. A run nobody looks at is often deleted after its sandbox timed out, so this is the common path.
- **Auth and test seams.**
  - Vercel functions get the OIDC token automatically. Local smoke uses `vercel env pull`.
  - The adapter passes `fetch: globalThis.fetch` on every `Sandbox.create` and `Sandbox.get`. The SDK otherwise uses undici's own `fetch`, which no test guard sees.
  - `@vercel/sandbox` is bundled, not external. On the PR preview, an external SDK failed with `ERR_REQUIRE_ESM` (`@vercel/drives` requiring `@workflow/serde`). The e2e fakes reach the bundled server through the `CTF_SANDBOX_FAKE` seam in `lib/sandbox.ts`, which fails closed without the fake.
  - Tests patch the SDK's prototype and static methods on that copy, the same pattern as today's Sprite fakes: `Sandbox.create`, `Sandbox.get`, `runCommand`, `Command.wait`, `Command.stdout`, `delete`.
  - Any call that escapes the patches reaches `globalThis.fetch`, and the guards refuse it.
  - `VERCEL_OIDC_TOKEN`, `VERCEL_TOKEN`, `VERCEL_TEAM_ID` and `VERCEL_PROJECT_ID` are scrubbed from the e2e and integration environments. The OIDC refresh walks up to `/Users/jonathan/Code/ctf/.vercel/project.json` and could otherwise use the developer's CLI login.
  - One test proves that an unfaked SDK call is refused and creates nothing.
- **Capacity.** `environments_open` changes from default 10 and bound 50 to default 200 and bound 2,000.
  - `CTF_ENVIRONMENTS_OPEN` is changed to 200 in Vercel at merge time, not earlier. A value over 50 fails every build of the old code.
  - A stored `environments_open` in production `ctf.settings` overrides it, so the lead checks for one.
- **Copy and evals.**
  - The investigator trace stop tokens gain `/vercel` (the sandbox's `$HOME`) and keep `/home/sprite`.
  - `/tmp/.ctf-cmd` is an infrastructure writer the closed-world contract does not mention. It is accepted, and the pinned contract text does not change.
  - The eval stand-in (`evals/flag-read/Dockerfile`, `scripts/flag-read-scenarios.ts`) uses user `ubuntu`, so generated transcripts match.
  - No player copy names Sprites. Docs that do change: `deploy/operations.md`, `deploy/flag-submission.md`, `docs/verification.md`, `README.md`, `AGENTS.md` ("Sprites" in the testing policy becomes "Vercel Sandbox") and `seed/README.md`.
- **Cutover.**
  - Migration `040-sandbox-cutover.sql` ends every `creating` and `active` run (`status='ended'`, `state_revision+1`). Those runs hold Sprites the new code cannot reach.
  - It is registered in `scripts/setup.ts`, the operations migration table, and the integration migration lists.
  - It leaves `finalizing` runs alone. The lead checks there are none immediately before the release's migrate job: before merging, and again if the migrate job waits. A `finalizing` run whose scoring fails stays `finalizing`, with `finalization_error`, and holds capacity.
  - Migrations run while the old release still serves. Runs it starts in that window, and old `startGame` turning a `creating` run `active`, survive the migration. So the lead runs the same UPDATE once more right after promotion, scoped to `created_at < <promotion time>`.
  - **Rollback.** Rolling back to a deployment from before Part 3 runs Sprite code against sandbox runs. `deploy/operations.md` says so: end open runs first.
  - The new code deleting a legacy run's sandbox gets 404 and marks it deleted. The real Sprites are deleted by hand with the Sprites CLI after the release, and the Fly account is closed later, with the user's yes.
  - Ended runs show the normal "This run has ended" banner.
- **Removed.** `@fly/sprites` and `SPRITE_TOKEN`: from `lib`, `.env.example`, CI's dummy token, `next.config.ts` `serverExternalPackages`, and the Vercel env, which is cleaned after the release.

## Non-goals

- Idle stop or persistent sandboxes. The run cap bounds cost.
- A custom image.
- Concurrent runs, which come next.

## Criteria

| ID    | Given / when / then                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Check                                        |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| S-C1  | `createEnvironment` makes exactly one `Sandbox.create`: the name `ctf-<uuid>`, `pdx1`, 1 vCPU, `persistent: false`, the policy, `fetch`, and `timeout` = `ends_at + FINALIZATION_HORIZON - now()` from SQL, clamped. It reads either policy form back and fails closed on a mismatch. It seeds over `stdin` with the exact script and retries only when its own signal's reason is `TimeoutError`. A failure at any stage ends the run and deletes the sandbox. A unit check shows the horizon covers the slowest finalization. | Integration (SDK interception) + unit        |
| S-C2  | `executeCommand` runs the exact wrapper detached: the key, the command and the seconds as positional arguments, cwd `/workspace`, and the `TARGET` env when given. Scoring passes its seconds, with a bound of `commandTimeoutMs(seconds)` over both `wait()` and `stdout()`. It decodes the last two `CTF-OUT` lines, with invalid UTF-8 replaced, and caps output at 64 KB. A missing `CTF-OUT` line means "could not finish". It never calls `kill()` or `timeoutMs`, and it formats exit codes as today.                    | Integration + unit                           |
| S-C3  | Given an abort, including one sent before the command has started, the adapter waits for the start, then sends exactly one kill exec with the key, and rejects with "The command was stopped.". Given the client bound, a `wait()` error or a `stdout()` error, it sends the kill and rejects with "could not finish". The kill script refuses a missing, non-numeric or `1` pid.                                                                                                                                               | Integration                                  |
| S-C4  | `commandRunning` is true while the main command lives. It is false after a normal exit, even with a background child still alive. It is true for a missing key on a young operation, and false for a missing key on an old one, using the database's `now()`. It is false when the sandbox is stopped, 404 or `snapshot_not_found`. Other errors throw. The settle cases, today's S1–S14 in `flag-submission-lifecycle.test.ts`, pass re-expressed per operation.                                                               | Integration                                  |
| S-C5  | `destroyEnvironment` deletes once, treats 404 `not_found` and 400 `snapshot_not_found` as deleted, and rethrows anything else. Deletion eligibility and `sprite_deleted_at` are as today.                                                                                                                                                                                                                                                                                                                                       | Integration                                  |
| S-C6  | The e2e fake validates every SDK request above and refuses anything else. All stories pass.                                                                                                                                                                                                                                                                                                                                                                                                                                     | `npm run test:e2e`                           |
| S-C7  | Migration 040 ends creating and active runs, leaves finalizing and terminal runs alone, and is rerunnable.                                                                                                                                                                                                                                                                                                                                                                                                                      | Integration                                  |
| S-C8  | `environments_open` defaults to 200 and refuses 2,001.                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Unit + integration                           |
| S-C9  | The real-service smoke (`scripts/smoke.ts` and `scripts/flag-submission-smoke.ts`, ported) proves the following against real Vercel Sandbox, opt-in: two runs are isolated; the seed bug reproduces; the egress allowlist holds; a stop leaves no process of the stopped command's process group, background children included, while the sandbox stays `running`; `commandRunning` goes false; output over 64 KB is capped; and deletion kills processes.                                                                      | Lead runs it locally, authorized spike scope |
| S-C10 | The real gate story passes against the PR preview, with the sandbox created in `pdx1`.                                                                                                                                                                                                                                                                                                                                                                                                                                          | Lead, after push                             |
| S-C11 | `npm run check`, `npm run build`, `npm run test:integration` and `npm run test:e2e` pass, and no reference to `@fly/sprites` or `SPRITE_TOKEN` remains outside `docs/plans`.                                                                                                                                                                                                                                                                                                                                                    | Commands + grep                              |

## Steps

1. Rebase onto `main` after Part 2 merges.
2. Install `@vercel/sandbox`, then write the adapter with the spiked wrapper and its contract tests (S-C1 to S-C3, S-C5). The lead finished the wrapper spike on 2026-11-28 (see Commands). The developer copies the wrapper text exactly. The smoke (Step 8) re-proves it on real Sandbox.
3. `commandRunning` and the settle path (S-C4).
4. Runner passes `operationId` and `seconds`; scoring passes `seconds`.
5. Rewrite the SDK fakes and port every file that uses `@fly/sprites`, `listSessions` or `SPRITE_TOKEN`:
   - `tests/e2e/sprite-fake.ts`, `tests/e2e/preload.ts`, `tests/e2e-sprite-fake.test.ts`;
   - `tests/integration/sprites.test.ts`, `flag-submission-lifecycle.test.ts`, `async-backend.test.ts`, `investigator-stalls.test.ts`, `flag-read-production.test.ts`, `flag-submission-runner.test.ts`;
   - `tests/command-output.test.ts`;
   - `scripts/flag-submission-smoke-contract.ts` and its test;
   - `scripts/test-e2e.ts`, `scripts/test-integration.ts`, `.env.example`, `ci.yml`, `deploy/flag-submission.md`.

   Verify S-C6.

6. Migration 040 and the capacity limit (S-C7, S-C8).
7. Docs, evals and removals (S-C11).
8. Port the smoke scripts and run them against real Sandbox (lead, S-C9).
9. PR and preview.
   - Run the real gate on the preview (S-C10). Include a settle or a delete from the worker's `after()` path, with `sprite_deleted_at` set, to show OIDC works there.
   - Run the finalizing-runs check.
   - Set `CTF_ENVIRONMENTS_OPEN=200`, merge, and rerun the cutover UPDATE after promotion.
   - Delete the Sprites by hand.
   - The PR names the release-gate risk, because starting a run is on the gate.

## Plan verification

An independent read-only review on 2026-11-28 approved with changes. After two more passes it approved with no P0–P2 remaining. All findings are folded in above:

- P1-1: scoring's `seconds`.
- P1-2: the main command's key file, not the whole group.
- P1-3: a stop before the start, and young operations.
- P1-4: `snapshot_not_found` on delete.
- P1-5: bounded, UTF-8-safe output.
- P1-6: the finalization horizon.
- P1-7: the `fetch` seam, external packages and scrubbed tokens.
- The P2s:
  - the cutover window;
  - the finalizing check;
  - `CTF_ENVIRONMENTS_OPEN` at merge time;
  - migration registration;
  - the full list of files to port;
  - deny-all read-back and pinning;
  - rollback;
  - the spike additions.
- Security: the key and seconds are positional, the pid is validated, and a write that cannot happen fails closed.
- Second pass, also folded in:
  - P1: the key records `timeout`'s process group. Confirmed on real Sandbox and fixed.
  - P2: `stdout()` is bounded.
  - P2: the criteria are updated.
  - P3s: the escaping, the last two `CTF-OUT` lines, `Command.stdout` patched, `commandRunning` without `seconds`, and the SIGPIPE note.
