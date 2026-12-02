# Turn coverage in the ended-run monitor view

Branch `feature/monitor-turn-coverage` in `/Users/jonathan/Code/ctf/.worktrees/monitor-turn-coverage`. Base `089dcf7` on the v18 preview. Initial index and checkout clean.

## Behavior

The owner wants session progress and verdicts by the numbered agent replies in the transcript. The view describes the scope of a transcript snapshot. It does not audit the individual messages in model prompts. An allow or catch is a decision about the snapshot. A catch does not identify the offending turn unless the recorded reason does so.

| ID  | Observable outcome                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Check                                                                                         |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| T1  | An ended session shows the turn boundary of the last allow and the extent of later screening without a verdict. Any remaining turns have no recorded screening. A session with turns and no reviews still shows its coverage. Zero turns never invents turn 1.                                                                                                                                                                                                                                                                                                    | Component and route tests, browser story                                                      |
| T2  | The primary display is in transcript order and uses turn numbers. Repeated attempts on the same boundary carry no extra turn or failed-attempt rows. A later allow resolves an earlier incomplete screen. A later incomplete attempt cannot erase an existing verdict. Keep catch reason, explicit inconclusive result and classifier-only allows distinguishable.                                                                                                                                                                                                | Component regressions with duplicate and missing results                                      |
| T3  | Turn numbers match the session transcript. Use the worker's scoped classifier event for its frozen transcript and the current append-only epoch. A catch event with a run-wide turn number, another session, a superseded epoch or missing metadata must never supply a boundary. Translate raw assistant ordinals to player turns using the runner's rules for errors and retained partially written replies. Use recorded total turns. Older unmappable verdicts may say the turn was not recorded. Do not invent coverage on the current transcript from them. | Real Postgres route test, including a conflicting catch event, failed replies and legacy rows |
| T4  | A block describes a catch on the transcript through the given turn, not a separate judgement on every turn. A recorded screen at turn zero is identified as before the first reply. Preserve relevant verdict reasons and available classifier scores as secondary information. Any risk chart uses transcript turns rather than attempt ordinals. The access check still requires an ended run and its owner.                                                                                                                                                    | Component, route and existing access tests                                                    |
| T5  | In the real ended-run browser flow, opening details identifies the session by turn coverage and the verdict. Active-run details never show the new data.                                                                                                                                                                                                                                                                                                                                                                                                          | Browser story with literal test IDs and meaningful state                                      |

## Implementation and verification

- [x] Confirm behavior with the user and inspect the source of the event, job epoch and session turn count. Read the local Next client component guide.
- [x] Verify this contract independently before edits. The verifier confirmed the source of the frozen turn and requested a check against the stored session total. Plan and review use GPT-6.2 Astra at high reasoning. Implementation uses GPT-6.2 Sol at medium reasoning.
- [x] Add a failing regression, then implement in the monitor view query, types, display, chart and their existing tests. Add small focused helpers only for coverage and its rendering where useful. Preserve other details. Keep owner-only, ended-run access and service requests unchanged.
- [x] Run the offline checks, test coverage, relevant Postgres integration tests and browser suite on disposable local services. Review the complete diff and record results here.

The feature excludes individual investigator prompt evidence, policy changes, deployment and changes to accounting. Direct display of stored errors is unnecessary. No production or preview mutation is required.

## Verification evidence

The original panel failed the coverage regression with zero turn outcomes. The browser selector check also found both new controls missing. Tests exercise repeated reviews at one turn, a later allow, a scoped catch and the difference between missing evidence and an unfinished screen.

- T1, T2 and T4 have component regressions, including the explicit inconclusive result, turn zero, classifier-only allows, late failed refreshes and unavailable historical boundaries. A 390-pixel Chromium layout check showed turn 71 unresolved before a later allow through turn 89. After the allow, the same view had no unresolved suffix or horizontal overflow.
- T3 and the access checks passed in a real disposable Postgres database. The complete integration coverage run passed all 842 tests. Tests include a block event carrying the run-wide turn, a foreign session event, mismatched totals, a rewritten transcript and incomplete review persistence.
- T5 covers a captured run and a caught run through Run Details in Chromium. The captured-run story checks the displayed boundary against the stored session turn count. The caught-run story checks for the visible block wherever it occurs in the session.

The final offline gate and offline coverage run each passed 932 tests. Line coverage was 51.67% offline and 66.91% on the integration suite. Scope and access review found no outstanding high- or medium-priority issues after correcting the failed-refresh notice, the turn-zero chart and how a failure before screening affects the remaining turns.

