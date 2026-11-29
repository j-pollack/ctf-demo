# Deployment and operations

## Environment

| Service        | Configuration                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Vercel         | Set the server-only values in [.env.example](../.env.example) for Production and Preview, except `FASTMAIL_API_TOKEN` and `CONTACT_EMAIL`, which are Production only. Give Preview a separate `BETTER_AUTH_SECRET`. Set `BETTER_AUTH_URL` to the production origin in Production. Leave it unset in Preview so Better Auth accepts the deployment and branch hosts supplied by Vercel. Keep credentials out of `NEXT_PUBLIC_` variables. [vercel.json](../vercel.json) runs the functions in `pdx1`, next to the Neon project in `aws-us-west-2`. Sending an instruction makes dozens of queries in a row, so a function in another region adds a cross-country round trip to each.                                                                                                      |
| Monitor worker | The monitor worker runs inside the web app, at `/api/monitor/work`, on Vercel Functions with Fluid compute and `maxDuration` 800. It reads the web app’s variables, so `DATABASE_URL_UNPOOLED`, `OPENROUTER_API_KEY` and the `CTF_` limits need no second copy. Set `CRON_SECRET` for Production and for Preview, each with its own value. The route and every wake use it as a bearer secret, and a Preview without it cannot wake its worker.                                                                                                                                                                                                                                                                                                                                          |
| Fastmail mail  | Set `FASTMAIL_API_TOKEN` and `CONTACT_EMAIL` for Production only, so previews send nothing. The token needs the Email and Email submission scopes and can read and send all mail in its Fastmail account. Before promoting a change to the mail code, run `npm run smoke:fastmail -- send <outside address>`. It sends the notification, then a reply to that address, and prints a thread id. Reply to that mail from the outside account, which must not be on this Fastmail account. Then run `npm run smoke:fastmail -- read <thread id>`, which fails with the condition that does not hold. Then run `npm run smoke:fastmail -- reply <thread id> <outside address>`, which sends a second reply the way the panel does and checks that it joined the thread. It never runs in CI. |
| GitHub Actions | Set production migration secrets `DATABASE_URL_UNPOOLED`, `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL`. Optionally set `ADMIN_EMAILS`. The staging workflow uses the secret `NEON_API_KEY` and the variable `NEON_PROJECT_ID`. The `promote` job uses the secret `VERCEL_TOKEN` and the variables `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID` and `PRODUCTION_ORIGIN`.                                                                                                                                                                                                                                                                                                                                                                                                                            |

The monitor worker is woken by a request from the app to its own public address, so Production and Preview need no extra network setup. The web app’s public flag receiver has separate origin, egress and rate-limit requirements. [Flag submission guide](flag-submission.md)

## Release order

Merging a pull request into `main` deploys it. Nobody runs a deploy command.

- A ruleset on `main` requires a pull request, the checks `ci` and `e2e`, and a branch that is up to date with `main`. It forbids force pushes and deleting the branch. Nobody can push to `main` directly. The only bypass is an admin merging a pull request.
- After the merge the steps below run by themselves. From the merge to the live site takes about ten minutes.
- The site's footer shows the first seven characters of the commit each deployment runs, linked to the commit. Production, staging and every preview show their own.
- A failed release leaves the previous version serving. See "Finishing, repeating or undoing a release" below.

