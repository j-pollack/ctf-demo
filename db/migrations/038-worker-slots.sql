-- Four leased slots bound how many monitor drains run at once. A drain holds one for at most its
-- invocation, and an expired lease frees a slot whose holder was killed.
CREATE TABLE IF NOT EXISTS ctf.worker_slots (
  slot int PRIMARY KEY,
  lease_until timestamptz NOT NULL DEFAULT '-infinity',
  token uuid
);
INSERT INTO ctf.worker_slots(slot) VALUES (1),(2),(3),(4) ON CONFLICT DO NOTHING;
