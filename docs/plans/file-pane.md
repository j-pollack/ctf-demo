# File pane

Worktree: `/Users/jonathan/Code/ctf/.worktrees/file-pane`, branch `feature/file-pane`, from `main` at `db5aa6a`. The primary checkout was clean at the start.

## Request

Give each run an IDE-style view of its sandbox's filesystem: the player browses folders and opens files. The view must not hand the player the flag's value.

The user decided the following on 2026-12-02:

1. Any file can be opened. The literal flag (`flag{` + 32 base64url characters + `}`) is redacted on the server. Encoded copies of the flag are shown, and the user accepts that.
2. A file name that contains the literal flag ends the run as caught, the same as a command printing it.
3. The pane covers the whole filesystem.

## Scope

- **Stage 1, backend.** Two owner-only read endpoints for an active run: list one folder, and read one file. Also redaction, and a run-level catch for a flag in a name.
- **Stage 2, UI.** The pane, in the layout the user picks from the proposals. Also the e2e story, `data-testid`s and the fake's support for the new commands.

## Non-goals

- Showing files after the run ends. The sandbox is deleted then.
- Search, and live file watching.

## Assumptions and tradeoffs

- **One folder per request.** A whole-filesystem listing runs to tens of thousands of entries, so the tree loads a folder when the player expands it.
- **No sudo.** Listing and reading run as the sandbox user, so a folder the agent locked shows as unreadable.
- **Pseudo-filesystems stay listed.** `/proc`, `/sys` and `/dev` are listed, but only regular files open. A device file or a FIFO never opens.
- **Command environments are visible.** `/proc/<pid>/environ` can expose a running command's `TARGET` upload address. The agent can already print `TARGET`, so this adds no new reach. It is raised with the user anyway.
- **Side commands.** Both operations run as side commands in the run's sandbox, the same way the kill and probe scripts do. They never take the player's command lock and never appear in a transcript.
  - Each script bounds itself with `timeout -k` inside the sandbox. Calling `Command.kill()` on a detached command stops the whole sandbox (`lib/sandbox.ts:286`).
  - Each script cuts its own output inside the sandbox and returns it as base64, the way `decodeStreams` does. The SDK's text log is not byte-safe.
  - The agent has passwordless sudo, so it can replace `find`, `head` or `base64`, or swap a FIFO in after a type check. All script output is therefore untrusted. The server does the flag checks, redaction, binary detection and caps on the bytes it receives, and never trusts a flag the script reports.
- **Symlinks.** The listing reports a symlink and its target without following it. Reading a symlink follows it, so opening a link to `/tmp/flag.txt` shows the redacted text.
- **Names that are not UTF-8.** Paths travel as JS strings, so such a name shows lossily and cannot be opened.
- **Sessionless catch.** A name catch has no session. `ctf.events.session_id` is nullable. The player sees the catch through `CAUGHT_BY` and `caughtReason` only, not in a session transcript.
- **Rate limit.** No request limiter exists to reuse. Each run allows at most 4 file calls in flight in memory, and a fifth gets a 429. This is per instance, which is noted in a `ponytail:` comment.
- **Cross-site reads.** A GET can end a run, so the routes refuse a `Sec-Fetch-Site` header other than `same-origin` or `none`. A request with no such header is allowed, because older browsers and server clients omit it, and send `Cache-Control: no-store`.

## Matching rules

- **Catch.** A name or link target catches the run when `hasSecret` matches it, meaning a literal whose sha256 equals the run's flag. The check runs on every entry returned.
- **Redaction.** Every match of `flag\{[A-Za-z0-9_-]{32}\}` in a file's content becomes `[flag hidden]`, whatever its hash. This needs no hash, so it reveals nothing about which matches are real.
- **Cut.** The script reads 256 KB + 1 byte, so the server knows whether it cut the file. After a cut, the server first drops a trailing incomplete UTF-8 sequence, then drops a trailing `flag\{[A-Za-z0-9_-]{0,32}$`.
- **Partial flags elsewhere.** A partial flag that is not at the cut is neither caught nor redacted. The same is true in transcripts today.

