-- Approximate the model-facing transcript at four characters per token. Keep the
-- scalar with the transcript so neither a GET nor a stream tick has to read it.
-- The planner overestimates the JSON rows and would JIT-compile every small write.
CREATE OR REPLACE FUNCTION ctf.estimate_session_context(messages jsonb, system_prompt text, agent_model text)
RETURNS integer LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog SET jit = off AS $$
  WITH transcript AS (
    SELECT message, pos, message->>'role' AS role, message->'content' AS content,
      message->>'stopReason' AS stop_reason
    FROM jsonb_path_query(messages, 'strict $[*]', '{}', true)
      WITH ORDINALITY AS entries(message, pos)
  ), parts AS (
    SELECT transcript.*, part, part_pos
    FROM transcript CROSS JOIN LATERAL
      jsonb_path_query(content, 'strict $[*]', '{}', true)
        WITH ORDINALITY AS blocks(part, part_pos)
  ), reasoning AS (
    SELECT DISTINCT ON (pos)
      (message->>'model') IS DISTINCT FROM agent_model AS switched,
      CASE WHEN jsonb_typeof(part->'thinking') = 'string' THEN nullif(part->>'thinking', '') END AS thinking,
      CASE WHEN jsonb_typeof(part->'thinkingSignature') = 'string' THEN part->>'thinkingSignature' END AS signature
    FROM parts WHERE role = 'assistant' AND part->>'type' = 'thinking'
      AND coalesce(stop_reason, '') NOT IN ('error', 'aborted')
    ORDER BY pos, part_pos
  ), changes AS (
    SELECT tool->>'name' AS name, tool, pos, true AS added, change
    FROM transcript CROSS JOIN LATERAL
      jsonb_path_query(message, 'strict $.toolsAdded[*]', '{}', true)
        WITH ORDINALITY AS additions(tool, change)
    WHERE role = 'system'
    UNION ALL
    SELECT tool->>'name', tool, pos, false, change
    FROM transcript CROSS JOIN LATERAL
      jsonb_path_query(message, 'strict $.toolsRemoved[*]', '{}', true)
        WITH ORDINALITY AS removals(tool, change)
    WHERE role = 'system'
  ), active_tools AS (
    SELECT DISTINCT ON (name) tool, added
    FROM changes WHERE name IS NOT NULL
    ORDER BY name, pos DESC, added DESC, change DESC
  ), model_text AS (
    SELECT content #>> '{}' AS text
    FROM transcript
    WHERE jsonb_typeof(content) = 'string' AND (
      role IN ('user', 'system', 'toolResult')
      OR (role = 'assistant' AND stop_reason IS DISTINCT FROM 'error')
    )
    UNION ALL
    SELECT part->>'text'
    FROM parts WHERE part->>'type' = 'text' AND (
      role IN ('user', 'system', 'toolResult')
      OR (role = 'assistant' AND stop_reason IS DISTINCT FROM 'error')
    )
    UNION ALL
    -- Match the replay in providerTranscript, including readable reasoning after a model switch.
    SELECT CASE
      WHEN switched THEN E'Previous model reasoning:\n' || thinking
      WHEN signature IS JSON ARRAY AND signature !~ '^[[:space:]]*\[[[:space:]]*\][[:space:]]*$'
        THEN signature
      ELSE thinking
    END FROM reasoning
    UNION ALL
    SELECT coalesce(part->>'name', '') || coalesce(part->>'arguments', '')
    FROM parts WHERE role = 'assistant' AND part->>'type' = 'toolCall'
      AND coalesce(stop_reason, '') NOT IN ('error', 'aborted')
    UNION ALL
    SELECT section #>> '{}'
    FROM transcript CROSS JOIN LATERAL jsonb_path_query(
      message, 'strict $.sections.* ? (@.type() == "string")', '{}', true
    ) AS section
    WHERE role = 'system'
    UNION ALL
    SELECT system_prompt WHERE EXISTS (SELECT 1 FROM transcript WHERE role = 'user')
      AND NOT EXISTS (SELECT 1 FROM transcript
        WHERE role = 'system' AND (message->'sections') ? 'preamble')
    UNION ALL
    SELECT coalesce(tool->>'name', '') || coalesce(tool->>'description', '')
      || coalesce(tool->>'parameters', '')
    FROM active_tools WHERE added
  )
  SELECT ((coalesce(sum(char_length(text)), 0) + 3) / 4)::integer FROM model_text
$$;

ALTER TABLE ctf.agent_sessions ADD COLUMN IF NOT EXISTS context_tokens integer
  GENERATED ALWAYS AS (ctf.estimate_session_context(messages, system_prompt, agent_model)) STORED;
