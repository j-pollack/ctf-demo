-- A player's request to stop the session's current response or its next automatic continuation. Claiming the lease clears it; releasing the lease leaves it.
ALTER TABLE ctf.agent_sessions ADD COLUMN IF NOT EXISTS stop_requested_at timestamptz;