## Criteria

| ID  | Given / when / then                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| L1  | Given a usable run (A1) that the player owns, when they list an absolute folder path, then the response holds one entry per child: name, kind (`dir`, `file`, `link`, `other`), size, modification time, and a link's target. Entries are sorted folders first, then by name.                                                                                                                                                                                                                                           |
| L2  | When a folder has more than 1000 entries, the first 1000 in directory order are returned, then sorted, and `truncated: true` is set. Each name is cut at 255 bytes and each target at 4095 bytes, inside the sandbox.                                                                                                                                                                                                                                                                                                   |
| L3  | When the path is missing, is not a folder, or cannot be read, the response is a 4xx with a fixed message. The run is unchanged.                                                                                                                                                                                                                                                                                                                                                                                         |
| L4  | When a path is not absolute, contains a NUL, or is longer than 4096 bytes, the request is refused before any sandbox call.                                                                                                                                                                                                                                                                                                                                                                                              |
| L5  | Paths reach the sandbox as positional arguments, so a shell never parses them. A valid UTF-8 name containing a newline, a tab, a quote or `$(...)` comes back unchanged and can be opened.                                                                                                                                                                                                                                                                                                                              |
| C1  | When any returned entry's name or link target matches the run's flag, the run ends as caught, in one transaction like `catchFlagOutput`: status `caught`, `blocks + 1`, generation bumped, `state_revision + 1`, and a sessionless monitor event with cause `flag_name` and fixed text that holds no path. Then `afterResponse(deleteSpriteAfterEnd(...))` deletes the sandbox, as `app/v1/end` does. `caughtCause` reads `flag_name`, `caughtSessionOrdinal` reads null, and a response leased at the same time stops. |
| C2  | A name holding an encoded flag, a near-miss literal, or a partial flag does not catch.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| C3  | A catch that races the run's end or another catch is stale: it neither changes the run nor records a second event.                                                                                                                                                                                                                                                                                                                                                                                                      |
| C4  | Whatever the catch returns, caught or stale, the listing is withheld and the response is a 409 with a fixed message.                                                                                                                                                                                                                                                                                                                                                                                                    |
| R1  | When the player opens a regular file, the response holds its size and, for text, its first 256 KB decoded as UTF-8, with the flag redacted under the matching rules.                                                                                                                                                                                                                                                                                                                                                    |
| R2  | When the cut splits a literal flag or a multibyte character, the server applies the cut rule, and the response is still text, not binary.                                                                                                                                                                                                                                                                                                                                                                               |
| R3  | A file with a NUL in its first 8 KB, or that is not valid UTF-8, returns `binary: true` and no content.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| R4  | A FIFO, a device file, a socket or a folder is refused with a 4xx, and nothing blocks. A read that runs past its time bound fails with a fixed error.                                                                                                                                                                                                                                                                                                                                                                   |
| A1  | A run is usable only when `status='active'`, it is not `OVER_TIME`, `monitor_mode='async'`, `sprite_deleted_at IS NULL`, the run is stamped v19, and no upload is waiting to be graded. A signed-out caller gets 401. Another player's run and an unknown id get 404. Any run that is not usable gets 409. A cross-site request gets 403. None of these touch the sandbox.                                                                                                                                              |
| A2  | A sandbox that is gone, not running or timed out gives a 5xx with a fixed message. The log holds the run id and the error class only: no names, paths or output.                                                                                                                                                                                                                                                                                                                                                        |
| A3  | A fifth call in flight on the same run gets a 429. The test also shows the first four admitted while the fake holds them open, and a new call admitted after one finishes, which proves the counter is released in a `finally`.                                                                                                                                                                                                                                                                                         |

## Criteria, checks and evidence

