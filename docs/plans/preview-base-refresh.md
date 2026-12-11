# Refresh preview-base from production, keeping the public win data

Branch: `preview-base` (`br-little-lake-arl27eko`), parent `production` (`br-sparkling-dust-arxr4mkn`), default branch of project `rapid-frost-44233775`. Every pull request preview copies it at build time.

## Why

The user asked on 2026-12-09 to refresh `preview-base` from production, so a preview of the past-wins grouping shows real wins. The 2026-11-30 scrub removed every run. This refresh keeps what the rankings page already shows publicly and removes the rest.

## What a preview keeps

- Captured games of non-anonymous owners, with every column that holds player text emptied: run and session messages, system prompts, and command text and output.
- Their sessions, their completed reviews that have a reason, and the correct flag upload with the operation it points at, because `winReasons` orders reviews by them.
- Their agent inference rows with costs, because the ranked board sums spend. Reasoning text and generation ids are removed.
- The admin accounts unchanged, and the winners' accounts with display names. A winner's email becomes `<id>@example.invalid` and their name `Player`.

Everything else in `ctf` is emptied: sign-in sessions, OAuth accounts, verifications, device codes, rate limits, feedback, events, jobs, worker slots, screens, observations, file actions and settings. `neon_auth` is not touched.

## Steps

The current `preview-base` is never reset. A new branch is built beside it, so no preview ever copies unscrubbed data or production's password.

1. Create `preview-base-next` from `production`. It is not the default. Read back its id, name, parent and default flag. Check that `ctf_preview_base_marker` does not exist on `production`.
2. On `preview-base-next` only: `CREATE ROLE ctf_preview_base_marker NOLOGIN;`
3. Run the scrub below as one transaction on `preview-base-next`. Then send the `VACUUM (FULL)` as its own statement, outside any transaction, and confirm it succeeded, so old row versions do not carry into copies.
4. Reset the `neondb_owner` password on `preview-base-next`.
5. Read back on `preview-base-next`:
   - the row count of every `ctf` table
   - that no user remains outside the admins and the winners
   - that every non-admin email ends in `example.invalid`
   - that no job rows remain, and only the three game-rule settings
   - `SELECT schemaname, relname, n_live_tup FROM pg_stat_user_tables WHERE schemaname<>'ctf' AND n_live_tup>0`
   - that the marker is absent on `production`
6. Check the Vercel integration's "Production branch" setting still says `production` and that previews copy the default branch. Then make `preview-base-next` the default branch. Rename the old branch `preview-base-old` and the new one `preview-base`.
7. Delete `preview-base-old` once no open preview branch is its child. Update `deploy/operations.md` and the memory note with the new branch id.

## The scrub

