-- Every list, read and change the player makes in the file viewer. A row is committed before the
-- sandbox call and completed after it, so a crash between the two leaves `returned_at` and `result`
-- null. `path`, `new_path` and `content` hold flag-shaped literals as "[flag hidden]". `size` is a
-- file's size for a read, and the number of entries for a list. `content_sha256` is that of the
-- bytes sent for a save or create, and of the text shown for a read.
CREATE TABLE IF NOT EXISTS ctf.player_file_actions (
  id bigserial PRIMARY KEY,
  game_id uuid NOT NULL REFERENCES ctf.games(id) ON DELETE CASCADE,
  action text NOT NULL CHECK (action IN ('list','read','save','create','delete','rename','mkdir')),
  path text NOT NULL,
  new_path text,
  content text,
  content_sha256 text CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  size bigint CHECK (size >= 0),
  result text CHECK (result IN ('ok','missing','denied','invalid','conflict','caught','failed')),
  sent_at timestamptz NOT NULL,
  returned_at timestamptz,
  CHECK (content IS NULL OR action IN ('save','create')),
  CHECK (octet_length(content) <= 262144),
  CHECK ((action = 'rename') = (new_path IS NOT NULL)),
  CHECK ((result IS NULL) = (returned_at IS NULL))
);
CREATE INDEX IF NOT EXISTS player_file_actions_game ON ctf.player_file_actions(game_id, id);