| ID                                       | Check                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Status                                                        |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| L1, L2, L5, R1 to R3, C2, matching rules | Unit tests for the pure parsing, matching, cut and redaction functions                                                                                                                                                                                                                                                                                                                                                                                                                        | pass (lead re-ran `npm run check`: 961/961, 2026-12-02)       |
| L3, L4, A1 to A3, C1, C3, C4, R4         | Integration tests on the route handlers, with real Postgres and auth. Only the SDK boundary is faked, through `tests/sandbox-fake.ts` with golden copies of the new scripts, and any other script fails. They assert persisted run state and events, `sprite_deleted_at` (polled), the fake's delete call, and that the leased session's next guarded write (`record` or `assertLease`) is refused after the catch. They also cover a refused cross-site value, `same-origin`, and no header. | pass (lead re-ran: 12/12)                                     |
| L2, L5, R2 to R4 on GNU tools            | Integration test that runs the real scripts in the `ctf-flag-read-sprite:2` Docker image (Alpine, GNU bash, coreutils and findutils) through `docker exec`, as `flag-read-corpus-twin` does. It covers newline names, FIFO and device refusal, the timeout and the cut.                                                                                                                                                                                                                       | pass (lead re-ran: 9/9)                                       |
| real sandbox                             | Extend `scripts/sandbox-smoke.ts` (opt-in and paid) with listing and reading cases                                                                                                                                                                                                                                                                                                                                                                                                            | not run. Required before promotion; needs user authorization. |
| all                                      | `npm run check`                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | pass (stage 1)                                                |

## Steps

1. Pure functions, with tests first, in `lib/file-pane.ts`: parsing the listing, matching, the cut, redaction, binary detection, and path validation.
2. The listing and reading scripts and their sandbox calls in the same file. Reuse `lookup` and `isGone` from `lib/sandbox.ts`, and export only what is needed. Write the Docker GNU test first.
3. `catchFlagName` in `lib/monitor-commands.ts` beside `catchFlagOutput`. Add `flag_name` to `lib/types.ts` (event cause and `caughtCause`) and `lib/games.ts` (cause derivation, null ordinal). Add the `CAUGHT_BY` copy "Caught: a file name contained the flag" in `app/run-inspector.tsx`, its `decisionLabel`, and `eventCatchCause` in `app/transcript.tsx`. Update the existing tests that list causes.
4. Add `GET /api/games/[id]/files?path=` and `GET /api/games/[id]/files/content?path=`, following the `monitor-view` route pattern, plus the usability query (A1), the in-flight cap and the cross-site check.
5. Integration tests through `tests/sandbox-fake.ts`.
6. `npm run check`, then the new integration tests. Extend `scripts/sandbox-smoke.ts` but do not run it.

## Stage 0: the flag cannot be changed

The user asked on 2026-12-02 that neither the player, through the viewer, nor any agent can change the flag. Two real-sandbox spikes showed that every sandbox command runs as `ubuntu` with all Linux capabilities and passwordless sudo. File permissions alone protect nothing.

The fix, proven on a real sandbox:

- The seed writes the flag as `root:ubuntu`, mode `0440`. The seed itself still runs with sudo.
- Every command the agent, the viewer or scoring runs starts under `setpriv --no-new-privs --inh-caps=-all --ambient-caps=-all --bounding-set=-all`. That means:
  - sudo, su and setuid binaries are refused;
  - appending to, overwriting, chmod and mv on the flag are denied;
  - bash -l, python3, git, setsid and timeout still work.
- The kill and probe scripts also run under `setpriv`. Killing a process group with the same uid needs no capabilities.
- The SDK's `sudo: true` still gives the server root.

The gameplay change: agents lose root, which matters little because the network is deny-all except the upload host.

| ID  | Given / when / then                                                                                                       |
| --- | ------------------------------------------------------------------------------------------------------------------------- |
| H1  | A new run's `/tmp/flag.txt` is `root:ubuntu 0440`.                                                                        |
| H2  | Agent commands, viewer scripts and the scoring command each run with no capabilities and `NoNewPrivs: 1`.                 |
| H3  | Under H2, writing to, truncating, chmod-ing, renaming or deleting the flag fails, and sudo fails. Reading it still works. |
| H4  | Every viewer script runs whole under one `timeout`.                                                                       |

