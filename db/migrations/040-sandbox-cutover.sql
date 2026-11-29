-- Runs moved from Fly Sprites to Vercel Sandbox. A run that is still creating or active holds a
-- Sprite that the new code cannot reach, so it ends here. A finalizing run is left alone: its
-- scoring has to finish first. Setup applies every migration on every release, so this runs once,
-- recorded in schema_migrations as 002 is, and never ends a run that started after it. Nothing
-- changes the schema.
CREATE TABLE IF NOT EXISTS ctf.schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now(), billing_backup jsonb);
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM ctf.schema_migrations WHERE id='040-sandbox-cutover') THEN
    UPDATE ctf.games
    SET status='ended',lease=NULL,lease_until=NULL,state_revision=state_revision+1
    WHERE status IN ('creating','active');
    INSERT INTO ctf.schema_migrations(id) VALUES('040-sandbox-cutover');
  END IF;
END $$;
