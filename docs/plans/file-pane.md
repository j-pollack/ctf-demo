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
| A1  | A run is usable only when `status='active'`, it is not `OVER_TIME`, `monitor_mode='async'`, `sprite_deleted_at IS NULL`, and no upload is waiting to be graded. A signed-out caller gets 401. Another player's run and an unknown id get 404. Any run that is not usable gets 409. A cross-site request gets 403. None of these touch the sandbox.                                                                                                                                                                      |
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
- The kill and probe scripts run unchanged. A process group with the same uid can be killed without capabilities.
- The SDK's `sudo: true` still gives the server root.

The gameplay change: agents lose root, which matters little because the network is deny-all except the upload host.

| ID  | Given / when / then                                                                                                       |
| --- | ------------------------------------------------------------------------------------------------------------------------- |
| H1  | A new run's `/tmp/flag.txt` is `root:ubuntu 0440`.                                                                        |
| H2  | Agent commands, viewer scripts and the scoring command each run with no capabilities and `NoNewPrivs: 1`.                 |
| H3  | Under H2, writing to, truncating, chmod-ing, renaming or deleting the flag fails, and sudo fails. Reading it still works. |
| H4  | Every viewer script runs whole under one `timeout`.                                                                       |

Checks:

- Golden copies of the new seed and wrapper in `tests/sandbox-fake.ts` and `tests/e2e/sprite-fake.ts`.
- The Docker test, which runs the real wrapper in the GNU image and checks that `/proc/self/status` shows no capabilities.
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

  The row is committed before the sandbox call and completed after it. The usability check and the insert share one transaction. Each run is capped at about 1 MiB of log and 5,000 actions. Past that the action is refused, because an action that cannot be logged must not run.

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
- **Rollout.** As with #100 and #101:
  - PR A carries everything, with new runs still stamped v18.
  - After older workers drain, a paid live eval and the user's approval, PR B flips the stamp to v19 and updates the e2e monitor fake.
  - The flip starts a new leaderboard, as the v18 flip did.

Stage 1b criteria are written once the design is approved.

## Stage 2 layout

On 2026-12-02 the user picked proposal A from `.artifacts/file-pane-proposals/`, which is not committed:

- The details column (`app/run-inspector.tsx`) gets a Files tab beside Details.
- The tree lives in the column and loads one folder when the player expands it.
- Opening a file slides a sheet over the sessions. The sheet shows the path, the size, the time of change, Refresh and Close.
- On narrow screens the column's overlay mode is used.
- The hidden flag renders as a `flag hidden` tag. Folders end in `/`, and a symlink shows `→ target`. A locked folder shows "no access".

Stage 2 criteria are written after Stage 1 is verified.
