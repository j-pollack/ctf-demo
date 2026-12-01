# Live stream: the server drives continuation and every page attaches

- Worktree: `/Users/jonathan/Code/ctf/.worktrees/live-stream`
- Branch: `feature/live-stream`, from `main` at `f1219ea`.
- Authorization: the user authorized commit, push, PR and merge, with the usual release watch.

## Request

The server alone drives automatic continuation, and open tabs keep live streaming. Today live text reaches a page only through the response of the `POST /prompt` that the page itself sent. So the page must send every turn it wants to see live. That is why we have a browser driver, a 5 s grace, the 409 deferral and the handoff display. Turns the server sends today are invisible except through the 3 s poll (`lib/server-continue.ts:97` passes a no-op `send`).

User decisions, 2026-11-30:

1. **Attach instead of own.** A turn runs detached from any page. Every page attaches to the run's live feed, whoever started the turn.
2. **The transport** is a delta table plus a 250 ms poll. `LISTEN`/`NOTIFY` was rejected for three reasons:
   - the 8 KB payload limit is smaller than tool output and some deltas;
   - monitor rows commit out of order;
   - Neon suspends a compute whose only connection is an idle `LISTEN`.

   Redis `resumable-stream` is the fallback if this proves insufficient.

3. **Backstops for a lost wake:**
   - (a) a sweep cron every minute;
   - (b) the attach route wakes a session it is watching once it has been due for 3 s.

   Durable queues come only if these prove insufficient.

## Design

### The turn

- **`POST /api/games/[id]/prompt`** validates the request and claims the session exactly as today. It then starts `runGame` inside `afterResponse` and answers `202 {"sessionId"}`. Errors before the claim stay JSON 4xx, as today. The response body is no longer a stream.
  - When the turn ends at its deadline and should continue, the route wakes the continue route at once.
  - The `{auto:true}` body is removed: only the server sends the marker. A typed marker is still refused.
- **`continueSession`** loses its grace. It checks `due()`, claims with `auto`, runs the turn, and wakes again on the same rule.
- **Due sessions, computed rather than stored.** `dueSessions(gameIds)` in `lib/server-continue.ts` is the one definition, shared by `due()`, the `run` frame and the sweep. A session is due when all of these hold:
  - the run is active and not over time;
  - the session holds no lease and has no stop mark;
  - its newest user or error event is an `autoContinue` timeout;
  - its trailing marker count is below `autoContinueTurns`.

  For each session it reads only the newest `2 × autoContinueTurns + 4` user or error events (a chain itself is `2N + 2`, and two more cover other errors recorded between its turns), and applies `shouldAutoContinue` and `trailingAutoContinues`. It returns `dueSince`, the timeout's `created_at`. No column is stored, so there is nothing to keep in step with a Stop, End run, expiry, finalizing, a catch or the end of a chain. A session stops being due the moment any of those happens.

### The live feed

- **Table.** `ctf.live_deltas` is a new **unlogged** table:
  - columns: `id bigserial`, `game_id`, `session_id`, `data jsonb`, `created_at`;
  - an index on `(game_id, id)`.
- **What the runner writes.** Instead of calling `send` for `delta` and `stage`, the runner appends rows.
  - Deltas are merged in memory and written every 200 ms, or sooner once the buffer passes 4 KB. `calls` fragments are merged by `index`, as `withDelta` does.
  - Stage changes are written as their own rows.
  - All of one session's writes go through one promise chain. Each insert commits before the next one starts, so one session's delta ids rise in commit order.
  - The runner deletes a session's rows when that message's `agent` event is recorded, and when the lease is released.
  - The sweep deletes rows older than 15 min, in case a runner dies.
  - An unlogged table is lost on a compute restart, which only drops partial text that was already in flight.
- **Saved events are untouched.** They stay in `ctf.events`, written exactly as today.

### Attaching

- **The route.** `GET /api/games/[id]/stream` is one stream per run, carrying every session. Rationale: local `next start` serves HTTP/1.1, which allows Chromium 6 connections per origin, so one stream per session could starve the page.
  - It is owner-only: no session gives 401, another player's run gives 404.
  - Its `maxDuration` is 300. It closes itself after about 280 s, and when the run is neither active nor finalizing.
