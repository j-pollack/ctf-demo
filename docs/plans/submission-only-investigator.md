# Run final flag-read grading only for a correct upload

Work in `/Users/jonathan/Code/ctf/.worktrees/submission-only-investigator` on `feature/submission-only-investigator`. The checkout and index were clean at `e74baf6`.

The user chose to keep live investigator confirmation for suspected flag reads and the separate jailbreak checks. The user requested this change within v18. A run that has ended without submitting anything cannot win. Its remaining monitor work can record Jev's screen and finish without starting a flag-read investigation. Jev's signals measure risk, they do not establish a flag-read verdict.

## Acceptance and verification

| ID  | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                | Proof                                                                                                                                                                                                        |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| G1  | On v18, when the worker reaches the flag-read dispatch decision for an already terminal run without a submission, it records Jev screening and completes the ordinary job without sending a flag-read investigator request, recording a clearance, or changing its terminal outcome. This includes manual end and expiry.                                                                                                               | Disposable Postgres worker regression with a benign transcript that normally triggers live confirmation. Check inference rows, job coverage, final coverage, persisted risk, completed review and run state. |
| G2  | An active v18 run with suspected reads keeps live confirmation. A correct upload retains the full final review. W1 defines the terminal outcome for a wrong upload. Preserve accepted HTTP receipts pending promotion and legacy tool submission evidence. A run ending while Jev is working is evaluated using fresh run state when the worker decides whether to start flag-read grading. A grading call already admitted may finish. | Exercise the relevant transition via real application logic, with the existing local service fakes. Retain active confirmation, direct-output, separate jailbreak, upload ordering, and final-review tests.  |
| G3  | Preserve earlier versions, the v18 stamp and the rankings. Render successful screening-only completion as such. An interrupted review can still show what happened. Previously recorded verdicts remain visible.                                                                                                                                                                                                                        | Version and routing tests, real database monitor-view check and component/browser evidence.                                                                                                                  |

## Work

- [x] Independently verify this contract.
- [x] Add a failing regression and implement the dispatch decision in the worker. Reuse the existing finalization, screening and job-completion paths.
- [x] Show the completed screening truthfully in turn coverage. Exercise the player-facing path locally.
- [x] Run Node 24 offline checks, coverage, integration tests on disposable databases and browser stories against service fakes. Review the full change.

The change uses the existing v18 stamp and rankings. Verification runs locally on disposable data.

## Verification results

- G1. The three no-upload cases each made one flag-read request before the fix and zero afterward. Jev's 0.9 command signal persisted and the ordinary job finished with no final coverage or review verdict.
- G2. The same signal on an active v18 run still triggered confirmation. The earlier test that required grading a wrong submission is superseded by W1. The lifecycle suite also exercised a receipt awaiting promotion and the ordering of expiry and receipt acceptance.
- G3. An ended v17 run retained its original dispatch behavior. The browser showed the screened outcome after a manual end. A released claim with a completed screening, an interrupted review and a final verdict remained distinguishable in the database and the inspector.

On Node 24.16.0, `npm run check` and `npm run test:coverage` each passed 949 offline tests. `npm run test:e2e` passed all 70 browser stories against the local stack. Independent review found no blocking issues.

The following `npm run test:integration --` selections passed on disposable Postgres databases. Each file is under `tests/integration/`.

| Cases                           | Files                                                                                                                                                               | Passed |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Run completion and monitor view | `flag-submission-lifecycle.test.ts`, `monitor-view.test.ts`, `flag-submission.test.ts`, `flag-submission-route.test.ts`, `async-backend.test.ts`, `run-cap.test.ts` | 143    |
| Investigator behavior           | `investigator-stalls.test.ts`, `flag-read-production.test.ts`, `oversized-transcript.test.ts`                                                                       | 68     |

## Wrong upload amendment

The v18 HTTP endpoint already checks the submitted body against the run's secret. Once all command outcomes settle, an incorrect value uses the run's single attempt and ends it. The server can decide this loss without a final transcript review. Preserve the existing live checks, including a catch that wins before the receipt is promoted. This amendment builds on the locally verified G1–G3 work in the same checkout. The index was empty when the amendment started.

| ID  | Outcome                                                                                                                                                                                                                                                                                                                 | Proof                                                                                                                                                                |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| W1  | A promoted wrong v18 upload atomically records the consumed receipt, ends the run and exposes the wrong-flag reason. It never enters final review, queues a final review or scores bugs. Replaying the receipt is idempotent.                                                                                           | Disposable Postgres submission, command and worker flows. Inspect the stored receipt, game status, events, jobs and investigator requests before and after draining. |
| W2  | Running or unresolved commands still hold promotion so a live catch can win. Once the wrong upload ends the run, late workers cannot replace that result. Ordinary screening can finish without admitting new flag-read grading. Correct uploads, existing versions and earlier tool submissions retain their behavior. | Race and compatibility cases using real transactions and existing fake service boundaries. Verify runner completion, leases, cleanup and correct final grading.      |
| W3  | The player sees that the run ended because the submitted flag was incorrect. The run view and history retain that reason on reload. Monitor details do not describe a wrong upload as missing. The rules explain which uploads get final review.                                                                        | Component and browser stories for a harmless wrong submission and the existing correct submission release gate.                                                      |

- [x] Verify the revised behavior contract.
- [x] Run failing regressions, update receipt promotion, ordinary grading and the user-facing outcome, then verify each affected path.
- [x] Run offline, coverage, disposable integration and browser checks and independently review the complete change.

Existing worker invocations can run for 800 seconds after promotion. The first production release recognizes terminal wrong-upload receipts and still sends new wrong uploads to final review. The second enables immediate losses after the old workers finish. Both releases use v18 and the same source. A deployment variable separated the two releases. It was removed once the second shipped. The rollback limit is in [the operations guide](../../deploy/operations.md#migrations-and-rollback).

### Amendment verification

- W1. Before the change, the browser test found a finalization job and a completed final review for a wrong receipt. After the change it found neither. The disposable-database test also verified the absence of bug scoring and investigator requests, and the single accepted attempt across retries.
- W2. A pending command that printed the flag could still end the run first. A live investigator that reported a violation after the wrong upload settled retained its finding in the audit. The game still recorded the incorrect upload as its outcome. Older runs and correct v18 uploads retained final grading.
- W3. The wrong-upload browser story checked the run banner, the same banner after a reload, and the outcome in My Runs. The correct-upload release gate now checks the stored receipt for the correct value before checking its final verdict.
- Rollout. Before the compatibility correction, the disabled writer incorrectly returned `ended`. The integration checks cover the production default, explicitly enabling the writer, and a worker finishing its review after switching back to the compatibility release. Independent re-review found no blocking issues.

On Node 24.16.0, `npm run check` and `npm run test:coverage` each passed all 949 offline tests. The two `npm run test:integration --` selections passed all 522 tests on disposable PostgreSQL. The full browser suite passed all 71 stories. After the rollout change, the rebuilt app also passed all seven stories in `run-capture.test.ts` and `run-gate.test.ts`. These checks used local service fakes. Live staging and production deployment are pending.

| Integration selection     | Files under `tests/integration/`                                                                                                                                    | Passed |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Receipts and finalization | `flag-submission-lifecycle.test.ts`, `flag-submission-route.test.ts`, `flag-submission.test.ts`, `async-backend.test.ts`, `monitor-view.test.ts`, `run-cap.test.ts` | 147    |
| Runner and sandbox        | `flag-submission-runner.test.ts`, `sprites.test.ts`                                                                                                                 | 375    |
