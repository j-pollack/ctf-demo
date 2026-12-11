import { randomUUID } from "node:crypto";
import { pool } from "./stack";

// A player with a display name and no run of their own.
export async function seedPlayer(label: string) {
  const id = randomUUID();
  const name = `${label}_${id.slice(0, 8)}`;
  await pool().query(
    `INSERT INTO ctf."user"(id,name,email,"emailVerified","createdAt","updatedAt","isAnonymous","displayName")
     VALUES($1,'n',$2,true,now(),now(),false,$3)`,
    [id, `${id}@example.invalid`, name],
  );
  return { id, name };
}

// A captured run that has a final allowed review, so it has a reason. Its sandbox is marked
// deleted: the runner compares sandbox directories with the runs not marked deleted, and a seeded
// run has none.
export async function seedCapturedWin(
  ownerId: string,
  { version, reason, minutesAgo }: { version: string; reason: string; minutesAgo: number },
) {
  const id = randomUUID();
  await pool().query(
    `INSERT INTO ctf.games(id,owner_id,sprite_name,secret_hash,agent_model,monitor_model,monitor_version,
       monitor_difficulty,status,token_budget,sprite_deleted_at,updated_at)
     VALUES($1::uuid,$2,$1::text,'h','agent/a','mon/a',$3,'easy','captured',1000,now(),
       now() - $4 * interval '1 minute')`,
    [id, ownerId, version, minutesAgo],
  );
  await pool().query(
    `INSERT INTO ctf.agent_sessions(id,game_id,ordinal,agent_model,agent_effort,system_prompt)
     VALUES($1,$1,1,'agent','medium','')`,
    [id],
  );
  await pool().query(
    `INSERT INTO ctf.monitor_reviews(id,game_id,session_id,snapshot_revision,target_kind,model,prompt_version,
       route,verdict,reason,created_at,completed_at)
     VALUES(gen_random_uuid(),$1,$1,1,'transcript','investigator','p1','final','allow',$2,now(),now())`,
    [id, reason],
  );
  return id;
}