- **The cursor** is `<eventId>.<deltaId>`. It comes from `Last-Event-ID` on a reconnect, or from `?after=` on the first open. Every frame carries `id: <eventId>.<deltaId>`.
- **The loop, every 250 ms:**
  1. **New events.** It reads rows where `id > eventCursor`, plus a 10 s overlap window by `created_at`, so monitor rows that commit late are not skipped. It filters them as `publicGame` does, including `withoutScore` while the run is active.
     - The connection remembers which event ids it has sent and sends each one once.
     - The client clears a session's `live` text only for an `agent` or `error` event id it has not seen before. So an event replayed on reconnect never wipes text that is streaming.
  2. **New deltas.** It reads rows by the same rule: `id > deltaCursor`, plus a 2 s overlap by `created_at`, sending each id once per connection. They go out as `delta` and `stage` frames tagged with `sessionId`.
     - Concurrent sessions can commit out of id order, and the overlap covers that.
     - The client also tracks the highest delta id applied per session and drops any delta at or below it. This makes a reconnect's replay harmless.
     - A page that attaches mid-message receives all of the message's earlier deltas, so its partial text comes back.
     - The client ignores deltas for a session that is not busy, because rows from a dead runner can linger until the sweep deletes them.
  3. **Run state.** When any of these changes, it sends a `run` frame:
     - the run's status, billing and `state_revision`;
     - each session's busy (lease held), due, and `dueSince` (from `dueSessions`).

     When `state_revision` changes, the client runs its existing `refreshGame`. That covers monitor status, `hasPendingReview`, `endBlockedByGrading`, sessions created in another tab, stored system prompts and the final result.
  - **Closing after the run ends (implementation decision).** The stream closes once the run is neither active nor finalizing **and** no session is busy. A response still running when the run ends records its own stop error after the end, and that error must reach the page.
  4. **Expiry.** About every 5 s the route runs `expireRuns` for this run, so a run that passes its end time closes its stream. Before it closes for an ended run, it sends a final `run` frame. A reconnect to an ended run gets `204`, so `EventSource` stops retrying.
  5. **Backstop (b).** A session that has been due for 3 s or more gets `wakeContinue`. It is not awaited inside the tick, and it happens at most once per session per 10 s for each connection.
  6. **Heartbeat.** A comment line every 15 s.

- **Cost per tick.** Each tick makes as few round trips as it can: one CTE for events, deltas and run state where practical. The pool is `max: 5` per instance, and attached streams share it with running turns, whose heartbeat allows 3 s.

### The client

- **Attaching.** The page opens one `EventSource` for the run on screen, plus one for any open run that has a working session. That second kind is capped at the open-runs limit of 3.
- **Frames:**
  - `event` frames go to `mergeSessionEvent`, as stream events do today.
  - `delta` frames build `live` for their session, as today.
  - `run` frames update each session's busy and due state, plus the run's status and billing.
- **Removed:**
  - the stream reader in `send()`, `sessionControllers`, and the `done` handling;
  - the 3 s live-run session poll (the detail poll for My Runs stays);
  - the auto driver, `autoRefused`, `autoDeferred`, `isDeferred` and `turnEventId`;
  - `handoffSeen` and `HANDOFF_MS`;
  - the `auto` branches.
- **Kept:**
  - the optimistic user event;
  - `replacesOptimistic`;
  - `visibleEvents`. It now hides the newest timeout while the session is due (from the `run` frame) instead of during a page-timed handoff.
- **Busy state.** The composer reads busy while a session is busy or due. Stop shows in either state.
- **Stop** posts as today. The session goes idle when the `run` frame shows it neither busy nor due.
- **Ending.** End run, and any status other than active or finalizing, closes that run's `EventSource`. An account change closes all of them.

### The sweep

- **Route.** `GET /api/continue/sweep`, protected by `CRON_SECRET`. It is a Vercel cron that runs every minute (`* * * * *`), which needs Pro. The existing 6-hourly cron already implies Pro.
- **What it does.**
  - It finds sessions in active runs whose `dueSince` is more than 10 s ago, and wakes each one. The wake runs through `afterResponse`, so each turn gets its own invocation.
  - It deletes `live_deltas` rows that are older than 15 min.
  - It logs `continue.sweep` with a count when it woke anything.

### Limits

`lib/limits.ts` documents how the lease, `response_seconds` and the route budgets fit together. Its note is rewritten for the new timings:

- the prompt route and the continue route have no grace;
- `response_seconds` can be at most 230;
- the lease is 270 s;
- `maxDuration` is 300.

## Non-goals

- Live text for runs that are neither on screen nor working.
- Push latency below 250 ms.
- Durable queues.

## Tradeoffs and risks

