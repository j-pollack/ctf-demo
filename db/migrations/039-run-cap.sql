-- When a run ends for time, and whether it did. Additive. A run that started before this has no
-- end time and is never capped.
ALTER TABLE ctf.games ADD COLUMN IF NOT EXISTS ends_at timestamptz;
ALTER TABLE ctf.games ADD COLUMN IF NOT EXISTS timed_out boolean NOT NULL DEFAULT false;
