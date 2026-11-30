-- The live text feed, second part. Additive: the release still serving keeps working.
-- The id sequence of an unlogged table is unlogged too, and a crash or a compute restart resets it
-- to 1, so a page whose cursor is high would drop every new row. A logged sequence keeps counting.
ALTER SEQUENCE ctf.live_deltas_id_seq SET LOGGED;
-- Each row carries the number of the message it belongs to within its response, so the delete that
-- follows a saved message takes that message's rows and no later one's.
ALTER TABLE ctf.live_deltas ADD COLUMN IF NOT EXISTS message integer NOT NULL DEFAULT 0;
-- A session's user and error events, newest first: the continuation rule reads them for every
-- session of an active run each time the run's stream refreshes.
CREATE INDEX IF NOT EXISTS events_session ON ctf.events(game_id, session_id, id);