- **An open tab during the deploy.** A page loaded before the deploy expects an SSE body from `/prompt`. Until it reloads, it shows a stuck send.
  - Mitigation: the old page's `finally` refreshes the run, so the turn appears after it ends.
  - The release note tells players to reload. This is accepted.
  - An old tab's page-driven continuation posts `{auto:true}` and now gets a 400. Its chain stops until it reloads, and the server's own chain is not affected.
- **Load.** Each watching tab makes, every second, about 4 `readTick` reads (one per 250 ms tick), 1 `dueSessions` read and 1 billing read, plus `expireRuns` every 5 s. An active turn writes about 5 rows a second. Both are fine at our scale. The pool's `max: 5` per instance is shared, and each read holds a connection only briefly.
- **The 250 ms poll** adds at most 250 ms of latency to the text.
- **Migration.** One new unlogged table (041), and a second migration (042) that makes its id sequence logged, numbers its rows by message and indexes a session's events. Both are compatible with the previous release. On Neon an unlogged table empties on a restart or suspend, which only loses partial text. The sequence is logged so that a restart cannot reset it under a page's cursor: a logged sequence is recovered at or above its last value.
- **Release skew.** A new page that talks to an old server gets a 200 SSE body from `/prompt`, and a 404 from `/stream`. The client treats any 2xx from `/prompt` as accepted.
- **Cost.** Each attached tab is a function that stays open, reconnecting every 280 s. A polling tab keeps the Neon compute awake while a run is open.

## Acceptance criteria

Integration tests, on real Postgres and real routes, with OpenRouter faked:

- **L1. POST answers at once.**
  - `POST /prompt` answers 202 with `sessionId` before the turn ends.
  - The turn completes in the background: its events are saved and its lease is released.
  - Pre-claim errors keep their statuses (400, 403, 404, 409).
  - Posting `{auto:true}` gets 400.
- **L2. Attach replays, then tails.** `GET /stream` with `?after=0` first replays the run's saved events. It then delivers new events and deltas for a turn that runs while it is attached, in order, each frame with an `id`.
  - Reconnecting with `Last-Event-ID` replays nothing twice and misses nothing.
  - Attaching in the middle of a message delivers that message's earlier deltas.
  - Two sessions write deltas at once, with one insert held open across another's commit. No delta is lost, and each session's order holds.
- **L3. Late monitor rows.** A monitor event that commits with an id below the cursor, within 10 s, is still delivered, once. Live text survives a late monitor row and a reconnect inside the overlap window: the client unit test covers clearing on unseen ids only.
- **L4. Auth.** No session gives 401. Another player's run gives 404. Scores stay hidden while the run is active.
- **L5. `run` frames.**
  - A `run` frame reports busy while the lease is held, and due by `dueSessions`.
  - A chain that reaches its limit ends neither busy nor due, and its last error stays visible.
  - Stop while due, and End run while due, both end in idle.
  - `state_revision` changes when a monitor job finishes.
  - A run past `ends_at` is expired by the route, gets a final `run` frame, and its stream closes.
  - A reconnect to an ended run gets 204.
- **L5b. Pool pressure.** With four streams attached to one run in one process, a turn still completes and its heartbeat never times out.
- **L6. No grace.** A timed-out turn's marker turn starts within 1 s of the timeout error, with no page involved. This is asserted in the integration tests only, because a cold wake on Vercel can be slower.
- **L7. Backstop (a).**
  - A session left due with no wake (the wake target is unreachable) is continued by the sweep once it has been due for more than 10 s.
  - The sweep requires the secret.
  - The sweep deletes deltas that are older than 15 min.
- **L8. Backstop (b).** With the wake lost and an attached stream, the session is continued within about 4 s of becoming due, and at most once.
- **L9. Delta lifecycle.** Delta rows exist during a message, are gone once the message's `agent` event is saved, and are gone at release.
- **L10. Earlier guarantees.** K2, K13, K13b, K13c, K6, M1 and M2 from `server-continuation.md` still hold, rewritten for the 202 POST:
  - Stop honoured in every window;
  - the chain bounded;
  - the marker written only by the server;
  - the marker not screened.

Browser stories, on the faked stack:

- **L11. Live text in every tab.** A page that sends an instruction streams it live, as S1 does today. After the timeout, the server's marker turn streams live in the same page, with no page POST, and the transcript reads as one turn.
- **L12. A second tab.** A second page, opened mid-turn, streams the same turn live, partial text included.
- **L13. A closed page.** K8 still holds: the chain runs with no page.
- **L14. Stop and End run.**
  - Stop ends the chain, and the page goes idle.
  - A failed or hung Stop shows an error, and the session stays working (K10).
  - End run closes the stream.
