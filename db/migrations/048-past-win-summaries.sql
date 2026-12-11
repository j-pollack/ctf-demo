-- Admin-requested summaries of a player's wins under one monitor version and agent model, and admin-role inference rows.
-- Runs after Better Auth's migrations and after 033, whose inference_owner_check it widens.
-- No foreign key on owner_id: summaries are history, and a user row must not block deleting the user.
CREATE TABLE IF NOT EXISTS ctf.past_win_summaries (
  owner_id text NOT NULL,
  monitor_version text NOT NULL,
  agent_model text NOT NULL,
  game_ids uuid[] NOT NULL,
  groups jsonb NOT NULL,
  model text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, monitor_version, agent_model)
);

-- Transaction-local, so it does not outlive this file on a pooled connection. It bounds only the wait for
-- the lock. This file is one implicit transaction, so on the first apply ADD CONSTRAINT's ACCESS EXCLUSIVE
-- lock is held through the VALIDATE scan below: a stall of seconds at most, once.
SELECT set_config('lock_timeout', '5s', true);
-- Replaced only while the stored definition lacks 'admin', so a second run changes nothing.
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'inference_owner_check' AND pg_get_constraintdef(oid) LIKE '%''admin''%'
  ) THEN
    ALTER TABLE ctf.inference DROP CONSTRAINT IF EXISTS inference_owner_check;
    ALTER TABLE ctf.inference ADD CONSTRAINT inference_owner_check
      CHECK (game_id IS NOT NULL OR (role IN ('account','admin') AND user_id IS NOT NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE ctf.inference VALIDATE CONSTRAINT inference_owner_check;