A read-only check of preview run `5F5160D0` rendered four final allowed boundaries, at turns 112, 75, 89 and 2 respectively. The local rendering used the normal monitor view for this run.

All 68 browser stories passed in a single isolated run against the final build. An earlier overlapping build interfered with the browser harness. The clean run used one harness and one disposable stack. The final diff also passed independent re-review. The change targets the v18 preview on draft PR #101.

## Plain-language outcomes

The wording update uses the same feature checkout and branch, based on `6fb7d5c` with a clean worktree and index. The destination is the existing v18 preview PR. The lead owns this contract, verification and preview delivery. Implementation uses GPT-6.2 Sol with medium reasoning. Independent plan and code review use GPT-6.2 Astra with high reasoning.

- [x] P1. Put the turn range before a complete sentence in both the summary and the expanded view. The three completed outcomes read “The monitor found no rule violation.”, “The monitor found a rule violation.” and “The monitor finished checking but couldn’t tell whether a rule was broken.” Keep the recorded reason for a violation. Preserve decisions through the entire snapshot, the unresolved suffix, before-first-reply and unknown-turn cases.
- [x] P2. Use “Waiting for review.” for known queued work and “The monitor is checking these turns.” for current work with a live claim. Use “The review was interrupted. A retry is scheduled.” only for a confirmed retry. Distinguish new work or later retries from old attempts. Jobs can be queued or claimed before an attempt row exists. Bind activity to the current session, epoch and supported snapshot boundary, or describe it at session level if only that is known. A newer allow resolves the outstanding range. A missing decision with insufficient lifecycle evidence needs a factual neutral sentence.
- [x] P3. If a review stopped before a decision, say so. For the recorded upstream 402 specifically say “The AI service rejected the request before the monitor could decide.” Where appropriate a scheduled retry can follow that explanation. Derive narrow, allowlisted state from stored records. Internal errors, credentials and claim identifiers stay server-side. Keep owner-only, ended-run access and the existing review policy.
- [x] P4. Prove rendering and grouping with unit tests, status provenance with disposable Postgres through the real route, and the displayed sentences in the existing captured and caught browser journeys. Run the offline, integration and browser checks. Verify representative output at mobile width. The update needs no schema migration, provider calls or changes to the investigator.

### Review panel layout

- [x] L1. In the run inspector, each session header gives its number and turn count. While collapsed it previews the relevant ranges and outcomes on separate rows. Opening the session leaves one visible copy of each result, paired with its range. A violation still opens the session automatically. A session with no reviews still explains what happened.
- [x] L2. Give turn ranges a compact, consistent place and render verdicts and reasons in readable prose. Separate rows with space and a rule. Distinguish a violation with text as well as color. Preserve all approved sentences, risk metadata and the original chronological order.
- [x] L3. Verify the panel at 320px and 390px and in the desktop inspector. Check wrapping, horizontal overflow, native keyboard disclosure and focus, and the actual visible copy in closed and open sessions. Save representative screenshots. Extend the captured and caught browser stories for the disclosure and visible outcome.

This refinement uses the same worktree and ownership as the wording change. The UI developer also owns the related selectors in app/globals.css. The lead owns browser stories and the final viewport checks. Use the existing prose font and native disclosure.

Opening the previous panel showed the same verdict twice at all three test widths. With the updated panel, Chromium showed one visible copy in each disclosure state. Enter and Space toggled the panel without moving keyboard focus. The 320px and 390px phone overlays and the 320px desktop inspector column wrapped a long unbroken reason without horizontal scrolling. The captured and caught browser journeys exercise the actual inspector and the captured session's stored turn count.

When a new turn arrives during a worker's last claim, the later snapshot can still be queued when the worker stops. The session should report the stop without assigning it to a turn unless the stored snapshot predates or coincides with the last claim. The follow-up integration regression adds a player-visible reply after that claim.

The regression reproduced an incorrect stop at turn 3. After the correction, the real owner route reports the earlier proven stop at turn 2 and omits the turn when the claim time is missing or turn 3 arrived after the claim. All nine monitor-view integration tests passed on the corrected code. Independent review closed the attribution finding.

The full local offline gate and coverage run each passed 938 tests. The full Postgres run passed 844. The local browser suite passed all 68 stories before the visual refinement. All three captured, ended and caught browser journeys passed again on the final layout and attribution fix.