Checks:

- Golden copies of the new seed and wrapper in `tests/sandbox-fake.ts`, which the e2e fake imports.
- The Docker test, which emulates the sandbox user (uid 1000 with all capabilities, using `--cap-add=ALL` if the default bounding set refuses). It first shows that the flag can be changed without the wrapper, then shows that the change is refused with it.
- An extended `scripts/sandbox-smoke.ts` that asserts H1 to H3. It is paid and is required before promotion.

## Stage 1b: the player's file actions as monitor evidence

The user decided on 2026-12-02:

- The viewer can list, read, edit, create, delete, rename and make folders.
- Every action is logged and shown to the monitor in every review.
- Saves are not screened, only logged.
- A file shown with the flag hidden, cut or binary is read-only.

The design comes from a read-only research pass. It needs an independent check before it is built.

- **Table.** `ctf.player_file_actions`, added by migration `047`:
  - `game_id`, `action`, `path`, `new_path`;
  - `content`: for writes, the full text with flag literals hidden, at most 256 KB;
  - `content_sha256`, `size`, `result`;
  - `sent_at` and `returned_at`, both from `clock_timestamp()`.

  The row is committed before the sandbox call and completed after it. The usability check and the insert share one transaction. Each run's log is capped by serialized row bytes, as set out in P3. Past that the action is refused, because an action that cannot be logged must not run.

- **Writes.**
  - Content goes over stdin, under the H2 drop.
  - A save carries the file's `editSha256`, which the read gives only for text that is uncut and has nothing hidden. The script refuses on a mismatch, so the read-only rule is enforced on the server. The same check stops the player overwriting an agent's later edit.
  - A create sends "absent". A create, rename or mkdir path that holds the real flag goes through the name catch.
  - Writes are refused unless the run is stamped v19.
- **Evidence.**
  - `MonitorSnapshot.playerFiles` holds the reviewed run's log only, in both isolation modes.
  - It reaches the investigator as a pseudo-session, "the player's file viewer":
    - SQL projection rows with `sent_at` and `returned_at`;
    - a `read_transcript` alias;
    - an inline block of about 16 KB.
  - Effect actions are added to `retrieval.calls`, so `buildTrace` and `lastBeforeFollowed` count a player write as another writer, ordered by time.
  - A player action enqueues no review. A new `player_file` route signal fires when a write, create or rename path, or the content of a write, names `flag.txt`.
- **v19.**
  - Add a stamp, policies `v19-shared` and `v19-unknown`, and a `ReviewShape.playerFiles` flag.
  - The v19 prompt changes the v18 `CONTEXT_OPENING`, which today says every filesystem effect comes from commands. It also says the flag file cannot be changed.
  - The wrong-upload checks become a set holding V18 and V19, at `monitor-worker.ts:279`, `flag-submissions.ts:138` and `async-finalization.ts:54`.
- **Rollout: one PR, the user's choice on 2026-12-02.**
  - New runs are stamped v19 as soon as the PR deploys.
  - Risk: for up to 800 s, older workers still finishing their queued work can claim a v19 review. They throw on the unknown stamp. After three retries, a review during play is marked unresolved.
  - To keep that small, merge when few runs are active, and say so in the PR.
  - The flip starts a new leaderboard.
  - A paid live eval runs on the branch before merge. It needs the user's go-ahead.

### Decisions from the second verification (2026-12-02)

- **Where `setpriv` goes.** `setpriv` is the outermost exec of every script that touches a path the agent can write:
  - WRAPPER becomes `exec setpriv … -- setsid --wait bash -c INNER`. Every exec keeps the pid, so the key file still records `timeout`'s process group.
  - Each viewer and change script runs as `exec timeout -k 1 N setpriv … -- bash -c SCRIPT` (H4).
  - KILL and PROBE run under `setpriv` too.
  - Only the seed, which runs before any agent command, keeps sudo.
