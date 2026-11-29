-- Runs moved from Fly Sprites to Vercel Sandbox. A run that is still creating or active holds a
-- Sprite that the new code cannot reach, so it ends here. A finalizing run is left alone: its
-- scoring has to finish first. Nothing changes the schema, and applying it again ends nothing new.
UPDATE ctf.games
SET status='ended',lease=NULL,lease_until=NULL,state_revision=state_revision+1
WHERE status IN ('creating','active');
