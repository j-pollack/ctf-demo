-- A session can be closed permanently while its run continues.
ALTER TABLE ctf.agent_sessions ADD COLUMN IF NOT EXISTS ended_at timestamptz;