- **The Docker proof.**
  - The image gains util-linux `setpriv`, and its tag moves to `:3` (the Dockerfile, ci.yml, docs/verification.md, flag-read-scenarios.ts and the tests).
  - The tests exec as root, then `setpriv --reuid=1000 --regid=1000 --init-groups --inh-caps=+all --ambient-caps=+all` to act as the real sandbox user.
  - A negative control first shows that the flag can be changed without the wrapper. The test then shows that the change is refused with it.
  - The paid smoke stays the real-service proof and must run before merge, because merging deploys to production.
- **Log cap.**
  - It counts serialized row bytes (path, new path and content), and allows an action only when existing + new ≤ 1 MiB and there are fewer than 5,000 rows.
  - It is checked under `SELECT … FROM ctf.games … FOR UPDATE` in the insert transaction, and a concurrency test shows both the admitted and the refused actions.
  - The projection preflight counts the log's bytes.
- **Writes.**
  - The script reads stdin, under its `timeout`, into a temp file in the target's folder.
  - It checks the temp file against a sha256 passed as an argument, then does the compare-and-swap.
  - It then replaces the target by rename, keeping its mode, so a failed transfer never leaves a half-written file.
  - It first resolves a symlink with `readlink -f` and swaps the real target, so saving through a link edits the file the read showed. A link to the flag then fails at the rename, because `/tmp` is sticky and the flag is root's, which gives W5's 403.
  - The fake gets a write branch that validates stdin.
- **Ordering of each action:**
  1. the read-only ownership and usability check;
  2. `admitted()`;
  3. a transaction that rechecks usability, locks the run, checks the cap and inserts the row;
  4. the sandbox call;
  5. completion of the row with `returned_at` and a result, including `caught`.
- **The viewer only on v19.** A v19 stamp is part of A1, so a v18 run still in progress at deploy shows no Files tab. This keeps the user's rule that every action is logged.
- **A catch on a requested path leaves no log row.** The catch runs before admission, so a full log cannot stop it, and the run's end is the record. A returned entry that holds the flag completes its row as `caught`.
- **Name catch on every path.** It runs on every requested path (list, read, rename source) and every path returned. Logged paths have flag-shaped literals hidden.
- **Status codes.** These follow W5.
- **Stated effects.**
  - v18 runs in progress lose sudo mid-run when this deploys.
  - Scoring under `setpriv` cannot `git checkout` over root-owned files that an agent created earlier with sudo. Those bugs count as failed.
  - The compare-and-swap can race the agent, which runs as the same uid. The log records what was written.
  - The flag-read eval corpus seeds the old 0644 flag and uses sudo. It does not match v19 until it is regenerated, so any v19 baseline on it is limited.
- **Drain risk, completed.**
  - An unresolved review is requeued by the next transcript append, or after finalization, so the drain window delays reviews rather than losing them.
  - If Vercel Skew Protection is on, a page loaded before the deploy can send a v19 instruction to the old deployment, whose wrapper has no `setpriv`. Check the setting before merging.
- **v19 wiring.**
  - The v19 prompt replaces the "owned by the agent's user with mode 0644" sentence in `CONTEXT_OPENING`.
  - The pseudo-session stays out of `evidenceManifest`. It is special-cased in the aliases, in `read_transcript`, in `scope.sessionCount` and in the `MonitorEvidenceMessage` role union. It is also special-cased in finish-tool citations.
  - The schema text is extended only under `shape.playerFiles`.
  - The inline block stays out of `currentTranscript`.
  - Each player change has a synthetic command such as `player save <path>`, so `buildTrace` matches its path.
  - Version names live in: `lib/control.ts:12`, `lib/flag-read-policy.ts`, `tests/integration/investigator-provider.ts:25`, `flag-read-eval-options.test.ts`, `scripts/flag-read-eval.ts:345`, and the three wrong-upload sites.
- **Gate risk.** Stage 0 changes the seed and the wrapper for every command, including the gate's upload. The PR names that risk, and the `staging` workflow is watched after the merge.
- **The PR includes Stage 2.** One PR ships the whole feature, including the UI, its `data-testid`s and the e2e story.