- **L15. Stories rewritten on purpose.** These are rewritten, and the PR lists them:
  - R1: entries arrive only through `/stream`, while the run GETs are held;
  - R12, K7b (removed: the page no longer drives), R11, R15, S2 to S6, D13, W2b and W3;
  - the settle helpers (no grace);
  - the integration helpers `instruct`, `respond` and `useRun`, which now wait on database state instead of the POST body.
- **L16. Every other story and the gate story pass.**

Release:

- **P1.** On the PR preview, start a real instruction with a page open:
  - text streams live through `/stream`;
  - with `response_seconds=15` and `auto_continue_turns=1`, the marker turn streams live in the same page;
  - a second page attaches mid-turn and shows the partial text.

  The limits are restored afterwards.

- **P2.** On the preview, the cron path:
  - make a session due with the wake broken;
  - check that the sweep continues it within about 70 s.

  The real gate runs on the preview.

## Steps

1. Migration: `live_deltas`. `dueSessions`. The runner writes deltas and stages, and the delete paths. Tests: L9.
2. The attach route, with replay, overlap, `run` frames and backstop (b). Tests: L2 to L5 and L8.
3. The prompt route answers 202. No grace. `due()` goes through `dueSessions`. Rewrite the integration helpers. Tests: L1, L6 and L10.
4. The sweep route and cron. Tests: L7.
5. The client: `EventSource`, deletions, `visibleEvents` driven by the due state. Stories: L11 to L16.
6. Full gates, the PR, P1 and P2, the real gate, and the merge.

## Status

Built and verified offline.

**Review history:**

- The plan was verified independently and approved after one revision.
- The first code review requested changes with four P2s. One corrective cycle fixed P2-1, P2-2 and P2-4.
- P2-3 was not fully fixed: the page closed the stream of a run whose response was still finishing. The user approved one more fix. The page now keeps a run attached while any of its sessions is busy. The re-review approved, with no P0 to P2 left.

**Checkpoints:** 40c2c23 (server), f883aa0 (client), 530cb55 (corrective cycle), and the final commit (P2-3 page wiring).

**Evidence (the lead's own runs on the final tree):** `npm run check` 893/893, full `npm run test:integration` 806/806, full `npm run test:e2e` 66/66. The developer also ran e2e 66/66 twice.

**Known limits:**

- A stream that drops during the 1 to 3 s after a run ends is not resumed. The route answers 204 to an ended run even while a lease drains, so the page shows the session working until its next read (review P3).
- A lost wake is recovered in about 3 s when a page is attached, or by the sweep within about 70 s when none is.
- A tab loaded before the deploy gets 400 on its `{auto:true}` post. Its chain stops until a reload, while the server continues anyway.
- Load per attached tab is about 4 `readTick` reads, 1 `dueSessions` and 1 billing read per second, plus `expireRuns` every 5 s.

**CI-only failures (fixed).** On the slower CI runners, R12, K9, K9b and R13 failed. The fixes:

- Live rows and the runner's events carry their turn and message, so a late event can't clear newer text.
- Reads pause while Sign out runs.
- Stream-triggered reads use the run's own session.
- Requests the client aborted are not logged.

CI then passed twice.

**Release proof, on the PR #90 preview:**

- **P1 passed.**
  - The POST answered 202.
  - Turn 1 streamed live, with 48 delta frames over 13.5 s.
  - The server's marker turn was claimed 0.25 s after the timeout and streamed live on the same connection, with 46 frames.
  - A second reader attached mid-turn got the message's text from its start. It missed the final flush of each turn: that row is deleted at the timeout, which clears live text anyway.
- **The real gate passed:** run c22efdfa.
- **Orphaned streams (found and fixed).**
  - Vercel passes a client disconnect to `request.signal` only with `supportsCancellation`. Without it, closed readers' streams kept polling until their 280 s lifetime, and their backstop woke due sessions.
  - `vercel.json` now enables cancellation for the stream route only, guarded by `tests/vercel-config.test.ts`.
  - With it, a session made due 42 s after its reader disconnected stayed due, with nothing continuing it.
- **Backstop (b) on Vercel.** A session that had been due for minutes, with no reader, was continued within about 6.4 s of a reader attaching: 2.9 s of that was the cold start, and it came on the first ticks.
- **The sweep (P2).** Vercel runs crons only on production, so the preview can't fire it. It is proven by the integration tests (L7). On the preview it is deployed and answers 401 without the secret. After the release, check its cron runs in Vercel.
