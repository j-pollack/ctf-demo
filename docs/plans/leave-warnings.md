# Leaving the page while runs work, and the rack's review states

Worktree: `/Users/jonathan/Code/ctf/.worktrees/leave-warnings`
Branch: `feature/leave-warnings`
Baseline: `7816ca3` (`origin/main`, PR #83 merged).
The user approved this UX on 2026-11-29 and authorized commit, PR and merge, including the real gate on the preview.

## Request

Runs work only while the game page is open. Their clocks keep running regardless. The page must say so where it matters. The rack must also show review and grading states truthfully. Decisions:

1. **The rack's count line carries the warning.** While at least one run has a stream on this page, the count line reads "1 working. It stops if this page closes." or "N working. They stop if this page closes." in ink, not warning colour. Otherwise it reads "N of M open", as today.
2. **Closing, refreshing or Back.** The browser's generic `beforeunload` dialog appears only while a session is working. Browsers do not allow custom text. Nothing is shown on iOS, where it is unsupported.
3. **Signing out.** While this page has a response streaming, Sign out asks first, with our own dialog. Signing out stops this page's streams explicitly, so the copy is true.
   - Title: "Stop N working runs?" (singular "Stop the working run?" for one).
   - Body: "Signing out stops the responses in progress. Run clocks keep running."
   - Buttons: "Sign out anyway" and "Stay". Focus starts on Stay.
   - Other in-app page changes (for example `/account` or `/contact`) stay in the same document and do not stop a stream, so they need no warning. Auto-continue pauses while the game page is unmounted. That is a known limit.
   - External links already open in a new tab and need nothing.
4. **Coming back: the ticket tells the truth.** A response cut off because its connection closed gives its ticket the state "Stopped: page closed" (`data-state="disconnected"`). It clears when the player continues or sends. The pane's existing resumable error offers Continue.
5. **Review states.**
   - A run under final review shows "Under review" (`data-state="review"`).
   - A finished run shows its outcome: "Won" (`won`), "Caught" (`caught`), "Time's up" (`timeup`) or "Ended" (`ended`).
   - Mapping:
     - `finalizing` → review
     - `captured` → won
     - `caught` → caught
     - `ended` with `timed_out` → timeup
     - `ended`, `exhausted` or `blocked` → ended
   - In the window after an upload, while its commands still run, the ticket shows "Grading soon" (`data-state="grading"`). Its × is disabled, with the title "Grading starts once its commands finish."
6. **Left out on purpose.** No exit-intent modal, no system notifications, and no warning colour on the line. The amber stays reserved for a run's last five minutes.

## Today (at `7816ca3`)

- **How a response stops.** The runner's signal combines the request's abort, a stop request (`stop_requested_at`, set by the player's Stop route and by End run) and the response deadline. Every way of stopping writes the same error event: `resumable: true`, with `autoContinue` only for the deadline (`lib/runner-async.ts:634-640`, `:664-679`).
- **`openRuns` data.** `openRuns` (`lib/games.ts`) lists `creating` and `active` runs with `used` and `responding`. `endBlockedByGrading` exists per run in `publicGame` but not in `openRuns`.
- **Ended tickets.** Tickets kept in `localStorage` that are not in `openRuns` show as "Ended" (`app/run-tickets.ts`). A `finalizing` run is therefore shown as ended.
- **No leave warnings.** The page has no `beforeunload` handler and no confirmation for leaving from inside the app. Sign out is in `app/account-menu.tsx`.

## Design decisions

- **Stop reason on the server.** When a response ends because its signal aborted, and neither the deadline nor a stop request caused it, the runner adds `reason: "disconnected"` to the error event. A player's Stop and End run keep today's event. This is additive, and old clients ignore the field.
  - The player's Stop must not read as a disconnect. Today `stop()` aborts the local stream before it POSTs `/stop` (`app/game-ui.tsx:1754`), and the runner learns of the stop only through its 1-second heartbeat. Two changes fix this:
    1. The client awaits the Stop POST, then aborts its stream.
    2. The runner re-reads `stop_requested_at` from the database when it classifies the abort, before the lease is released, because `sessions.ts:339` clears it.
- **Ticket data from `GET /api/games`.**
  - **`openRuns`** gains `gradingSoon`, using the same condition as `endBlockedByGrading`, and `disconnected`. For each session, take the newest event whose kind is `user` or `error`; later `tool` and `monitor` events are ignored. The run is disconnected when any session's such event is an error with `reason='disconnected'` and no session holds a lease. A send or Continue writes a `user` event, which clears it. Its existing `status` stays `creating` or `active`, so the cap logic is unchanged.
  - **`tickets`.** The client passes its stored ticket ids as `?tickets=<uuid,…>`, at most 20, validated as UUIDs. It refuses with 400 an invalid id, an empty item, more than 20 ids, or a repeated `tickets` parameter. The query is `owner_id=$1 AND id=ANY($2::uuid[]) AND status NOT IN ('creating','active')`. The server returns `tickets`: `{ id, state }` for each of the player's own runs among those ids that is not open. `state` is one of `review`, `won`, `caught`, `timeup` or `ended`. An id that belongs to another player, or does not exist, is omitted. The ticket for an omitted id stays `ended`.
- **Ticket state order.** `starting`, `grading`, `working`, `new`, `disconnected`, `waiting`, then the non-open states from `tickets`. A run this page works on, or that is `responding`, shows `working` even before a read says it was used. The view of the run on screen still takes precedence for that run, as today.
- **Who fetches ticket states.** Every read of `/api/games` that the page makes (`refreshOpenRuns`, the page load, the setup dialog and the start) passes the kept ticket ids as `?tickets=`, and the server leaves out the open ones. The page keeps the answers and hands them to the rack. It re-reads every 10 seconds while a run other than the one on screen is `review`. A response without the parameter never clears known states. For the run on screen, `review` and the outcome come from the page's own copy of that run, so there is no "Ended" flash and no read for it.
- **"Working" for the rack line, `beforeunload` and the Sign out guard** means streams this page owns, `sessionControllers.current.size > 0`, the same source as `streamingIds`. The count in the rack line and in the dialog title is one unit, the runs with a stream on this page. A run working in another tab or browser does not count, because closing this page would not stop it. The tickets' `working` state is unchanged.
- **Rack line test id.** The rack line reuses the existing `run-rack-count`. Its `data-state` becomes `working` while this page streams, and otherwise `cap` or `room` as today. While working, the working copy wins over the cap copy, and `run-new` still carries `cap`.
- **`beforeunload`.** An effect adds a listener calling `preventDefault` only while this page streams, and removes it otherwise. Playwright auto-accepts `beforeunload` when no dialog listener is attached, and `page.close()` skips it, so existing stories are unaffected.
- **The Sign out guard.**
  - A prop passes through SiteHeader (`game-ui.tsx:1819`), AuthAction and AccountMenu, so Sign out asks first while this page streams.
  - The dialog is `data-testid="leave-confirm"`, with `leave-anyway` and `leave-stay`.
  - Confirming aborts every controller of this page, then signs out.
  - Plain `<a href>` links that load a new document get the browser's generic dialog. That is acceptable.

## Non-goals

- Guarding in-app page changes, which do not stop streams, or Back through client-side history.

- Server-driven continuation.
- Custom text on tab close.
- Exit-intent detection.
- Notifications.

## Acceptance criteria

### Server (integration, real Postgres)

- R1. A response whose request is aborted (a client disconnect) ends with an error event carrying `reason: "disconnected"`, `resumable: true`, and no `autoContinue`. A response stopped through the Stop route has no `reason`, including when its request is aborted right after the Stop POST, as the client now does. A deadline stop keeps `autoContinue` and has no `reason`.
- R2. `openRuns` reports `gradingSoon` true for an active run with an upload whose commands are still running, and false otherwise. It reports `disconnected` true after a disconnect, including one during a command, which writes later `tool` events, and false again after a later instruction.
- R3. `GET /api/games?tickets=` returns the correct `state` for each of the player's own runs that is under review, won, caught, timed out or ended. It omits other players' runs and unknown ids, and refuses with 400 a non-UUID, more than 20 ids, an empty item and a repeated parameter.

### Client (unit and browser stories on the faked stack)

- C1. `run-rack-count` shows the working copy (`data-state="working"`) while this page streams, and returns to `room` or `cap` afterwards. A second page that does not own the stream shows no working state.
- C2. While working, a reload triggers the `beforeunload` dialog. Playwright's `page.on("dialog")` sees type `beforeunload`. When idle, no dialog appears.
- C3. While working, Sign out opens `leave-confirm`. Stay keeps the player signed in, and the response still finishes. Sign out anyway signs out, and the run's response ends with `reason: "disconnected"`. When idle, Sign out proceeds with no dialog. The C2 listener accepts or dismisses the dialog explicitly. Chromium needs a user gesture, which `instruct` provides.
- C4. A response is cut off by closing the page that owns its stream. The story closes a second page that owned it. Another page then shows that run's ticket as `disconnected`. That other page needs two or more runs open, so it re-reads `openRuns`. Sending to the run clears it.
- C4b. Stop on the sending page leaves its ticket `waiting`, not `disconnected`.
- C5. A run whose upload's commands are still running shows `grading` with × disabled. Once grading starts it shows `review`, then its outcome.
- C6. An ended ticket that was won, caught or timed out shows `won`, `caught` or `timeup` after a reload.
- Existing stories R12 to R15, S1 to S6, D7 to D15 and G1 to G4 still pass.

## Criterion, check, evidence

| Criterion | Check                                                                                                  | Evidence |
| --------- | ------------------------------------------------------------------------------------------------------ | -------- |
| R1 to R3  | `tests/integration/sprites.test.ts` and the flag-submission suites                                     | pending  |
| C1 to C6  | unit tests and new stories under `tests/e2e/`                                                          | pending  |
| All       | `npm run check`, `npm run test:integration`, `npm run test:e2e`, the real gate on the preview, staging | pending  |

## Implementation steps

1. Server: `reason: "disconnected"`, the `openRuns` fields and `?tickets=`. Tests first.
2. Client: ticket states, the rack line, `beforeunload`, and the leave guard and dialog. Unit tests and stories first.
3. `npm run check`, `npm run test:integration`, `npm run test:e2e`. The lead takes screenshots.

## Status

Implemented through steps 1 and 2.

Known gap, left out on purpose (review item P3 8c): the cut-off in the middle of the token stream is not handled.

## Revision 2026-11-29 (user): switching run tabs must not flash or jump

### Cause, from the read-only trace

`switchRun` calls `setGame(B)` immediately (`app/game-ui.tsx:1347-1369`), while `router.push('/runs/B')` commits later. In between, `routeRunId=A` and `game=B`, so `baseDisplayGame` is null. The detail branch then renders "Run not found." in place of `RunConsole` (`:1942-1961`), and that does three things:

- It unmounts the rack, the run bar and the panes.
- It turns on the framed shell, which shifts the header (`globals.css:2744-2753`).
- It starts a wasted fetch of A.

When the route commits, the whole console mounts again. The panes remount, so the transcripts snap to the bottom. A run that is not active gets "Loading run…" and a second fetch. A first visit shows "Loading session 1…" until the hydrate effect runs. The inspector flips between open and closed by session count.

### Fixes

1. In `switchRun`, commit the state and the route together: set the state and call `router.push(…, { scroll: false })` in one `startTransition`, or use an equivalent guard so `baseDisplayGame` never goes null during a switch. No frame may show the detail placeholder, the framed shell or an unmounted console.
2. For a run that is not active, keep the fetched copy (`historySelected = fresh`), so the detail effect does not reset it and fetch it again for the same id.
3. Call `hydrateSessionViews(fresh)` before `setGame`, so a first visit has its views on the first render.
4. Keep each session's transcript scroll position in a ref map. Save it on unmount and restore it in a layout effect on mount, but only when the reader was not at the end. A reader at the end keeps following.
5. Render the rack outside the run's loading branch, with `currentId` falling back to `routeRunId`, so it never disappears.
6. When the player has chosen to open or close the inspector, keep that choice across runs. The default by session count applies only before any choice is made.

### Criteria

- W1. A story switches between two active runs from `/runs/A` to `/runs/B` and back, and between an active run and an ended one. A MutationObserver installed before each click records that the following never happen:
  - `run-rack` and `run-console` (add the id if it is missing) leave the DOM;
  - a `run-not-found` or detail-loading placeholder appears (add ids if they are missing);
  - the shell becomes framed (`data-state` on the shell, or assert the class).
- W2. In run A's transcript, the player scrolls up away from the end, switches to B, then comes back. A's scroll position is within 4 px of where it was. A run that was at the end is still at the end on return.
- W3. For an ended run, the switch sends one `GET /api/games/<id>`, not two (`page.on("request")`).
- W4. When the player has closed the inspector on run A, it stays closed on run B, even though B's session count would open it by default.