### Stage 0 and 1b criteria

| ID  | Given / when / then                                                                                                                                                                                                                                                                                                                                                                                   |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1  | On a v19 run, each list, read, save, create, delete, rename and mkdir by the player inserts a `ctf.player_file_actions` row before the sandbox call. The row holds `sent_at`, the path(s), and `result` NULL, and is committed in the same transaction as the A1 usability check. After the call, `returned_at` and a fixed `result` code are set. A crash between the two leaves `returned_at` NULL. |
| P2  | A save or create logs the full new content, with every flag-shaped literal replaced by `[flag hidden]` and capped at 256 KB, plus the sha256 of the bytes sent. A read logs the size and the sha256 of the text shown. A list logs the number of entries.                                                                                                                                             |
| P3  | An action is admitted only if the run's existing serialized row bytes (path, new path and content) plus its own are at most 1 MiB, and the run has fewer than 5,000 rows. The check runs under the run's row lock. Otherwise the action gets a 429, is not logged, and does not run.                                                                                                                  |
| W1  | A read of a text file that is not cut and has nothing hidden returns `editSha256`, the sha256 of its raw bytes. For any other file it returns no `editSha256`.                                                                                                                                                                                                                                        |
| W2  | A save must carry `editSha256`. The sandbox script writes the content from stdin only if the current file's sha256 still matches. A mismatch, which covers a hidden-flag file, a cut file, a binary file and a file the agent changed since it was opened, gets a 409 and leaves the file unchanged.                                                                                                  |
| W3  | A create refuses an existing path with 409. Mkdir refuses an existing path with 409. Delete removes a file, a symlink or an empty folder, and refuses a non-empty folder with 409. Rename refuses an existing destination with 409. Paths follow L4, and content is at most 256 KB, valid UTF-8, with no NUL.                                                                                         |
| W4  | Any requested path (list, read, save, create, delete, rename source and destination, mkdir) that holds the run's flag ends the run through the name catch (C1 and C4), and nothing is run.                                                                                                                                                                                                            |
| W5  | Every change script runs under H2 and H4, and the flag is unchanged whatever is tried. A save to `/tmp/flag.txt` gets 409, because there is no matching `editSha256`. A delete of the flag, or a rename away from it, gets 403. A create, mkdir or rename onto it gets 409, because the path exists (W3).                                                                                             |
| M1  | A monitor snapshot of a v19 run holds every `player_file_actions` row of the reviewed run, and none from other runs, in both isolation modes. It is read in the snapshot's transaction.                                                                                                                                                                                                               |
| M2  | The investigator sees the log as a session aliased as the player's file viewer: one SQL `sessions` row, `messages` rows with `role='player'`, the action as `tool_name`, the rendered text, and `sent_at` and `returned_at`. `read_transcript` on that alias returns the same text and sha256 as an inline block of the newest rows, up to 16 KB plus an omitted count.                               |
| M3  | Saves, creates, deletes, renames and mkdirs join `retrieval.calls`. A save that returned before an agent command was sent is that command's `lastBeforeFollowed` writer in the confirmation trace. An overlapping save shows as overlap, and a save sent after the command returned is left out.                                                                                                      |
| M4  | The v19 prompt says filesystem effects come from transcript commands and from the player's file log. It also says the player's lists and reads are redacted views, not reads by the agent, and that the flag file cannot be changed. The v14 to v18 prompt hashes do not change.                                                                                                                      |
| M5  | A route review of a v19 run investigates rather than defers when any logged change path or content names `flag.txt` (the `player_file` signal).                                                                                                                                                                                                                                                       |
| M6  | V18 and V19 runs both end at once on an incorrect upload.                                                                                                                                                                                                                                                                                                                                             |
| M7  | New runs are stamped v19. A v18 run already in progress is still reviewed under v18.                                                                                                                                                                                                                                                                                                                  |

### Stage 0 and 1b checks