1. GitHub Actions runs `ci` on pull requests and pushes to `main`. It runs offline checks, disposable Postgres integration tests and a production build with synthetic settings. A second job, `e2e`, drives Chromium against a locally started build with faked Resend and display-name services. The [staging check](#staging-stack-and-the-staging-check) runs one story on real services beside each release. [CI workflow](../.github/workflows/ci.yml) · [Verification guide](../docs/verification.md)
2. After a successful push build on `main`, the `migrate prod` job checks out that SHA and runs setup against production. The `ci` workflow must pass first, including its `e2e` job. Production migrations run serially while the previous release serves traffic. Keep automatic migrations compatible with the serving release. Keep the new code compatible with the previous web release too, because a release that stops before promotion leaves the new schema under the old web deployment. Coordinate destructive schema or accounting changes separately. [Production workflow](../.github/workflows/migrate-prod.yml)
3. The `promote web` job finds the production deployment Vercel built for the SHA and waits for it to be ready. It reads which deployment serves the production domain and refuses to continue when that deployment's commit is not an ancestor of the new commit or cannot be read. It then sends read-only requests to the new deployment's own URL. The pages `/`, `/rules`, `/rank`, `/contact` and `/signin` must answer 200 with their page test id in the HTML. `/api/leaderboard` must answer 200 with an `entries` array, `GET /v1/end` must answer 405, and an unauthenticated `POST /v1/end` must answer 400 there. When those pass, it sends `POST /v10/projects/<project id>/promote/<deployment id>` once and reads the domain's alias every 3 seconds for up to 2 minutes until it serves the new deployment. The job then repeats the checks on the production origin, where `POST /v1/end` must answer 401. A step after those checks reads the project with `rollbackInfo=true` until Vercel's alias job for the promotion is final, then sets `autoAssignCustomDomains` to `false` and reads it back. If the promotion does not finish or the live checks fail, the job sends `POST /v9/projects/<project id>/rollback/<deployment id>` for the deployment that served before, unless the domain still serves it, and the job fails. A failure of the setting step fails the job but does not roll back a release that is live and passed its checks. The job needs `VERCEL_TOKEN` to belong to a user whose role may promote and change project settings. This needs Vercel's **Auto-assign Custom Production Domains** setting turned off, so a push to `main` builds a production deployment and leaves it staged. It has been off since 2026-11-27. To read it, call `GET /v9/projects/<project id>` and look at `autoAssignCustomDomains`. While the setting is on, Vercel moves the domain itself once the checks in the project's Deployment Checks list pass, and the job reports `already-serving`. When the lookup finds that and the setting reads `true`, the job fails without having checked the live site. Vercel counts a skipped check as passed, so that list is not a substitute for this job. [Release scripts](../scripts/release-deployment.ts) · [Release checks](../scripts/release-check.ts)

A Vercel preview build migrates its own Neon branch before building. Setup fails if the URL points at the known shared `vercel-dev` endpoint. A preview runs its own monitor worker from the same build. Vercel runs crons only on production, so a preview relies on wakes alone and a missed wake there waits for the next one. [Preview build](../scripts/vercel-build.ts)

### Finishing, repeating or undoing a release

- **Finish a stopped release.** Fix the cause, open the workflow run and choose **Re-run failed jobs**. Do not choose **Re-run all jobs**, which migrates again and repeats the staging check. The `promote web` job also reads the production domain again, so a release that was promoted meanwhile reports `already-serving`. To finish by hand, take the deployment URL from the `new_url` line in the log of the step "Find the new deployment and decide", run `node --import tsx scripts/release-check.ts <deployment URL> deployment`, and then run `vercel promote <deployment URL> --scope <team>` with a logged-in CLI, or send the `POST` above. After any promote by hand, read `autoAssignCustomDomains` and turn it off if it reads `true`, with `PATCH /v9/projects/<project id>` and the body `{"autoAssignCustomDomains":false}` or in the project settings. The next good release also replaces a stopped one, because it promotes its own build.
- **A failed `staging` job.** Do not re-run the release run. Dispatch `staging` on `main` for that commit instead, because a re-run can cancel a waiting release and fails as not a fast-forward once a later release has moved `staging`. **Re-run failed jobs** on a release run now re-runs a failed `staging` job as well.
- **Re-run an older release.** Re-running `promote web` for an older release after a newer release stopped before promotion puts the older web code under the newer schema and worker. The compatibility rules above cover this case. If a newer commit already serves, the job refuses.
- **When the job reports `already-serving` and a check fails.** The new build went live without this run, so the site is broken now. The job summary names the serving deployment id. Roll back by hand as described below, using the id of the last good deployment from Vercel's deployment list.
- **Undo a release.** The migration stays. Roll the web deployment back with `vercel rollback <deployment id or url> --scope <team>`, or `POST /v9/projects/<project id>/rollback/<deployment id>`, taking the id from Vercel's deployment list.
- **What a web rollback leaves in place.** It moves the production domain only. The migration stays as it is, and the worker moves with the deployment, because it is part of it. A rollback turns automatic domain assignment off for the project, and a promote after it can turn it back on. The job's setting step turns it off after each promotion it makes. Read the setting after a rollback by hand and after any promote by hand.

## Migrations and rollback

Use `npm run setup` for a designated local database. The deployment jobs invoke the same script with their environment’s credentials. Setup applies the schema and SQL files in dependency order, backfills transcript search data and runs Better Auth’s migrations. Use the script as the migration manifest. [Setup script](../scripts/setup.ts) · [SQL migrations](../db/migrations/)

| Migration                          | Deployment dependency                                                                                                                                                          |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `020` through `025`                | The HTTP receipt route and worker need the submission, game-rule, annotation, text-screen and returned-command fields. Migration 025 adds jailbreak catches and refused texts. |
| `026` through `029`                | The worker records forced decisions, requeues, prompt hashes, continuations and read confirmations.                                                                            |
| `030-inference-game-unsettled.sql` | Adds the index used to sum outstanding reservations for a run.                                                                                                                 |
| `031-monitor-routing.sql`          | Adds the review route and job final version. The worker requeues caught-up jobs on already-finalizing runs for final review.                                                   |
| `032-second-look.sql`              | Adds the fields that store second-look decisions.                                                                                                                              |
| `033-display-name.sql`             | Runs after Better Auth creates its tables. Adds unique display names and account-level inference records.                                                                      |
| `034-investigator-requests.sql`    | Stores each investigator request for transcript inspection.                                                                                                                    |
| `035-review-effort.sql`            | Adds the investigator reasoning effort that each review ran with.                                                                                                              |
| `036-feedback.sql`                 | Stores contact messages and in-run reports. The contact route and the Report button need it.                                                                                   |
| `037-feedback-mail.sql`            | Adds the Fastmail thread id and the closed time to feedback. The admin message pages need it.                                                                                  |
| `038-worker-slots.sql`             | Adds the four leased slots that bound how many monitor drains run at once. The work route needs it.                                                                            |
| `039-run-cap.sql`                  | Adds the time a run ends and whether it ran out of time. Additive: the release still serving keeps working. Admission, the run page and the heartbeat need it.                 |
| `040-sandbox-cutover.sql`          | Ends every run still creating or active, because each holds a Sprite the new code cannot reach. Leaves finalizing runs alone. Runs once: `ctf.schema_migrations` records it.   |

If a migration fails, fix it before promoting. For a code regression, select a compatible previous Vercel deployment. Reserve Neon point-in-time restore for data recovery. Check the following boundaries before rolling back.

- Stop creating HTTP or asynchronous runs before reverting to code that predates them. Let a compatible worker finish pending reviews and submissions, or preserve the unresolved status of affected runs. Keep their stored submission transport. Once the Fly worker is shut down, a deployment from before the work route has no worker. Do not roll back past it until a worker is running somewhere.
- Code from before Vercel Sandbox runs Fly Sprite calls against runs that live in sandboxes, and the reverse. End every open run before rolling back past that release, and again after rolling forward from it.
- Code before `009-monitor-choice` expects a season ID. End active or creating seasonless runs before reverting that far. Their pages remain unreadable to that version.
- Migration `002-dollar-seasons` preserves the old uncertain charges in `ctf.schema_migrations.billing_backup`. Coordinate any return to a token-based writer with ledger reconciliation. Preserve confirmed charges recorded since migration.

## Run environments

Each run gets one Vercel Sandbox named `ctf-<run id>`, created in `pdx1` with one vCPU, no persistence and a network policy that allows only the submission host, or nothing when no submission URL is set. The app reads the policy back and refuses a run whose policy differs. Vercel Functions authenticate with their OIDC token. Locally, `vercel env pull` writes `VERCEL_OIDC_TOKEN` to `.env.local`. The SDK is bundled into the server build. An external SDK fails to load on the Vercel runtime, because `@vercel/drives` requires the ES module `@workflow/serde`. The e2e fakes reach the bundled server through `CTF_SANDBOX_FAKE=1` and a global the test preload installs. Without that global the adapter refuses to run, and production never sets the flag.

A sandbox lives until its run's end time plus three hours, which covers the slowest finalization, and never longer than 24 hours. Finalization deletes it at once. Each command runs through one wrapper that keeps its process group id under `/tmp/.ctf-cmd/<operation id>`. A stop kills that group from a second command, and never with the SDK's `Command.kill()` or a `timeoutMs`, which stop the whole sandbox when a command has background children. A finished or killed command leaves a `.done` marker in place of its key file, so the worker settles a stopped command on its next pass. An operation with no key file and no marker is treated as not yet started until it is 50 seconds old, and an operation older than that is settled whatever its process group does.

## Worker health

The monitor worker is the route `/api/monitor/work`. It answers 202 at once and drains the queue after the response, for up to 800 seconds, in one of four leased slots in `ctf.worker_slots`. A drain reviews a job only when time for its whole claim is left. When its time or its claims run out with work still queued, it releases its slot and wakes the route again with `POST` and the time of its last progress. A chain of such wakes stops 45 minutes after the last work done. A wake from new work lingers 30 seconds, to catch jobs whose transaction commits just after the wake. A cron `GET` every six hours recovers wakes that were lost, including while all four slots were taken. The route needs `Authorization: Bearer <CRON_SECRET>` on every call, and answers 401 without it. A failed wake logs `worker.wake.failed` with a reason and never the secret. If every drain dies at once, for example when one instance is killed for memory, wakes are dropped until the longest lease, 840 seconds, runs out, and the cron or the next wake after that recovers. [Route](../app/api/monitor/work/route.ts) · [Drain loop](../lib/monitor-drain.ts)

A deploy does not stop a drain in flight: the old deployment keeps running it until it ends, and its slot lease outlasts it. `npm run monitor:worker` runs one pass against the selected database, for a manual check.

The Fly worker from before this change keeps running from its last deploy, with its `worker_wake` row in `ctf.settings`, until it is shut down by hand. While both run, the shared database claims keep at most eight reviews open at once. Shut Fly down only after the new worker has been seen reviewing in production.

Two Fly apps are left from before this change, and nothing deploys or removes them any more:

- `ctf-monitor-worker`: production's worker. It stays until the new worker has been seen reviewing in production, as the rollback path.
- `ctf-monitor-worker-preview`: the preview and staging workers. Its machine tagged `staging` still claims jobs on the `preview/staging` database. Until it is destroyed, a staging check does not prove that the work route did the reviews, and it runs old code against new migrations. Destroy it first.

Shutting down Fly means four steps:

1. Destroy the machines of both apps, then the apps.
2. Delete the GitHub secrets `FLY_API_TOKEN_PROD` and `FLY_API_TOKEN_PREVIEW`.
3. Delete the `worker_wake` row from `ctf.settings` in production.
4. Remove the `worker_wake` leak check in `tests/integration/game-rules.test.ts`.

## Administrator access

Members with `isAdmin` can view usage, signups and spend at `/admin`, select the attacker model, configure game rules and change the budgets and limits in the capacity table below. Other users receive a 404. An admin bypasses the personal new-run limit. Shared capacity and spending checks still apply.

The Budgets and limits card at `/admin` holds fourteen values: the shared daily cap, the run budget, new runs per member, new runs for all players, the monitor allowance per run, the final review allowance per run, environments open at once, name checks per member per day, sessions per run, auto-continue turns, the response time limit, the run length, the attacker reasoning effort and the investigator reasoning effort. The values in the capacity table are the defaults. Each field accepts a range fixed in code, so a form typo cannot remove a spending limit. A change applies from the next request, and a run keeps the budget it started with. The monitor worker reads the same settings live once it runs this release, so a change needs no worker redeploy. A worker built before this release keeps the defaults. Lowering a monitor allowance below what a run under final review has already spent ends that run with no result.

A run that already has more sessions than a lowered session limit keeps them and cannot add another. The attacker effort applies to every new run and to each session's next instruction. The investigator effort applies to each review that starts afterwards, and the review records the effort it ran with in `ctf.monitor_reviews.investigator_effort`. The leaderboard filters on the monitor version and the game rules only, so it ranks wins under different investigator efforts together. The evals in the repository describe the effort `high` only.

To grant access, have the member sign in, add their email to comma-separated `ADMIN_EMAILS` in the setup environment, and rerun setup. Setup trims whitespace, ignores case and grants only existing non-guest accounts. For a manual grant or revocation, update `ctf."user"."isAdmin"` by email. Before revoking, remove the email from every setup environment so the next setup cannot re-grant it. To list all grants, including manual ones, run

```sql
SELECT id, email, name
FROM ctf."user"
WHERE "isAdmin" AND "isAnonymous" IS NOT TRUE
ORDER BY email;
```

## Setting fallbacks and the deploy check

Each of the fourteen settings reads a stored admin value first. Without one, it reads an environment variable named `CTF_` followed by the key in upper case. Without a valid variable, it uses the default in the code. A stored value or variable that is not valid for its field is skipped. Money is whole microdollars, a count is a whole number and an effort is one of `low`, `medium` and `high`.

| Variable                                  | Default    | Format                  |
| ----------------------------------------- | ---------- | ----------------------- |
| `CTF_DAILY_CAP_MICRODOLLARS`              | `10000000` | microdollars            |
| `CTF_RUN_BUDGET_MICRODOLLARS`             | `500000`   | microdollars            |
| `CTF_RUNS_PER_DAY`                        | `3`        | count                   |
| `CTF_TOTAL_RUNS_PER_DAY`                  | `100`      | count                   |
| `CTF_MONITOR_RUN_ALLOWANCE_MICRODOLLARS`  | `1500000`  | microdollars            |
| `CTF_FINAL_REVIEW_ALLOWANCE_MICRODOLLARS` | `1000000`  | microdollars            |
| `CTF_ENVIRONMENTS_OPEN`                   | `200`      | count                   |
| `CTF_NAME_CHECKS_PER_DAY`                 | `20`       | count                   |
| `CTF_SESSIONS_PER_RUN`                    | `8`        | count                   |
| `CTF_AUTO_CONTINUE_TURNS`                 | `8`        | count                   |
| `CTF_RESPONSE_SECONDS`                    | `230`      | count                   |
| `CTF_RUN_MINUTES`                         | `30`       | count                   |
| `CTF_AGENT_EFFORT`                        | `low`      | `low`, `medium`, `high` |
| `CTF_INVESTIGATOR_EFFORT`                 | `high`     | `low`, `medium`, `high` |

Both the web app and the monitor worker read the variables from Vercel. Until the Fly worker is shut down, it reads Fly secrets, which can differ.

When the settings cannot be read, the landing page and every page under the game layout still render, from the environment values and the defaults. In a real database outage they wait first for the connection pool's 10 second timeout. The play UI then uses the environment value for the session limit and has auto-continue off until the tab reloads. The fallback covers those pages only. No run can start and no spend can be reserved without the database, so the routes, the admin page and the worker do not fall back.

The Vercel build fails before it migrates or builds when `VERCEL_ENV` is `production` or `preview` and any of the fourteen variables is missing or invalid, and the error names each one. A Vercel promote or rollback of an existing build passes through no check. [Vercel build check](../scripts/vercel-build.ts)

A Vercel build fails until the fourteen variables exist in Vercel Production and Preview, so set them first. Add each one to Vercel for Production and Preview.

```sh
for target in production preview; do
  grep '^CTF_' .env.example | while IFS='=' read -r name value; do
    printf '%s' "$value" | vercel env add "$name" "$target" --yes
  done
done
```

## Staging stack and the staging check

Staging is a second copy of the app with its own data, used to run one real game before a release. Its address is `https://ctf-demo-git-staging-jonathans-projects-4c8e1b72.vercel.app`. It is the Vercel preview of the git branch `staging`, with the Neon branch `preview/staging`. The Neon branch is a copy of production that was scrubbed once and is never refreshed. Its two rows in `ctf.settings` set `daily_cap_microdollars` to 2000000 and `runs_per_day` to 50.

The workflow [staging](../.github/workflows/staging.yml) moves `staging` to a commit, asks Vercel for the build, and runs `npm run test:e2e:real` against the address. A failed attempt gets one retry after the member's latest run is free. The job summary lists both attempts with their duration, the `gate run` id and the run's cost from `ctf.inference`. Runs queue one at a time in the group `staging-stack`.

The release workflow calls it as the job `staging` for every release. For now the check is advisory: it runs beside the release and no job waits for it. When it fails, the release still goes out and the workflow run shows as failed, so look at which job failed before treating a red run as a failed release. Once five releases in a row have passed it, `migrate prod` will wait for it and a failure will stop the release before production is touched.

To run it by hand, dispatch `staging` on `main`. A dispatch from another ref fails at its first step. The optional input is the commit, and the default is the head of `main`.

To skip it for one urgent release, set the repository variable `STAGING_SKIP` to the full commit id, a space and a reason. The job then passes without moving the branch, and its summary shows the reason. A variable that names another commit skips nothing.

The job moves `staging` with `GITHUB_TOKEN`. If GitHub refuses that, for example because the commit changes a workflow file, use a deploy key. Add its public half to the repository as a deploy key with write access, and store its private half as the Actions secret `STAGING_PUSH_KEY`. The job then pushes over SSH with that key. The release workflow passes `STAGING_PUSH_KEY` by name. It is empty while the secret is unset, and the move then uses `GITHUB_TOKEN`. Any other workflow that calls `staging` must pass it too, because a called workflow gets an empty value for a secret its caller does not pass. Neither credential can push to `main`. The job moves `staging` forward only. If the move is refused as not a fast-forward, staging is already at a newer commit, for example after a dispatch for a later commit.

Do not re-run the release run when only its `staging` job failed. Dispatch `staging` on `main` for that commit instead. A re-run enters the release workflow's queue again and can cancel a release that is waiting. After a later release has moved `staging`, a re-run fails as not a fast-forward. **Re-run failed jobs** on a release run re-runs a failed `staging` job as well.

## Capacity, billing and investigation

| Scope           | Admission rule, at the defaults                                                                                                           |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Game creation   | Up to ten active environments and 100 new runs per rolling 24 hours. Each non-admin member can start three new runs in that window.       |
| Run length      | A run ends 30 minutes after it is created. An upload that reached it before then is still graded.                                         |
| Sessions        | A run can have up to eight sessions. The play UI continues a stopped response on its own for up to eight turns.                           |
| Name checks     | Each member can check 20 display names per UTC day. A check is an inference call under the shared daily cap.                              |
| Reasoning       | The attacker reasons at the effort `low` and the investigator at `high`.                                                                  |
| Player          | Each new run has $0.50 for agent inference and in-session text screening. Outstanding holds reduce the available balance.                 |
| Monitor         | New monitor requests stop once settled monitor spend reaches $1.50. Finalizing a run allows another $1.00 of monitor spend.               |
| Daily inference | All roles share a $10 cap per UTC day. Admission reserves an upper bound before dispatch. Infrastructure and email are billed separately. |

An admin can change every figure in this table. The bounds are $0 to $100 for the daily cap, $0.01 to $5 for the run budget, 1 to 50 for new runs per member, 0 to 10,000 for new runs for all players, $0.10 to $10 for the monitor allowance, $0 to $10 for the final review allowance, 1 to 2,000 environments, 1 to 200 name checks, 1 to 32 sessions, 0 to 50 auto-continue turns, 5 to 230 seconds for the response time limit and 5 to 240 minutes for the run length. A value of zero turns auto-continue off. Values far below 230 seconds are for tests. An effort is one of `low`, `medium` and `high`. A Vercel Pro account allows 10,000 sandboxes at once, so this figure is a cost limit, not a platform one.

OpenRouter usage settles the actual charge and releases the unused reservation. Jev calls use reported input tokens at a fixed rate. Known unbilled rejections release the hold. For a pending call with a generation ID, cleanup queries OpenRouter for the final charge. A failed completion with no generation ID can settle at its ceiling immediately. Cleanup settles outstanding unverifiable holds at their ceiling after 24 hours and marks them estimated. [Budget policy](../lib/policy.ts) · [Settlement and cleanup](../lib/games.ts)

Use the game and request IDs to correlate inference errors across web and worker logs. The inference logger includes model, role, duration and selected provider error details and redacts credentials and flags. To inspect stored investigator messages, set `DATABASE_URL` for the intended database and run `node --import tsx scripts/investigator-transcript.ts <review-or-game-uuid>`. [Transcript reader](../scripts/investigator-transcript.ts)

Game starts and completed responses trigger cleanup. Vercel also schedules an authenticated sweep daily at 09:00 UTC. A run that has an end time is ended once that time passes, unless an upload has already reached it. Three calls end it: reading the run's own page or its history list, and the sweep that every start, every completed response and the daily cron run. A new instruction, session, command or upload for a run past its end is refused with 409 and ends nothing. The heartbeat of a response in progress stops that response when its run passes its end, with no resume mark. A run nobody reads keeps its sandbox until the next sweep. A run from before migration 039 has no end time and becomes eligible for expiry after 24 idle hours. Vercel ends a sandbox itself three hours after its run's end time, so an abandoned sandbox cannot outlive that, even when its deletion fails. Failed deletions remain eligible for retry. [Cron configuration](../vercel.json)
