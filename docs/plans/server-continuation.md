# Server-driven continuation

- Worktree: `/Users/jonathan/Code/ctf/.worktrees/server-continuation`
- Branch: `feature/server-continuation`, from `main` at `953ff3c`.
- Authorization: the user authorized commit, PR, the real gate on the PR preview, and merge, with the staging, migrate and promote watch.

## Request

Runs keep working with the tab closed. Today the prompt route's runner signal includes `request.signal`, so a closed tab, a reload or Sign out stops the response, and the browser is the only thing that sends the automatic `Continue.` turns.

User decisions, 2026-11-29:

1. **Leaving.** Closing the tab or signing out no longer stops a response. PR #84's leave warnings come out:
   - the rack line "It stops if this page closes"
   - `beforeunload`
   - the Sign out confirmation
   - the "Stopped: page closed" ticket state

   A quiet note replaces them, telling the player that runs keep working when the page closes.

2. **Hybrid driver.** While a page is attached, the browser keeps sending `Continue.` as today, so the live text streams. When no page sends it, the server sends the next turn itself. The session lease admits one sender.

## Scope

- **A response outlives its request.**
  - Location: the prompt route.
  - Delete the `cancel` controller. The stream's `send` catch and `cancel()` only set a `closed` flag, which stops forwarding.
  - `runGame` gets the response deadline as its only abort signal. `request.signal` and stream cancellation no longer reach it.
  - The handler creates the run promise and calls `afterResponse(run.catch(logUnexpected))` synchronously, before it returns the stream.
  - The stream forwards events while it is open. Next 16's `after` runs even when the response doesn't complete, up to the route's `maxDuration` of 300.
- **Stopping.**
  - A response stops through:
    - the deadline
    - `stop_requested_at`, read by the 1 s heartbeat that Stop and End run already use
    - the run ending
    - the budget
    - a catch
  - The runner sets `autoContinue` only when all three hold:
    - the deadline fired;
    - no stop was requested, judged from `stopRequest` and also from a read of the session row's `stop_requested_at`, made just before the error is emitted while the lease is still held;
    - this response's instruction was recorded.
  - The row read is the query `disconnection()` runs today, kept as `stopRequested()`. It covers a Stop that lands between heartbeats just before the deadline, because the lease release clears `stop_requested_at`.
  - `instructionRecorded` is set after the user event's `emit` resolves. The catch path awaits `persistence.catch(() => {})` before reading it. A stop or a pre-prompt throw therefore never asks for a continuation. Before, the jailbreak screen or `signal.aborted` before `agent.prompt` could emit `autoContinue` with no `Continue.` recorded. The count never advanced, so a chain could run until `ends_at`.
- **Stop in the page.**
  - Stop posts the stop request and leaves the stream open. The stream ends through the server's stop error.
  - If the Stop request fails or times out after 5 s, the page shows an error on the session and the response is still shown as working. The player can press Stop again.
  - The page no longer aborts its own stream to stop a response, so a failed Stop is never shown as a stop.
  - When the stream ends with `done` after a Stop, `send()`'s `finally` ends the local stream as finished, not as "Stopping".
- **One rule for both drivers.**
  - `shouldAutoContinue`, `trailingAutoContinues` and `AUTO_CONTINUE_TEXT` move to `lib/auto-continue.ts`, and `app/` re-imports them.
  - The rule reads the session's newest `user` or `error` event and ignores `tool` and `monitor` events. That is the same rule `openRuns` uses for `responding`.
  - It requires an active run, a count below `autoContinueTurns`, and that newest event being an `error` with `resumable` and `autoContinue`.
  - Before, the page read `events.at(-1)`. After a release, a monitor review or an interrupted-tool event lands after the error, and that broke the chain.
