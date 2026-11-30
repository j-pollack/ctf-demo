-- The live text of a response, for every page attached to the run. The runner appends rows while a
-- message streams and deletes them when the message is saved or the lease is released. Unlogged: a
-- restart empties it, which only drops partial text. No foreign key: a row never outlives its
-- response by more than the sweep's window, and a key would lock the run's row on every insert.
CREATE UNLOGGED TABLE IF NOT EXISTS ctf.live_deltas (
  id bigserial PRIMARY KEY,
  game_id uuid NOT NULL,
  session_id uuid NOT NULL,
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS live_deltas_game ON ctf.live_deltas(game_id, id);
