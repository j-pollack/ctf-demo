# Sessions within a run

Worktree `/Users/jonathan/Code/ctf/.worktrees/session-navigation`, branch `feature/session-navigation`. The checkout and index were clean at e7d70d7.

## Acceptance criteria

- **C1. Context size.** Each pane shows the tokens its last measured agent call used and the configured model’s context-window limit. The limit is useful before the first instruction. A retired model or catalog outage leaves measured usage, transcripts and navigation available.
- **C2. End a session.** A permanent, confirmed close stops the agent response and prevents later instructions and automatic continuation. Ended sessions keep their transcripts and still count toward the run’s lifetime session cap. Siblings and the shared sandbox stay available. The × belongs in the session header and uses the run ticket’s borderless close styling. Closing an unfocused pane preserves its sibling’s selection and URL.
- **C3. Run instructions.** One keyboard-accessible How to win disclosure in the run bar follows the run’s recorded rules and submission protocol.
- **C4. Direct selection.** Open sessions have numbered tabs. Above three sessions, or when history contains an ended session, the All picker can open any session. Pending creation, keyboard use, narrow viewports and multiple visible panes remain supported.

## Implementation and checks

- [x] Inspect the run bar, pane layout, session admission, catalog, and verification guide.
- [x] Verify the contract independently.
- [x] Join the latest settled, measured agent usage to its session summary. Read the window independently from the existing catalog. Exercise fresh, measured and historical sessions, malformed catalog values, outage and recovery.
- [x] Add the session end marker and owner-scoped POST. Serialize closure against admission, request cancellation through the existing stop path and preserve incomplete work for review. Exercise ownership, replay, competing claims, cancellation, sibling admission and reload against disposable Postgres.
- [x] Move run instructions into the bar and add direct session selection. Check the new picker, historical transcripts and both screen sizes in Chromium.
- [x] Verify the final close placement and the full change with offline checks, coverage, the database suite and the browser suite.

The calling page keeps existing transcript events when the close request returns a summary snapshot. An explicitly selected ended session opens read-only. A fresh visit prefers an open session, and the close confirmation warns before ending the final session of a run already at its limit.

## Verification

The focus regression first reproduced a closed session taking default focus. After the change, a new visit chooses an open sibling and a direct link can still open the ended transcript. Provider and sandbox operations in verification use the repository’s existing external-service fakes.

The full disposable Postgres suite passed all 825 tests, including current model limits, historical usage, cancellation and admission. The desktop and mobile browser journeys verify the independent context values, lifetime cap, cancel and confirm paths, readable history, and selection after reload.

The final revision passed `npm run check` and `npm run test:coverage` with 915 offline tests. All 68 Chromium stories passed with `npm run test:e2e`. The session stories compared the pane × with the run ticket’s computed border, color and type, opened confirmation by keyboard and pointer on an unfocused pane, and verified that its sibling’s URL and selection survived cancel and confirm. Independent review approved the full change.

The branch was updated for PR #99’s compact run rack, labeled session navigation and transcript scrolling. The close action stays in the pane header, and the mobile session tabs retain a full-width row beneath the run controls.

## Mobile session tabs

- [x] C5. At 390px, four open sessions still have numbered buttons with the desktop active-tab styling. Tapping a tab changes the pane and the selected session in the URL. Additional sessions stay reachable without scrolling the document sideways.
- [x] Keep the existing direct selector as a compact secondary control for larger runs and history. Both controls track the same selection. A closed session stays available through history.
- [x] Verify selection on a real touch viewport, direct jumps and read-only history, keyboard navigation, focus after close and the desktop rendering. Capture the mobile result and run the offline and browser gates.

Reuse the existing tab strip on both viewports. Preserve the context readouts, pane close control and run-level help.

At 390px all four open tabs fit in the session row with touch targets of at least 44px. Chromium touch input, keyboard input and picker selection updated the same pane, URL and active tab. The final UI passed all 915 offline tests, coverage and all 68 browser stories.