- **Server chain.**
  - **Firing the wake.**
    - The prompt route and the continue route fire it, after `await runGame(...)` resolves. By then the lease is released and `done` has been sent.
    - `runAsyncGame` does not fire it. The smoke scripts and the integration tests call `runGame` directly.
    - It fires when the last `event` that went through `send` was an auto-continuable error, whether or not a page is attached.
  - **The wake.** It is a `POST` with the `CRON_SECRET` bearer token. Its target rules are the same as `lib/worker-wake.ts`: https, or http on loopback, with `redirect: "manual"` and a 5 s timeout. It never rejects. A failed wake logs `continue.wake.failed`.
  - **Target.**
    - Generalize `wakeTarget` to take a path.
    - The origin comes from `WAKE_ORIGIN` when it is set, and from `publicOrigin()` otherwise.
    - `MONITOR_WORK_URL` keeps working for the monitor.
    - `scripts/test-e2e.ts` sets `WAKE_ORIGIN` to the local app. The integration tests use a loopback `node:http` server that forwards to the route's `POST`, as `tests/integration/monitor-work-route.test.ts` and `monitor-drain.test.ts` do.
  - **Route.**
    - `POST /api/games/[id]/sessions/[sessionId]/continue`, with `maxDuration = 300`.
    - Secret-authenticated: a missing or wrong secret gets 401.
    - It validates the UUIDs: a malformed id gets 400.
    - It answers `202` at once and works in `afterResponse`.
  - **Work.**
    1. Wait `CONTINUE_GRACE_MS`, which is 5 s.
    2. Read the run and the session. If any of these holds, stop quietly with no `*.failed` log:
       - the run isn't active
       - it is past `ends_at`
       - the lease is held
       - `shouldAutoContinue` is false on the session's events
    3. Claim with `claimGameSession(id, sessionId, owner, undefined, undefined, {}, undefined)`. The owner comes from the row. This keeps the stored model, effort and system prompt. Eligibility is checked before the claim, because a claim clears `stop_requested_at`. A 404 or 409 from the claim is a quiet no-op.
    4. Run `runGame(game, AUTO_CONTINUE_TEXT, deadline, noop, { deadlineSignal: deadline })`, then wake again on the same rule.
  - **Bound.** Each server turn records a `Continue.` once its instruction is recorded, or it gives no `autoContinue`. The count therefore advances on every link, and the chain ends at `autoContinueTurns`, `ends_at`, the budget, a stop or a catch.
- **Watching pages.**
  - A page showing a session the server is running sees saved events through the existing 3 s poll. It gets no live token text for server-run turns.
  - When such a turn ends, the page's own auto-continue sends within the grace window and streams the next turn live.
  - Losing that race returns 409. An automatic send that gets a 409 is quiet: there is no message in the pane, and the session is not added to `autoRefused`.
  - The page records the id of the refused event in `autoDeferred` (session id to event id). It skips automatic sends while the session's newest user or error event still has that id.
  - A later timeout error has a new id, so the page drives the next link again.
  - Other refusals still end the page's chain as today.