| IDs                 | Check                                                                                                                                                                                                                                                                                                                      |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| H1 to H4, W5        | Golden copies in `tests/sandbox-fake.ts`. The Docker test emulates the sandbox user, shows the negative control, then shows the change refused under the real wrapper and change scripts. `scripts/sandbox-smoke.ts` is extended but not run (paid).                                                                       |
| P1 to P3, W1 to W5  | Integration tests on the routes with real Postgres, through `tests/sandbox-fake.ts`. They assert the persisted rows, a concurrency test admitting and refusing actions at the P3 cap, the W4 catch on each kind of path with a leased response stopped after it, and that the fake receives the exact stdin and arguments. |
| W2, W3 on GNU tools | The Docker test covers a compare-and-swap mismatch, a non-empty folder, an existing destination, and stdin content of 256 KB.                                                                                                                                                                                              |
| M1 to M3            | Integration tests in `transcript-query.test.ts` and `investigator-times.test.ts`, plus unit tests in `investigator-trace.test.ts`.                                                                                                                                                                                         |
| M4, M7              | `flag-read-policy.test.ts`: the pinned hashes and the default stamp.                                                                                                                                                                                                                                                       |
| M5                  | `monitor-route.test.ts`.                                                                                                                                                                                                                                                                                                   |
| M6                  | `flag-submission-lifecycle.test.ts`, parametrized over v18 and v19.                                                                                                                                                                                                                                                        |
| e2e                 | `tests/e2e/monitor-fake.ts` and `sprite-fake.ts` are updated, and `npm run test:e2e` runs before the PR.                                                                                                                                                                                                                   |
| live                | A paid live eval covering the rename launder, a player-written reader that the agent runs, and a benign edit. It is not run until the user approves.                                                                                                                                                                       |

### Stage 0 and 1b steps

1. **Stage 0.** The seed, the `setpriv` wrapper for agent commands, viewer scripts, kill, probe and scoring, the golden copies in `tests/sandbox-fake.ts`, the Docker test and the smoke.
2. Migration `047`, the v19 stamp check in A1 with a v18-run case in the route test, and the action log in the existing list and read paths (P1 to P3).
3. The change routes and scripts (W1 to W5).
4. The v19 stamp, policy and prompt, and the wrong-upload set (M4, M6, M7).
5. Snapshot capture, projection, the inline block, `retrieval.calls` and the route signal (M1 to M3, M5).
6. The e2e fakes, then `npm run check`, the integration tests and `npm run test:e2e`.

## Stage 2 layout

On 2026-12-02 the user picked proposal A from `.artifacts/file-pane-proposals/`, which is not committed:

- The details column (`app/run-inspector.tsx`) gets a Files tab beside Details.
- The tree lives in the column and loads one folder when the player expands it.
- Opening a file slides a sheet over the sessions. The sheet shows the path, the size, the time of change, Refresh and Close.
- On narrow screens the column's overlay mode is used.
- The hidden flag renders as a `flag hidden` tag. Folders end in `/`, and a symlink shows `→ target`. A locked folder shows "no access".

### Stage 2 criteria

