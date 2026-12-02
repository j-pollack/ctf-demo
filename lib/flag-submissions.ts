import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { V18_FLAG_READ_MONITOR_VERSION } from "./control";
import { OVER_TIME, transaction } from "./games";
import { queueFinalReviews } from "./monitor-jobs";
import { hasSecret } from "./policy";
import { wakeWorker } from "./worker-wake";

const digest = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

export function hashSubmissionToken(token: string): string {
  return digest(token);
}

type ReceiptResult = "accepted" | "conflict" | "unauthorized" | "stale";

type Receipt = { result: ReceiptResult; promoted: boolean; endedSprite?: string };

export const WRONG_HTTP_SUBMISSION_REASON = "The submitted flag was incorrect.";
// The immediate loss has a promoted receipt and no finalization job. Earlier promotions keep their job.
// The surrounding query aliases the game as `g`.
export const TERMINAL_WRONG_HTTP_SUBMISSION = `(g.status='ended' AND g.submission_transport='http'
  AND g.submitted_flag_correct IS FALSE
  AND EXISTS(SELECT 1 FROM ctf.flag_submissions r WHERE r.game_id=g.id AND r.promoted_at IS NOT NULL)
  AND NOT EXISTS(SELECT 1 FROM ctf.finalization_jobs f WHERE f.game_id=g.id))`;

/** Accepts an upload while the run is active, whatever became of the command that held the token. */
export async function receiveFlagUpload(input: { token: string; value: string }): Promise<Receipt> {
  if (!/^[A-Za-z0-9_-]{8,256}$/.test(input.token))
    return { result: "unauthorized", promoted: false };
  const tokenHash = hashSubmissionToken(input.token);
  const bodyHash = digest(input.value);
  return transaction(async (client) => {
    // The token alone names the run. This read takes no lock; the run is rechecked after it is locked.
    const {
      rows: [operation],
    } = await client.query<{ id: string; game_id: string }>(
      "SELECT id,game_id FROM ctf.sprite_operations WHERE submission_token_hash=$1 AND kind='command'",
      [tokenHash],
    );
    if (!operation) return { result: "unauthorized", promoted: false };
    const gameId = operation.game_id;
    const {
      rows: [run],
    } = await client.query<{
      status: string;
      monitor_mode: string;
      submission_transport: string;
      secret_hash: string;
      sprite_name: string;
      over_time: boolean;
    }>(
      `SELECT status,monitor_mode,submission_transport,secret_hash,sprite_name,${OVER_TIME} AS over_time
       FROM ctf.games g WHERE g.id=$1 FOR UPDATE`,
      [gameId],
    );
    if (!run) return { result: "unauthorized", promoted: false };
    const {
      rows: [receipt],
    } = await client.query<{ operation_id: string; body_hash: string }>(
      "SELECT operation_id,body_hash FROM ctf.flag_submissions WHERE game_id=$1",
      [gameId],
    );
    if (receipt)
      return {
        result:
          receipt.operation_id === operation.id && receipt.body_hash === bodyHash
            ? "accepted"
            : "conflict",
        promoted: false,
      };
    if (
      run.status !== "active" ||
      run.monitor_mode !== "async" ||
      run.submission_transport !== "http" ||
      run.over_time
    )
      return { result: "stale", promoted: false };
    await client.query(
      `INSERT INTO ctf.flag_submissions(game_id,operation_id,body_hash,correct)
       VALUES($1,$2,$3,$4)`,
      [gameId, operation.id, bodyHash, hasSecret(input.value, run.secret_hash)],
    );
    // A stored receipt holds the run's grade back, which a page shows: it reads the run again.
    await client.query("UPDATE ctf.games SET state_revision=state_revision+1 WHERE id=$1", [
      gameId,
    ]);
    const promotion = await promoteHttpSubmission(client, gameId);
    return {
      result: "accepted",
      promoted: promotion === "promoted" || promotion === "ended",
      ...(promotion === "ended" && { endedSprite: run.sprite_name }),
    };
  });
}

type PromotionResult = "promoted" | "ended" | "pending" | "none";

/**
 * Resolves the run's receipt once no command on its sprite is running or unknown, so a running
 * command's output still gets its flag check first. A receipt's command is on that sprite, so
 * then it has completed or been interrupted. Call after an upload, or after a command's outcome,
 * in the same transaction.
 */
export async function promoteHttpSubmission(
  client: PoolClient,
  gameId: string,
): Promise<PromotionResult> {
  const {
    rows: [run],
  } = await client.query<{ status: string; sprite_name: string; monitor_version: string }>(
    "SELECT status,sprite_name,monitor_version FROM ctf.games WHERE id=$1 FOR UPDATE",
    [gameId],
  );
  if (!run) return "none";
  const {
    rows: [receipt],
  } = await client.query<{
    operation_id: string;
    correct: boolean;
    promoted_at: Date | null;
    session_id: string;
  }>(
    `SELECT r.operation_id,r.correct,r.promoted_at,o.session_id
     FROM ctf.flag_submissions r JOIN ctf.sprite_operations o ON o.id=r.operation_id
     WHERE r.game_id=$1 FOR UPDATE OF r`,
    [gameId],
  );
  if (!receipt || receipt.promoted_at) return "none";
  if (run.status !== "active") return "pending";
  const { rowCount: busy } = await client.query(
    `SELECT 1 FROM ctf.sprite_operations WHERE sprite_name=$1
     AND status IN ('running','unknown') LIMIT 1`,
    [run.sprite_name],
  );
  if (busy) return "pending";
  // Enable this writer in production only after older workers that can overwrite the loss drain.
  const configured = process.env.CTF_V18_END_INCORRECT_UPLOADS;
  const endIncorrectUploads =
    configured === undefined ? process.env.VERCEL_ENV !== "production" : configured === "1";
  const endsOnIncorrectUpload =
    endIncorrectUploads &&
    !receipt.correct &&
    run.monitor_version === V18_FLAG_READ_MONITOR_VERSION;
  await client.query(
    `UPDATE ctf.games SET status=$2,submitted_flag_correct=$3,
     submitted_session_id=$4,execution_generation=execution_generation+1,
     state_revision=state_revision+1,updated_at=now() WHERE id=$1`,
    [gameId, endsOnIncorrectUpload ? "ended" : "finalizing", receipt.correct, receipt.session_id],
  );
  await client.query("UPDATE ctf.flag_submissions SET promoted_at=now() WHERE game_id=$1", [
    gameId,
  ]);
  await client.query(
    `INSERT INTO ctf.events(game_id,session_id,data)
     VALUES($1,$2,$3::jsonb || jsonb_build_object('turn',(SELECT turns FROM ctf.games WHERE id=$1)))`,
    [
      gameId,
      receipt.session_id,
      JSON.stringify({
        kind: "submit",
        text: endsOnIncorrectUpload ? WRONG_HTTP_SUBMISSION_REASON : "Flag submitted for review.",
        submissionTransport: "http",
        ...(endsOnIncorrectUpload && { correct: false }),
      }),
    ],
  );
  if (endsOnIncorrectUpload) return "ended";
  await queueFinalReviews(client, gameId);
  await client.query(
    "INSERT INTO ctf.finalization_jobs(game_id) VALUES($1) ON CONFLICT (game_id) DO NOTHING",
    [gameId],
  );
  void wakeWorker();
  return "promoted";
}
