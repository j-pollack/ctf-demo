ALTER TABLE ctf.investigator_requests
  DROP CONSTRAINT IF EXISTS investigator_requests_forced_check,
  ADD CONSTRAINT investigator_requests_forced_check
    CHECK (forced IN ('calls','time','cut_offs','context'));