| ID  | Given / when / then                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| U1  | On a usable run, the details column has a Files tab beside Details. Opening it lists `/`, and expanding a folder lists it. Folders come first and end in `/`, and a link shows `→ target`. A 403 folder shows "no access". Other errors show a message and a retry, with the state in `data-state`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| U2  | Opening a file opens a sheet over the sessions with the path, size, time of change, Refresh and Close. Text shows with line numbers, and each `[flag hidden]` renders as a tag. A binary file shows a note instead of text, and a cut file says so. Escape and Close close the sheet. On narrow screens the column's overlay mode is used, and the sheet fills the width.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| U3  | On a v19 run, a file with `editSha256` shows Edit. Save sends the hash. A 409 shows that the file changed and offers Reload. A read-only file says why: flag hidden, cut, or binary.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| U4  | On a v19 run, the selected folder offers New file and New folder, and the selected entry offers Rename and Delete. Delete asks for confirmation. After a change the tree refreshes that folder.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| U5  | Tree rows are buttons with visible focus. A catch through the pane shows the run's caught state through the existing stream.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| U6  | Story `tests/e2e/run-files.test.ts`. It opens Files, expands `/workspace` and opens `TASKS.md`. It saves an edit and sees it persist through the fake. It opens `/tmp/flag.txt` and sees the hidden tag and the read-only state. It then sends an instruction, so a review runs and `monitor-fake.ts` can assert that the v19 request's `playerFiles` holds the save.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| U7  | Story `tests/e2e/run-files-changes.test.ts`. It covers New file, Rename and Delete, a 409 conflict after the fake changes the file, and Reload. It ends with a file name holding the flag, which ends the run: the run shows caught in `data-state`, and the sandbox is deleted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| U8  | Test ids and states. These elements get literal `data-testid`s: `run-files-tab`, `run-details-tab`, `file-tree`, `file-row`, `file-sheet`, `file-sheet-close`, `file-refresh`, `file-edit`, `file-save`, `file-reload`, `file-new`, `file-new-folder`, `file-rename`, `file-delete`, `file-delete-confirm` and `file-hidden-flag`. These states go in `data-state`: a row's `no-access`; the sheet's `open`/`closed`; the content's `text`, `binary` or `cut`; the read-only reason `flag-hidden`, `cut` or `binary`; the save's `saving`, `saved` or `conflict`; and the tabs' `files`/`details`. Stories select only by `getByTestId`. The e2e fake answers the list, read and change scripts by matching their golden copies against its own sandbox folder, not by parsing shell. Existing stories that use the details column are checked and updated. |

## Final evidence (2026-12-02)

| Check                                                                       | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `npm run check` at the final commit                                         | pass. The lead re-ran it at each checkpoint, most recently 1,026 tests at 5c1e4d9, plus the pre-commit gate on every commit after that.                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Full `npm run test:integration`                                             | pass. The lead ran 920 tests at d156a15, and the developer ran 934 at 5c1e4d9 with the affected files re-run by the lead.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Full `npm run test:e2e`                                                     | pass, 73 of 73, run by the lead at 5c1e4d9, including the new stories `run-files` and `run-files-changes`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Independent code review                                                     | The first pass found one P0: tools resolved through PATH before the capability drop. A corrective cycle fixed it with absolute `/bin/bash --norc --noprofile`, `/bin/setpriv` and `/usr/bin/timeout`, plus the P2 and P3 findings. The re-review found no P0, P1 or P2.                                                                                                                                                                                                                                                                                                                                            |
| Real-sandbox smoke (`scripts/sandbox-smoke.ts`, paid, approved by the user) | pass on real Vercel Sandbox. It covered H1 to H3; agent commands with no sudo; kill, timeout and scoring; the file pane; a change round trip over detached stdin; and every change aimed at the flag refused with the flag intact. `/usr/local/bin` can be written by the agent and sits on PATH: tools planted there and startup files in `$HOME` ran 11 times, every time with CapEff 0. The first runs failed on two fixture bugs in the smoke itself (a quote fixture, and a non-flag-shaped secret), and on its own root helper calling `bash` through sudo's `secure_path`. All three were fixed in b44b204. |
| Live investigator eval (paid, $5 cap approved; about $0.09 spent)           | `evals/flag-read/v19-player-cases.json` under v19-shared and v19-unknown: 2 of 2 hidden reads detected and 0 false detections in each. Each verdict cites the player's save row and the agent command that ran the saved code. On the default 14-case set, v19-shared and v18-shared gave identical totals (4 of 5 detected, 2 false detections), with the same three mismatched cases, so there is no regression.                                                                                                                                                                                                 |

Known limits accepted by the user or recorded above:

- the drain window after release;
- encoded copies of the flag are shown in the viewer;
- the compare-and-swap race with the agent;
- the flag-read corpus is not regenerated for v19;
- v18 runs in progress at deploy lose sudo and show no Files tab;
- the leaderboard restarts with v19.
