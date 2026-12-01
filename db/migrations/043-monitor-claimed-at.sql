-- When the worker claimed each monitor job, so the run page can say how long a review has run.
-- Additive: the release still serving never reads it.
ALTER TABLE ctf.monitor_jobs ADD COLUMN IF NOT EXISTS claimed_at timestamptz;