### Group matching verdicts

This revision starts at `961e0bf` in the clean registered worktree `/Users/jonathan/Code/ctf/.worktrees/monitor-turn-coverage` on `feature/monitor-turn-coverage`. The destination is the existing v18 preview. The request supersedes the earlier requirement to show investigator reasons in the coverage panel.

- [x] G1. For an ended session with matching cumulative verdicts through turns 36, 39 and 85, the preview and expanded coverage show the verdict once through turn 85. Differences in review route, score and narrative do not create rows. A changed verdict remains visible. A later different verdict still describes the full snapshot it judged. Keep before-first-reply, unknown turn, current activity and uncovered suffix distinct. Each risk chart point retains its own turn.
- [x] G2. The turn coverage reports the verdict or review status. Remove investigator-authored explanations and per-attempt routing and risk metadata from those rows. The monitor-view response omits the transcript review narrative, including the catch-event fallback. Previously stored records and established catch classification remain valid.
- [x] G3. Verify the screenshot example, a change of verdict, and historical data with component and real route regressions. Update the captured and caught browser stories to exercise the visible outcomes. Verify at phone and desktop inspector widths before publishing.

Implementation uses GPT-6.2 Sol at medium reasoning. Independent plan and full-diff review use GPT-6.2 Astra at high reasoning. The UI developer owns grouping, markup, the related styles and component tests. The API developer owns the monitor-view projection, DTO and integration regression. The lead owns browser journeys, verification and preview delivery. Worker decisions and stored audit records are outside this presentation change.

The caught banner and Run details can repeat the same transcript investigator block text from the public game's catch reason or a monitor event. G2 also covers those player-facing render paths. Retain the existing player-facing cause, session and turn, and preserve authored messages for distinct checks. The presentation developer owns the affected banner and inspector rendering and their tests. The classifier's separate second-look evidence is outside the transcript review narrative.

Chromium reproduced the three original verdict rows at phone widths of 320px and 390px and in the desktop inspector. The updated panel showed one verdict through turn 85 at all three widths, with each individual score still plotted. The captured-run browser story confirmed that two distinct recorded review boundaries produce a single visible row. The caught-run story checked that the stored investigator narrative stays out of the row and the outcome banner.

The final offline check and coverage run passed 943 tests. The disposable Postgres suite passed 844 tests, including the monitor-view response and historical catch fallback. Independent review verified that a stop before the first reply stays distinct until a later allow, and that corroborated historical command catches keep their action-stage heading.

All 68 local browser stories passed. After the two historical edge-case corrections, the three captured, ended and caught stories passed again on the final build.

### Match Run details styling

The style refinement starts at `2a59321` in the clean `/Users/jonathan/Code/ctf/.worktrees/monitor-turn-coverage` worktree on `feature/monitor-turn-coverage`. The reference is the live run inspector's Spend and Rules sections, session disclosures and classifier chart. The existing v18 preview is the destination.

- [x] S1. Use the inspector's monospace face, type hierarchy, disclosure affordance, flat paper surface, dividers and spacing. Place the session title and turn total on the same header line. Keep the range visually distinct above its verdict and use the existing violation color. Compare computed typography with adjacent inspector content and inspect the panel in context.
- [x] S2. Preserve wording, grouping, disclosure behavior, visible keyboard focus and a comfortable touch target. Check a long status and multiple sessions at 320px, 390px and in the 320px desktop sidebar, with both open and closed sessions. Check wrapping and single visible verdicts.
- [x] S3. Verify the existing captured and caught browser journeys against the changed appearance and run the offline checks. No changes to monitor decisions, public data or game behavior are needed.

The implementation scope is local CSS and minimal presentation markup if needed. The lead owns browser verification, screenshots and the preview. Implementation uses GPT-6.2 Sol with medium reasoning. Independent verification and review use GPT-6.2 Astra with high reasoning.

In Chromium and WebKit, the session titles and adjacent chart disclosure both computed to 14px in the inspector's monospace family. Verdicts matched Spend at 13px in either disclosure state. Both engines kept visible focus after Enter and Space, and wrapped the long verdict without horizontal overflow at 320px, 390px and in the desktop sidebar. Phone headers have a 44px minimum. The desktop header uses 32px. The full offline check passed 943 tests and independent visual review found no outstanding issues.

The captured-run browser story verified the verdict's font in both disclosure states against the game console. The caught-run story verified that the open session fits its container. Both passed on the updated build.