- **Leave warnings replaced.**
  - Remove `app/leave-confirm.tsx` and its Sign out wiring in `site-header.tsx`, `auth-action.tsx` and `account-menu.tsx`. Remove the `beforeunload` listener.
  - Remove `reason: "disconnected"`, `disconnection()`, `openRuns.disconnected` and the "page closed" ticket state.
  - Where no page now aborts inference, remove `allowAbortedInference`.
  - The rack's working line becomes "1 working. It keeps working if you close this page." or "N working. They keep working if you close this page."
  - The line counts open runs that are responding (`openRuns.responding`, or this page's streams). The note goes off during a grace window, when nothing is responding.
- **Unchanged.** Admission, billing, the unused-run rule, End run, the leases, the monitor, and `autoContinueTurns` as the per-session limit.

## Non-goals

- A live attach stream for responses this page didn't start.
- Notifications, and continuing beyond `autoContinueTurns`.
- A cron backstop for a lost wake. A lost wake ends that chain. The page continues it when it next shows the run.

## Tradeoffs and assumptions

- **Unattended spend.** A closed tab can spend up to `autoContinueTurns` × `responseSeconds` per session, until the run's 30-minute cap or the budget. The page already spent this while open. The user chose it.
- **Vercel lifetime.** The faked stack runs `next start`, so the Vercel behaviour is proven on the PR preview (P1, P2).
- **End run race.** If a wake claims between `stopRunResponses` and End run's lock, End run answers 409 "Wait for this run to finish responding". The window is milliseconds and the player can retry. Accepted.
- **The 5 s grace** costs about 5 s of idle function time per server turn.

## Acceptance criteria

Integration tests, against real Postgres and real route handlers, with OpenRouter faked. The secret, the loopback wake server and the limits are set per test.

- **K1. A closed stream doesn't stop the response.** Given a response through `POST /prompt`, when the test calls `response.body.cancel()` and aborts the request, then the response still completes:
  - The session gets the fake's assistant events.
  - The lease is released.
  - No event has `reason`.
  - No error says "Response stopped".

  This rewrites R1 in `tests/integration/sprites.test.ts`.

- **K2. Stop stops.**
  - With the stream open or cancelled, setting `stop_requested_at` through the Stop route ends the response within about 3 s.
  - Its last error is resumable and has no `autoContinue`.
  - A stop and a deadline that both fire give no `autoContinue`. That includes a `stop_requested_at` set after the last heartbeat and before the deadline, and nothing continues it afterwards.
- **K3. The server chain.**
  - Setup: `response_seconds=5`, `auto_continue_turns=2`, and a fake that holds each response past the deadline. The client stream is cancelled.
  - The session gets exactly 2 `Continue.` user events, each followed by a run.
  - No third arrives within 10 s of the last chain's end.
  - A `monitor` event recorded after a timeout error does not stop the chain.
- **K4. The page wins the grace.** When a `Continue.` lands from the page within the grace window, the wake does nothing: no extra user event, and no `*.failed` log.
- **K5. Refusals.** The wake does nothing for each of these:
  - an ended or caught run
  - a run past `ends_at`
  - End run during the grace window
  - a 402 in a server turn (the run is `exhausted`, and the chain stops)
  - a newest user or error event that is a stop
  - a count already at the limit
  - a lease held by another sender
  - a session not in the run (404)

  And these return a status:
  - a missing or wrong secret (401)
  - a malformed id (400)

- **K6. No runaway.** A deadline that fires before the instruction is recorded gives an error without `autoContinue`, and there is no wake. Test it with the jailbreak screen's hold or a slow setup.
- **K7b. Losing the race sends once.** An automatic send that gets 409 posts to `/prompt` once per refused event, for the run on screen and for a run that isn't. A unit test covers the `autoDeferred` skip, and an e2e assertion counts the requests.
- **K7. The shared rule.** Unit tests for `lib/auto-continue.ts`: the newest user or error event, the trailing count, and a monitor or tool event after the error. The existing tests move with it.

Browser tests, on the faked stack:

- **K8. A closed page continues.** With `E2E_HOLD`, `response_seconds=5` and `auto_continue_turns=2`, start an instruction and close the page. The database shows 2 `Continue.` turns. A new page that opens the run shows them.
- **K9. No leave warnings.**
  - Closing or reloading while streaming shows no `beforeunload` dialog.
  - Sign out while streaming signs out with no dialog, and the response goes on.
  - The rack shows the working note while a run responds, including a run this page didn't start.
- **K10. Stop in the page.**
  - Stop ends a streaming response, and no `Continue.` follows within grace + 3 s.
  - A failed or hung Stop shows the error and keeps the response working.
  - These replace C4b and C4c.
- **K11. Stories changed on purpose.** These are rewritten to match, and the PR says so:
  - S6: an ended run gets no `Continue.` from the page or the server.
  - C1 to C6 and C3b, which are replaced by K9 and K10.
  - The settle helpers in `tests/e2e/auto-continue.ts` and R12's cleanup: "settled" also means nothing is left to continue, and they wait past the grace before they check again.
- **K12. The other stories pass.** R12, S1 to S5, D7 to D15, W1 to W5 and the gate story.

Release proof, on the PR preview's Neon branch:

- **P1. A closed page keeps the response.** Start a real instruction and close the page within 2 s. About 30 s later the session has assistant events after the user event, and its lease is released.
- **P2. The chain on Vercel.** Set `response_seconds=5` and `auto_continue_turns=1`, send a long instruction, and close the page. Within about 60 s there is a `Continue.` user event, a later agent or error event, and a released lease. Restore the limits afterwards. Then run the real gate on the preview.

## Steps

1. Move the rule to `lib/auto-continue.ts` with the user-or-error read, plus K7. Verify with `npm run check`.
2. Write K1, K2 and K6 so they fail. Then detach the prompt route, gate `autoContinue` on recorded and not stopped, and remove `disconnection()` and `reason`. Verify that they pass.
3. Write K3 to K5 so they fail. Then add the wake (`wakeTarget(path)`, `WAKE_ORIGIN`), the continue route, and the route-level wake. Verify that they pass.
4. UI:
   - Stop without aborting the stream, and handle a failed Stop.
   - Make an automatic 409 quiet.
   - Remove the leave warnings and the `disconnected` ticket state.
   - Add the note.
   - Update the unit tests: `leave-confirm`, `run-tickets`, `open-runs` and `run-rack`.

   Verify with `npm run check`.

5. Stories: K8 to K11. Verify with `npm run test:e2e`.
6. Gates: `npm run check`, `npm run test:integration` and `npm run test:e2e`. Then the PR, P1, P2, the real gate, and the merge.

## Revision after review (2026-11-30)

The code review found one P1. The user then chose a continuation marker over a draft that holds the chain.

### Stop during cleanup (review P1)

- **Problem.** A Stop that lands after the timeout error is emitted, but before the lease is released, is answered `applied: true`. Then `releaseSessionLease` clears `stop_requested_at`, and the wake continues the session.
- **Fix.**
  - `releaseSessionLease` no longer clears `stop_requested_at`. A claim already clears it.
  - `due()` in `lib/server-continue.ts` requires `stop_requested_at IS NULL`.
  - The lead checks every other reader of `stop_requested_at` so a mark that lingers after release changes nothing else.
- **K13.** A timed-out session with `stop_requested_at` set and no lease, plus a wake, gives no continuation. An integration test sets the stop between the emit and the release, or seeds that state.

### Continuation marker (user decision)

- **M1. Only the server writes the marker.** `AUTO_CONTINUE_TEXT` becomes `<machine_cont>continue</machine_cont>`.
  - The page sends `{ auto: true }` with no prompt text, and the prompt route substitutes the marker.
  - The continue route uses it directly.
  - A typed prompt equal to the marker, after trimming, is refused with 400.
  - An integration test covers the refusal and the substitution.
- **M2. The screen skips the marker.** The jailbreak screen (`screenTexts`, `refuseJailbreak`) does not screen the marker. The system prompt is still screened as today. The agent, the monitor, the investigator and admin views see the marker unchanged. A test asserts that no screen request is made for the marker's instruction text.
- **M3. The player's transcript reads as one long turn.** The player's session transcript hides these events:
  - each user event that is the marker;
  - each `error` event with `autoContinue` that is followed by a marker user event;
  - the newest such error while `shouldAutoContinue` holds, which is during the handoff. The session shows as working then.

  The error shows only once the chain stops, at the limit or when the run ends. Hiding is a pure function in `lib/auto-continue.ts` with unit tests. Stories assert the hidden events with `data-testid`/`data-state`, not wording.

- **M4. The count.** `trailingAutoContinues` counts marker events. An old `Continue.` breaks the count, which ends an old chain early. That is accepted.
- **M5. Interjecting.** Stop is how a player interjects. A draft no longer pauses the chain. The comment at the auto-continue effect says so.

### Stop during the handoff (plan reverification)

- **Problem.** No lease is held during the 5 s handoff, so `requestSessionStop` (`lib/sessions.ts`) answers `applied:false` and the wake continues the chain.
- **Fix.** For an active async run, `requestSessionStop` sets `stop_requested_at` whether or not a lease is held. This is safe:
  - release no longer clears the mark;
  - `due()` refuses when it is set;
  - the next claim clears it.
- **Updates that follow:**
  - Update the comment in `db/migrations/019-session-stop.sql`. Update the integration tests that expected `stop_requested_at` to be null after a release.
  - Accepted gap: another tab that is still auto-continuing can claim, which clears the mark.
- **K13b.** A Stop during the grace window gives no continuation. Stop's response says the stop was applied.
- **M3, the handoff in detail.** The handoff is a session whose newest user or error event is an `autoContinue` error, while `shouldAutoContinue` holds.
  - During it, the page shows the session as working and Stop is available. Stop ends the chain.
  - The handoff is bounded at grace + 15 s, measured from when the page first saw the error. If no lease or new turn appears by then, the page shows the error and treats the chain as ended.
  - A session in the page's `userStopped` set leaves the handoff display at once.
  - The composer stays usable during the handoff. A manual send's claim clears the stop mark and takes the session over.
  - The rack ticket and the rack note stay lease-based. They may show "waiting" for the few seconds of a handoff. This is accepted, because they read every 10 s.
- **M1 and M2, implementation notes.**
  - The prompt route and the continue route pass an explicit `auto` option to `runGame`. The screen is skipped on that option, not by comparing text.
  - `submissionVerdicts` leaves out `"instruction"` for an automatic turn, so `known` stays true.
  - The page's optimistic event for an automatic send carries the marker text, so it still replaces the saved event.

### Other review fixes

- K7b runs with `response_seconds=10` and a page delay of about 8 s. R11 runs with `response_seconds=60` and `auto_continue_turns=2`.
- K9 waits about 1 s after `page.close({ runBeforeUnload: true })` before asserting no dialog.
- `WAKE_ORIGIN` is honoured only when `VERCEL_ENV` is unset.
- Stale comments are fixed: `lib/types.ts` ("connection loss remain manual"), the D13 comment in `tests/e2e/run-rack.test.ts`, and the margin note in `lib/limits.ts`, which now also covers the continue route's 5 s grace (65 s margin).
- **Known limit, not fixed.** If a server turn throws after the claim but before it records the marker, the page's deferral stays set until a reload or a manual send. The server chain ends too.

## Status

Built and verified offline. The plan was verified independently and approved after three revisions. The code review requested changes once, then approved after the corrective cycle.

**Checkpoints:**

- 052efda: server half.
- aa89b57: UI half and stories.
- 9b5b059: marker and Stop fixes.
- The final commit adds the claim that refuses an automatic turn on a stopped session (K13c, the review's P3-1).

**Evidence (lead's own runs):**

- `npm run check`: 878/878.
- Full `npm run test:integration`: 781 tests, 779 passed. The 2 failures were the known `monitor-fan-out` Postgres deadlock flake under full-suite load. That file and `monitor-drain` together then passed 11/11 three times in isolation.
- Full `npm run test:e2e`: 63/63.
- After K13c: check 878/878 and `server-continue` 16/16.
- Developer runs: e2e 63/63 on two consecutive runs.

**Release proof, on the PR #89 preview:**

- P1 passed: the response ran on after its connection dropped, and the lease was released.
- P2 passed:
  - The server's marker turn came 5 s after the timeout. The chain stopped at the limit.
  - The monitor reviewed the marker turns as allow, with suspicion 0.02.
  - The model answered a marker turn by continuing its task and never mentioned the tag.
- The real gate passed, run 055f6e82.

**Known limits:**

- The rack ticket and the rack note can read "waiting" for a few seconds during a handoff.
- A page whose run is off screen does not hide the server's later turns.
- A server turn that throws after its claim, before it records the marker, leaves the page's deferral set until a reload or a manual send.
- The handoff timer's fallback has a unit test only.
- Stop during a handoff is tested at integration level only.
- The prompt route accepts `{auto:true}` without checking `shouldAutoContinue`. Such a turn only uses up the player's own count.
