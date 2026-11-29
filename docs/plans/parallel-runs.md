# Open runs work in parallel

Worktree: `/Users/jonathan/Code/ctf/.worktrees/parallel-runs`
Branch: `feature/parallel-runs`
Baseline: `f563085` (`origin/main`, PR #82 merged).
The user authorized PR, a real gate on the preview, and merge for this work (2026-11-29).

## Request (user, 2026-11-29)

1. Runs that are not on screen must auto-continue, so open runs work at the same time. The browser drives it: every session of every open run continues while the game page is open. Continuing with the tab closed is a separate follow-up.
2. The play screen must make clear that several runs can run at once. The user chose the "run rack" design below.
3. Returning to a run while it is responding shows garbled live text until the next agent event. Fix it.

## Today (at `f563085`)

Findings from reading `app/game-ui.tsx`. Line numbers are at the baseline.

- **Per-session state.** `sessionViews` holds `events`, `live`, `busy`, `pending` and `draft`. `sessionControllers` are tagged by run. All of this is kept per session across runs.
- **Per-run state.** `game`, `busy` and the deck (`shownIds`) cover only the run on screen. `autoContinues` and `userStopped` are cleared whenever `game.id` changes (`:667-671`).
- **`receive()` drops off-screen frames.** It returns early for any frame of a run not on screen (`:1402`). So `live` keeps the partial text from before the switch. On return, new deltas are appended to that stale partial and the middle is missing, which is the garbled text. The next agent event clears `live` (`:1432`). Every `setGame` inside `receive` already checks the run id (`:1419`, `:1449`, `:1473`, `:1490`).
- **Auto-continue reaches only shown sessions of the run on screen.** The effect (`:1096-1118`) returns unless `isExecutionView` holds, `game` is set and `busy` is false, and it loops over `shownIds` only. `send()` is bound to the run on screen: it reads `game.id`, `summariesFor(game)` and `game.monitorMode`.
- **Server signal.** The prompt route's deadline (`responseSeconds`) ends a response with an error event carrying `resumable: true` and `autoContinue: true`. `shouldAutoContinue` (`:91-100`) checks the run's status, the counter against `autoContinueTurns` and that last event.
- **Data on runs off screen.** The client has `openRuns` (id, status, createdAt, endsAt, used, responding) plus the session views of streams this page started.
- **Switcher.** An "Open runs:" strip appears only with two or more open runs. Tabs are numbered by start order and renumber when an older run ends. New run and End run sit together in the run bar. On mobile, the run bar's time overlaps its buttons.

## Design decisions

### Live text and off-screen streams

- Remove the "run on screen" condition from `receive()`'s guard. The request, epoch, owner and controller checks stay. Off-screen frames then update that session's view (`live`, events, stage), and only per-session state changes. The finalizing branch and every `setGame` keep their run-id checks.
- When a run comes back on screen, its views are already current. Reloading after `cursor` stays as it is.

### Auto-continue across runs

- **Sessions covered.** Every session whose response this page started, in any open run, on screen or not, shown in the deck or not, continues on the server's `autoContinue` signal. The limit is `autoContinueTurns` for each session, as today.
- **Run on the view.** `newSessionView(run, summary)` (`app/session-ui-state.ts:149`) stores `runId` and `monitorMode` on `SessionUIState`. `send(sessionId, auto)` reads the run from the view. It takes the system prompt change from `view.systemPromptDraft` and `view.systemPrompt`, not from `summariesFor(game)`. No separate map and no `done`-payload bookkeeping.
- **Eligible sessions.** A session is eligible if `sessionRequests.current.has(id)`, meaning this page sent to it, or if it is a shown session of the run on screen. The second case keeps today's behaviour after a reload. After a reload, runs off screen do not continue, because the page has no stream and no poll for them.
- **Continue condition.** The run's status comes from `game.status` for the run on screen. For any other run it comes from its `openRuns` entry with `status==="active"` and `endsAt > now`. The server's refusal is the backstop: a refused auto send ends that session's chain. `shouldAutoContinue` is reused, given that status and the view's events.
- **Counters.** The count is read from the session's transcript: the number of trailing `Continue.` user events in `view.events` since the last other user event (`trailingAutoContinues`). So every browser and every reload agree on it, and a run switch cannot reset it. A manual instruction is another user event, so it starts the count again. The page keeps one set only, of sessions whose automatic send the server refused, which ends their chain until the player sends. `userStopped` stays per session, and Stop still blocks a chain. Neither is cleared on a switch. Session ids belong to one account, so the owner-change effect does not clear them.
- **Gates.** The count is the transcript's, and `send` adds the optimistic `Continue.` event once its guards pass, so a guard can't use up a turn silently. The global `busy` gate (starting a run) defers an auto send to the next pass and does not cancel it. A session that is busy, unconfirmed, has a draft, or has a controller or pending entry is skipped, as today.
- **Ending a run.** Auto-continue stops when the run ends, whether by End run, the time cap, an upload or a catch. A run that is not active (see the continue condition) is never continued.
- **Render cost.** GameUI has no `memo`, so every delta re-renders it. That is acceptable at three runs. Batch deltas per animation frame only if profiling shows lag.
- **Non-goal.** A closed tab continues nothing. That is the server-driven follow-up.

### Run rack (the user's choice)

This works within the existing identity: the monospace face, the sage and olive palette, and boxes outlined in rule colour. One new element carries the change.

- **Tokens.** These are the existing variables plus the olive that the switcher already uses:
  - `--paper` #eef1e9
  - `--panel` #e5e9de
  - `--ink` #20281f
  - `--muted` #616b58
  - `--line` #cad1c2
  - olive #557b1d
  - a card fill #f7f9f3
  - the last five minutes of a run's clock use the existing warning ink #b63d0b, and nowhere else.
- **Structure.** A rack row sits between the header and the run bar, on `--paper`. It has one slot per allowed run (`openRunsPerPlayer`) and is visible from the first run. It is left aligned, slots are equal width with a maximum of about 240 px, and the gap is 8 px.
  - **Lead-in.** "Your runs" on the left, and "2 of 3 open" right-aligned in the rack row.
  - **Ticket.** One per open run, as a button:
    - Its title is the run's short id, the same 8 characters as in the run bar and My Runs. It does not renumber when another run ends. Tickets are ordered oldest first.
    - It shows a status word and its time left (tabular).
    - A 3 px clock bar along its foot fills with time used over the run's 30 minutes.
    - States, each in `data-state`:
      - `starting`: "Starting"
      - `new`: "Needs an instruction"
      - `working`: "Working", with a blinking `▍`. This is the only ambient motion, and it is static under `prefers-reduced-motion`. `working` comes from the session views that carry the run's `runId`, which are current now that off-screen frames apply. It falls back to `openRuns.responding` for runs this page hasn't streamed.
    - The 1-second clock tick lives inside the rack component, so GameUI does not re-render every second.
      - `waiting`: "Waiting for you"
  - **The ticket on screen** is filled with `--panel`, has an ink border on three sides and no bottom border. It overlaps the rack's bottom rule by 1 px, so it reads as the tab of the run bar below. It carries `aria-current="true"`. The other tickets are filled with the card colour and have a `--line` border.
  - **Empty slots.** The first empty slot is the start control: a button with a dashed `--muted` border reading "+ Start a run". It keeps `data-testid="run-new"` and its `data-state` of `ready`, `unused` or `cap`. When it is disabled, its title gives the reason, and the unused case says "Send your new run an instruction first". Other empty slots are dashed placeholders with no text, which show the capacity. At the cap there are no empty slots. `run-new` is still rendered, disabled with `data-state="cap"`, as a small control beside the lead-in count, which reads "3 of 3 open. End one to start another." The release gate's `startRun` waits for `run-new` and reads its `data-state`.
  - **Run bar.** New run leaves the run bar. End run, Report and Details stay. The run bar's label reads "Run" and the short id, which matches the ticket.
  - **Mobile, at 390 px wide.** The rack scrolls horizontally, with tickets at least 150 px wide and the ticket on screen scrolled into view. The run bar's stats wrap without overlapping the buttons. Fix the current overlap.
  - **Accessibility.**
    - The rack is a `nav` labelled "Your runs".
    - Tickets are real buttons with visible focus.
    - The status word is text, not colour alone.
    - The clock bar is `aria-hidden`, because the time is in text.
- **Test ids.**
  - `run-rack` on the rack.
  - `run-ticket` on each ticket, with `data-state`.
  - `run-ticket-time` on each ticket's time.
  - `run-new` stays.
  - `run-switcher` and `run-switcher-tab` are retired, and their stories are moved to the new ids.

## Non-goals

- Continuing with no page open.
- Server or monitor changes. Admission and End run are unchanged.
- Several runs on screen at once.

## Acceptance criteria

### Streams and auto-continue (browser stories on the faked stack)

- S1. Live text.
  - The OpenRouter fake gains `E2E_SLOW`. It streams a self-checking reply (`w01 w02 … w60`) in pieces about 250 ms apart and stops on abort.
  - The live entry gets `data-testid="transcript-live"` (`app/session-pane.tsx:124`).
  - The player switches from A to B in the middle of the deltas, then back. After one more delta, A's live text is a prefix of the full reply and longer than it was before the switch.
  - After the agent event, the entry equals the full reply.
- S2. Off-screen auto-continue.
  - Set up `E2E_HOLD` with `response_seconds=5` and `auto_continue_turns=2`, as R12 does, declaring `expectServerFailure` for each timeout.
  - Start it in run A, then switch to run B.
  - Without returning to A, the database shows A's session gets 2 `Continue.` user events.
  - After the last timeout's error lands and the lease is released, a further 5-second wait shows the count unchanged.
- S3. Simultaneous. During S2, an `E2E_CHAT` response in run B runs and finishes. B's user and agent events fall between A's first user event and A's last error event.
- S4. Off-deck session. A run has a second session. The player sends it a hold, then focuses session 1 at a width where the deck shows one session. The hidden session auto-continues.
- S5. Counters survive a switch. After S2's chain in A reaches its limit off screen, the player switches back to A, and no third `Continue.` follows within 5 seconds. Today's clear on `game.id` change would send one. A manual send then starts a new chain of 2.
- S6. Ended runs stop. Run A is off screen with an auto-continuable response pending. Its `ends_at` is moved into the past with SQL. Watching `page.on("request")` shows the page sends no `POST /api/games/<A>/prompt` for 8 seconds after that.
- Existing R12 (single-run auto-continue) and R13 to R15 still pass.

### Run rack (unit and browser)

- D1. With one open run and a cap of 3, the rack shows one ticket and two empty slots. The first empty slot is `run-new` with `data-state="ready"`.
- D2. A ticket's `data-state` follows the run: `new` before an instruction, `working` while a session responds, `waiting` after. The ticket on screen has `aria-current`.
- D3. At the cap there are no empty slots, the count text says the cap is reached, and `run-new` is rendered disabled with `data-state="cap"`. An unused run gives `data-state="unused"`.
- D4. The run bar has no New run. End run still works.
- D5. Ticket titles are short ids and stay the same when another run ends.
- D6. Under `prefers-reduced-motion: reduce`, the cursor does not blink. This is checked with a unit test on CSS and markup or with a Playwright emulation.
- D7. At 390 px the bounding boxes of `run-time-left` and `run-end` do not intersect, and the rack's `scrollWidth` exceeds its `clientWidth` with three runs open. This is asserted in a story. The lead also reviews screenshots at 1280 and 390 px.

## Criterion, check, evidence

| Criterion | Check                                                                                                     | Evidence |
| --------- | --------------------------------------------------------------------------------------------------------- | -------- |
| S1 to S6  | new stories in `tests/e2e/run-open-together.test.ts` or a new `run-parallel.test.ts`; R12 to R15          | pending  |
| D1 to D6  | `tests/run-bar.test.ts`, `tests/open-runs.test.ts`, a new rack test, and the stories moved to the new ids | pending  |
| D7        | lead screenshots at 1280 and 390 px                                                                       | pending  |
| All       | `npm run check`, `npm run test:integration`, `npm run test:e2e`, the real gate on the preview, staging    | pending  |

## Implementation steps

1. Streams. Change `receive()`'s guard and write S1 first. Verify with S1 and R13 to R15.
2. Auto-continue across runs. Add the session-to-run map, `send` with a run, kept counters and the effect over every session this page started. Write S2 to S6 first.
3. Run rack. Build the component, CSS, run bar changes and mobile fix, with unit tests first. Move the stories and the gate helper (`tests/e2e/run.ts`) to the new ids.
4. `npm run check`, `npm run test:integration`, `npm run test:e2e`. The lead takes screenshots.

## Revision 2026-11-29 (user): tickets stay, close with ×, stable order

- **An ended ticket stays.** When a run ends while this page is open, whether by the time cap, End run, an upload, a catch or final review, its ticket stays in the rack in place. It gets `data-state="ended"` and a status word such as "Time's up" or "Ended". It no longer counts toward the cap, so an empty "+ Start a run" slot can appear beside it.
- **Close with ×.** Each ticket has a × button: `data-testid="run-ticket-close"`, with an accessible name such as "End run B4115680" or "Close run B4115680".
  - On an open run it opens the End run confirmation dialog (`run-end-confirm`), and confirming ends the run. The ticket then stays as ended.
  - On an ended ticket, × removes it from the rack with no confirmation.
  - The × is a separate button beside the ticket's select button, never nested inside it.
- **The run bar's End run button is removed.** The × replaces it. Stories and `tests/e2e/run.ts` helpers that used `run-end` move to `run-ticket-close` on the ticket of the run on screen. D4 and D7 then refer to the × or `run-ticket-close` in place of `run-end`.
- **Stable order.** Tickets keep the order in which this page first saw them: open runs oldest first on load, and new runs appended on the right. A status change, a switch, an end or a refresh never reorders them. Only closing an ended ticket removes it, and the tickets after it close the gap.
- **Kept in the page.** Ended tickets live in page state only. A reload shows only open runs, and nothing is stored on the server.
- **Criteria:**
  - D8. A run that times out off screen keeps its ticket, in place, with `data-state="ended"`. A start is then allowed, and the new ticket appears to its right.
  - D9. × on an open ticket opens the confirmation. Cancel leaves the run active. Confirm ends it, and its ticket stays as ended.
  - D10. × on an ended ticket removes it with no dialog. Other tickets keep their relative order.
  - D11. Ticket order is unchanged after a switch, a status change and an end. Assert the sequence of short ids.

## Revision 2026-11-29 (user): the browser keeps the tabs

This replaces "Kept in the page" above.

- **Storage.** The rack's ticket list, the ordered run ids including ended tickets not yet closed, is kept in `localStorage` under a key that includes the signed-in user's id, so accounts never share tabs. Nothing is stored on the server.
- **Merge on load.**
  - Stored order comes first.
  - A stored id that is in `openRuns` shows as open.
  - A stored id that is not in `openRuns` shows as ended.
  - Open runs missing from storage are appended oldest first.
- **What leaves storage.** Closing a ticket removes its id. Signing out or switching accounts reads the other account's key, never this one.
- **Bounds.** The stored list holds at most 20 ids, dropping the oldest ended ones. Invalid or unparsable stored data is ignored and rewritten.
- **D12.** An ended ticket survives a reload in place. Closing it and reloading leaves it gone. A second account in the same browser does not see the first account's tickets.

## Behaviour when the player opens a second browser

- **Tickets.** The new browser has no stored tickets, so it shows every open run from `openRuns`, oldest first. Runs that ended elsewhere appear only in My Runs.
- **Old browser still open.** Its streams and auto-continue chains go on there. The new browser shows those runs as `working` from `openRuns.responding`, refreshed every 10 seconds. The run on screen shows its entries through polling, with no live deltas.
- **Old browser closed.** Its responses stop and become `resumable` without `autoContinue`, as today, so nothing continues. Those runs show `waiting`.
- **Both browsers open.** If both try to continue one session, the server's lease admits one. The other gets a 409, which ends that session's chain in that browser. The count is the transcript's, so a second browser that shows run A, and a reload of A, continue from the count the first browser reached and never start a chain of their own.
- **D13.** A story opens a second browser context for the same member while run A's auto-continue chain runs in the first, and shows run A there. The second context lists every open run. Across both contexts, and after a reload of A once the chain has ended, A's session gets no more `Continue.` user events than `auto_continue_turns`.

## Status

Built and verified as described above, including the revisions. Known limits, left out on purpose:

- A run under final review (`finalizing`) is not in `openRuns`, so its ticket reads as ended.
- Closing a ticket for a run on screen whose upload is waiting to be graded is blocked only for the run on screen. For another run the server refuses, and the page shows its message.
- A response that ends off screen does not reconcile its session with a read of the run: the stream's own events are what the page has until the player returns to the run.