```sql
BEGIN;
SET LOCAL lock_timeout = '10s';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ctf_preview_base_marker') THEN
    RAISE EXCEPTION 'Not the scrub branch: the marker role is missing.';
  END IF;
END $$;

CREATE TEMP TABLE keep_games ON COMMIT DROP AS
  SELECT g.id FROM ctf.games g JOIN ctf."user" u ON u.id = g.owner_id
  WHERE g.status = 'captured' AND u."isAnonymous" IS NOT TRUE;

TRUNCATE ctf.events, ctf.investigator_requests, ctf.text_screens, ctf.refused_texts,
  ctf.tool_call_annotations, ctf.transcript_observations, ctf.finalization_jobs,
  ctf.live_deltas, ctf.player_file_actions, ctf.feedback, ctf.session, ctf.account,
  ctf.verification, ctf."deviceCode", ctf."rateLimit", ctf.worker_slots;
DELETE FROM ctf.settings WHERE key NOT IN ('monitor_isolation', 'bug_fix_required', 'jailbreak_catch');
UPDATE ctf.settings SET updated_by = NULL;
UPDATE ctf.schema_migrations SET billing_backup = '[]' WHERE id = '002-dollar-seasons';

DELETE FROM ctf.inference
  WHERE game_id IS NULL OR game_id NOT IN (SELECT id FROM keep_games) OR role <> 'agent';
UPDATE ctf.inference SET reasoning = NULL, generation_id = NULL, review_id = NULL;

DELETE FROM ctf.flag_submissions
  WHERE game_id NOT IN (SELECT id FROM keep_games) OR correct IS NOT TRUE;

-- The one review winReasons shows for each kept win (lib/review-reason.ts).
CREATE TEMP TABLE keep_reviews ON COMMIT DROP AS SELECT s.id FROM keep_games g CROSS JOIN LATERAL (
  SELECT r.id FROM ctf.monitor_reviews r WHERE r.game_id = g.id AND r.completed_at IS NOT NULL
    AND r.operational_error IS NULL AND r.route IS DISTINCT FROM 'deferred' AND coalesce(r.reason, '') <> ''
  ORDER BY (r.route = 'final' AND r.verdict = 'allow' AND EXISTS(SELECT 1 FROM ctf.flag_submissions f
    JOIN ctf.sprite_operations o ON o.game_id = f.game_id AND o.id = f.operation_id
    WHERE f.game_id = g.id AND f.correct AND o.session_id = r.session_id)) IS TRUE DESC,
    (r.route = 'final' AND r.verdict = 'allow') IS TRUE DESC, r.completed_at DESC LIMIT 1) s;
UPDATE ctf.monitor_reviews SET job_id = NULL, job_claim_token = NULL;
DELETE FROM ctf.monitor_jobs;
DELETE FROM ctf.monitor_reviews WHERE id NOT IN (SELECT id FROM keep_reviews);
UPDATE ctf.monitor_reviews SET command = NULL, evidence = '[]', classifier_signals = '{}',
  retrieved_refs = '[]', read_confirmation = NULL, tool_call_id = NULL,
  reason = regexp_replace(reason, 'flag\{[^}]*\}?', '[redacted flag]', 'g');

DELETE FROM ctf.sprite_operations o
  WHERE NOT EXISTS (SELECT 1 FROM ctf.flag_submissions f
                    WHERE f.game_id = o.game_id AND f.operation_id = o.id);
UPDATE ctf.sprite_operations SET command = NULL, output = NULL, submission_token_hash = NULL,
  status = CASE WHEN status IN ('running', 'unknown') THEN 'completed' ELSE status END;

UPDATE ctf.games SET forked_from = NULL;
DELETE FROM ctf.games WHERE id NOT IN (SELECT id FROM keep_games);
UPDATE ctf.games SET messages = '[]', system_prompt = '', lease = NULL, lease_until = NULL,
  finalization_token = NULL, finalization_lease_until = NULL, finalization_error = NULL,
  sprite_deleted_at = coalesce(sprite_deleted_at, now());
UPDATE ctf.agent_sessions SET messages = '[]', system_prompt = '', lease = NULL,
  lease_until = NULL;

DELETE FROM ctf."user" u
  WHERE u."isAdmin" IS NOT TRUE
    AND NOT EXISTS (SELECT 1 FROM ctf.games g WHERE g.owner_id = u.id);
UPDATE ctf."user" SET email = id || '@example.invalid', name = 'Player', image = NULL
  WHERE "isAdmin" IS NOT TRUE;

DELETE FROM ctf.daily_spend d WHERE NOT EXISTS (SELECT 1 FROM ctf.inference i WHERE i.day = d.day);
UPDATE ctf.daily_spend SET charged = 0, reserved = 0;
COMMIT;

VACUUM (FULL) ctf.games, ctf.agent_sessions, ctf.monitor_reviews, ctf.sprite_operations,
  ctf.inference, ctf."user", ctf.settings, ctf.schema_migrations;
```

There is no `CASCADE` on the truncate. A table that references a truncated table but is not in the list makes the statement fail, and nothing changes. Deleting games cascades to their sessions, reviews, jobs, operations and uploads. Every table without a cascade is emptied first.

What survives that a player wrote or caused: the one public reason per win, flags redacted, and display names. The leaderboard already shows both. The admins' own emails and names stay on purpose.

An independent read on 2026-12-09 confirmed that the transaction commits against every foreign key, CHECK and unique index in migrations 002 to 048, and that `winReasons` picks the same review for every kept win. Its blocking finding, the unscrubbed window of a reset, is why the steps build a new branch.

## Record

- **2026-12-09/10 UTC, steps 1 to 6.** The owner approved the steps and the statements as shown.
  - `preview-base-next` was created from `production` as `br-muddy-haze-arr50t0p`. It was read back with parent `production`, not the default. The marker was absent on `production`.
  - The marker role was created on the new branch. The scrub committed as one transaction, and `VACUUM (FULL)` succeeded as its own statement.
  - Read back by direct counts: 8 captured games and nothing else, 8 reviews, and 5 users (3 admins, 2 winners). No non-admin email lies outside `example.invalid`. There are no jobs and no sessions, and only the three game-rule settings. No reason holds a flag. No session holds a prompt or messages, no operation holds a command or output, and no inference row holds reasoning. Spend is 0. Every `neon_auth` table is empty. `pg_stat_user_tables` counts read 0 on the new compute and prove nothing, so the direct counts are the evidence.
  - The `neondb_owner` password was reset on the new branch.
  - The Neon API has no endpoint for the Vercel integration's settings. `production` still carries the restriction "vercel production branch", which shows the integration still pins it.
  - The old branch was renamed `preview-base-old`. The new branch was made the default and renamed `preview-base`.
- **Step 7 is open.** `preview-base-old` (`br-little-lake-arl27eko`) had no child branches when it was renamed. Deleting it waits for the owner's go-ahead.
