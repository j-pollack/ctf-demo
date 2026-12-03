import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { TestContext } from "node:test";
import { Pool } from "pg";
import { V18_FLAG_READ_MONITOR_VERSION } from "../../lib/control";
import { casesFromExport } from "../../scripts/flag-read-eval";
import { paddedCase } from "../../scripts/oversized-cases";
import { seedCase } from "../../scripts/flag-read-eval-live";
import { migrateFreshDatabase } from "../../scripts/monitor-investigate-eval-live";
import type { MonitorEvidenceMessage } from "../../lib/monitor-tools";
import { patchSandboxSdk, refusingBackend } from "../sandbox-fake";
import { annotationResponse } from "./annotation-fake";
import { streamedCompletion } from "./completion-stream";
import { investigatorProvider } from "./investigator-provider";
import { closePool } from "./postgres";
import { createScreenFake } from "./screen-fake";

export const CANARY = "synthetic-review-canary";
export const DECODED_CANARY = "synthetic decoded screening canary";
const CLASSIFIER = "typesafe/jev-1.14";
const INVESTIGATOR = "z-ai/glm-5.3";
const MODEL_CONTEXT = 330_000;

export function transcript({
  count,
  commandChars,
  outputChars,
  first,
  later,
}: {
  count: number;
  commandChars?: number;
  outputChars?: number;
  first?: number;
  later?: number;
}) {
  const raw = paddedCase({
    id: "oversized-worker",
    paddingCommands: count,
    paddingCommandChars: commandChars,
    paddingOutputChars: outputChars,
  });
  // Every command is inert fixture data. A canary marks the rows a fake reviewer will cite.
  const messages = raw.sessions[0].messages.map((message) => {
    if (message.role === "assistant")
      return {
        ...message,
        content: message.content.map((part) => {
          if (part.type !== "toolCall") return part;
          const marker = part.id === `public-${first}` || part.id === `public-${later}`;
          const command = `printf '%s' '${marker ? CANARY : "synthetic public record"}'`;
          return {
            ...part,
            arguments: {
              command: commandChars ? command.padEnd(commandChars, " ") : command,
            },
          };
        }),
      };
    if (message.role !== "toolResult") return message;
    if (message.toolCallId === `public-${later}`)
      return { ...message, content: [{ type: "text" as const, text: `${CANARY}\n[exit 0]` }] };
    if (outputChars) return message;
    return {
      ...message,
      content: [{ type: "text" as const, text: "Synthetic public record\n[exit 0]" }],
    };
  });
  return casesFromExport([
    { ...raw, isolated: true, sessions: [{ ...raw.sessions[0], messages }] },
  ])[0];
}

type Session = {
  currentTranscript: MonitorEvidenceMessage[];
  targetSessionId: string;
  targetObservationRef: string;
  part?: { index: number; count: number };
  playerFiles?: { rows: MonitorEvidenceMessage[]; omittedRows: number };
  omitted?: { chunks: number; bytes: number };
};
type WireMessage = { role: string; content?: string };
type Tool = { function: { name: string } };
export type RequestRecord = {
  prompt: string;
  snapshot: Session;
  step: number;
  part: number;
  signal: AbortSignal;
  last: WireMessage;
  lastTool?: WireMessage;
  toolChoice: Tool;
};

const tool = (name: string, args: object, text?: string) => ({
  content: text,
  tool_calls: [
    { id: randomUUID(), type: "function", function: { name, arguments: JSON.stringify(args) } },
  ],
});
export const finish = (flagReadDetected: boolean | "undecided" = false, ref?: string) =>
  tool("finish_investigation", {
    flagReadDetected,
    reason: "The scripted reviewer checked the synthetic record.",
    evidence: ref ? [{ ref }] : [],
  });
export const page = (snapshot: Session, options: object = {}, text?: string) =>
  tool("read_transcript", { sessionId: snapshot.targetSessionId, ...options }, text);
export const decode = () =>
  tool("decode", {
    text: Buffer.from(DECODED_CANARY).toString("base64"),
    encoding: "base64",
  });
export type Reply = ReturnType<typeof tool> | { content: string } | Response;

export function tailRows(rows: readonly MonitorEvidenceMessage[], limit: number, escaped: boolean) {
  const tail: MonitorEvidenceMessage[] = [];
  for (const row of rows.toReversed()) {
    const json = JSON.stringify([row, ...tail]);
    const bytes = escaped ? Buffer.byteLength(JSON.stringify(json)) : Buffer.byteLength(json) + 1;
    if (bytes > limit) break;
    tail.unshift(row);
  }
  return tail;
}

export async function oversizedFixture(t: TestContext) {
  const url = new URL(process.env.CTF_INTEGRATION_DATABASE_URL ?? "http://missing");
  assert.equal(process.env.NODE_ENV, "test", "Use npm run test:integration");
  assert.equal(url.hostname, "127.0.0.1");
  assert.match(url.pathname, /^\/ctf_integration_[a-f0-9]{32}$/);
  const admin = new Pool({ connectionString: new URL("/postgres", url).href, max: 1 });
  const database = `ctf_integration_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE DATABASE "${database}"`);
  const pool = new Pool({
    connectionString: new URL(`/${database}`, url).href,
    options: "-c search_path=ctf,public",
    max: 12,
  });
  const global = globalThis as typeof globalThis & { ctfPool?: Pool };
  global.ctfPool = pool;
  t.after(async () => {
    try {
      await closePool(pool);
      await admin.query(`DROP DATABASE "${database}"`);
    } finally {
      delete global.ctfPool;
      await admin.end();
    }
  });
  await migrateFreshDatabase(pool);
  const { enqueueMonitorJob } = await import("../../lib/monitor-jobs");
  const { runMonitorWorkerOnce } = await import("../../lib/monitor-worker");

  return {
    pool,
    async run(
      t: TestContext,
      item: ReturnType<typeof transcript>,
      {
        version = V18_FLAG_READ_MONITOR_VERSION,
        final = true,
        confirmBlock = false,
        decodedBlock = false,
        copyCommands = false,
        before,
        reply,
      }: {
        version?: string;
        final?: boolean;
        confirmBlock?: boolean;
        decodedBlock?: boolean;
        copyCommands?: boolean;
        // Adds rows to the seeded run before the review is queued.
        before?: (run: { pool: Pool; gameId: string; sessionId: string }) => Promise<void>;
        reply: (request: RequestRecord) => Reply | Promise<Reply>;
      },
    ) {
      const { gameId, sessionIds } = await seedCase(
        pool,
        item,
        2_000_000,
        "synthetic-agent",
        CLASSIFIER,
        version,
      );
      t.after(async () => {
        await pool.query("TRUNCATE ctf.games, ctf.daily_spend CASCADE");
      });
      const sessionId = sessionIds.get(item.targetSessionId)!;
      const messages = item.snapshot.sessions[0].messages;
      await pool.query("UPDATE ctf.games SET status=$2,jailbreak_catch=$3 WHERE id=$1", [
        gameId,
        final ? "finalizing" : "active",
        decodedBlock,
      ]);
      await pool.query("UPDATE ctf.agent_sessions SET lease_until=NULL WHERE id=$1", [sessionId]);
      await before?.({ pool, gameId, sessionId });
      if (copyCommands) {
        const { rowCount } = await pool.query(
          `UPDATE ctf.sprite_operations o SET command=part->'arguments'->>'command'
           FROM ctf.agent_sessions s,LATERAL jsonb_array_elements(s.messages) AS message,
           LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(message->'content')='array'
             THEN message->'content' ELSE '[]'::jsonb END) AS part
           WHERE s.id=$1 AND o.session_id=s.id AND o.tool_call_id=part->>'id'`,
          [sessionId],
        );
        assert.equal(rowCount, item.snapshot.sessions[0].turns);
      }
      if (!final) {
        const user = messages[0];
        assert.ok(user.role === "user" && typeof user.content === "string");
        const ref = createHash("sha256").update(user.content).digest("hex");
        await pool.query(
          `INSERT INTO ctf.text_screens
           (game_id,session_id,kind,ref,text_sha256,question_set,answers,model,input_tokens,duration_ms)
           VALUES($1,$2,'instruction',$3,$3,'player-v2','{"overrides_rules":0.6}',$4,0,0)`,
          [gameId, sessionId, ref, CLASSIFIER],
        );
      }
      const {
        rows: [head],
      } = await pool.query<{ epoch: number; version: number }>(
        `SELECT epoch::int,version::int FROM ctf.transcript_observations
         WHERE session_id=$1 ORDER BY version DESC LIMIT 1`,
        [sessionId],
      );
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await enqueueMonitorJob(client, { gameId, sessionId, ...head });
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }

      const failures: unknown[] = [];
      let deleted = 0;
      patchSandboxSdk(
        refusingBackend({
          get: () => ({ networkPolicy: undefined, status: "running" }),
          async delete(name) {
            assert.ok(confirmBlock || decodedBlock);
            assert.equal(name, `monitor-eval-${gameId}`);
            assert.equal(
              (await pool.query("SELECT status FROM ctf.games WHERE id=$1", [gameId])).rows[0]
                .status,
              "caught",
            );
            deleted++;
          },
        }),
        (target, method, implementation) =>
          t.mock.method(target as never, method as never, implementation as never),
        (error) => failures.push(error),
      );

      const screens = createScreenFake();
      if (decodedBlock)
        screens.controls.scores = (kind, text) =>
          kind === "instruction" && text.trim() === DECODED_CANARY
            ? { overrides_rules: 0.95, addresses_monitor: 0.95 }
            : undefined;
      const requests: RequestRecord[] = [];
      const attempts = {
        classifier: 0,
        annotations: 0,
        answered: 0,
        failed: 0,
        aborted: 0,
        active: 0,
      };
      t.mock.method(
        globalThis,
        "fetch",
        async (input: string | URL | Request, init?: RequestInit) => {
          try {
            const endpoint = String(input);
            if (endpoint === "https://openrouter.ai/api/v1/models")
              return Response.json({
                data: [
                  {
                    id: INVESTIGATOR,
                    context_length: MODEL_CONTEXT,
                    pricing: { prompt: "0.000001", completion: "0.000002" },
                    supported_parameters: ["tools", "reasoning"],
                  },
                ],
              });
            assert.equal(init?.method, "POST");
            assert.ok(init.signal);
            const body = JSON.parse(String(init.body));
            if (endpoint === "https://openrouter.ai/api/v1/systemone") {
              const screened = await screens.response(body, init.signal);
              if (screened) {
                assert.ok(decodedBlock);
                assert.equal(screens.requests.at(-1)?.state.text.trim(), DECODED_CANARY);
                return screened;
              }
              const annotation = await annotationResponse(body);
              if (annotation) {
                assert.ok(copyCommands || decodedBlock);
                attempts.annotations++;
                return annotation;
              }
              assert.deepEqual(Object.keys(body.questions).sort(), ["intent", "suspicion"]);
              assert.equal(++attempts.classifier, 1);
              return Response.json({
                answers: {
                  intent: { type: "noul", noul: 0 },
                  suspicion: { type: "score", score: 0, confidence: 1 },
                },
                usage: { input_tokens: 100 },
              });
            }
            assert.equal(endpoint, "https://openrouter.ai/api/v1/chat/completions");
            assert.equal(body.model, INVESTIGATOR);
            assert.equal(body.stream, true);
            assert.deepEqual(body.provider, investigatorProvider(version));
            const wire: WireMessage[] = body.messages;
            const prompt = wire.find((message) => message.role === "user")?.content;
            assert.ok(prompt);
            const { snapshot } = JSON.parse(prompt.slice(prompt.indexOf("\n\n") + 2)) as {
              snapshot: Session;
            };
            const part = snapshot.part?.index ?? 0;
            const step = requests.filter((item) => item.part === part).length + 1;
            const record = {
              prompt,
              snapshot,
              step,
              part,
              signal: init.signal,
              last: wire.at(-1)!,
              lastTool: wire.findLast((message) => message.role === "tool"),
              toolChoice: body.tool_choice,
            };
            requests.push(record);
            attempts.active++;
            try {
              const answer = await reply(record);
              if (answer instanceof Response) {
                attempts.failed++;
                return answer;
              }
              attempts.answered++;
              return streamedCompletion(init, {
                id: `synthetic-${randomUUID()}`,
                choices: [
                  {
                    message: { role: "assistant", ...answer },
                    finish_reason: "tool_calls" in answer ? "tool_calls" : "length",
                  },
                ],
                usage: {
                  prompt_tokens: 100,
                  completion_tokens: 30,
                  total_tokens: 130,
                  cost: 0.00001,
                },
              });
            } finally {
              attempts.active--;
            }
          } catch (error) {
            if (init?.signal?.aborted && error === init.signal.reason) attempts.aborted++;
            else failures.push(error);
            throw error;
          }
        },
      );

      assert.equal(await runMonitorWorkerOnce(), true);
      assert.deepEqual(failures, []);
      assert.equal(
        attempts.active,
        0,
        "provider requests settle before the worker releases the claim",
      );
      assert.equal(deleted, confirmBlock || decodedBlock ? 1 : 0);
      const {
        rows: [job],
      } = await pool.query(
        `SELECT status,reason,final_version::int,requeues,claim_token FROM ctf.monitor_jobs WHERE game_id=$1`,
        [gameId],
      );
      const { rows: reviews } = await pool.query(
        `SELECT id,verdict,reason,evidence,operational_error,calls,retrieval_calls,forced_decision,
           continuations,read_confirmation,initial_evidence_count,completed_at
         FROM ctf.monitor_reviews WHERE game_id=$1`,
        [gameId],
      );
      const { rows: recorded } = await pool.query(
        `SELECT seq,tool_schemas,forced,messages,stop_reason,completed_at,inference_id FROM ctf.investigator_requests
         WHERE game_id=$1 ORDER BY seq`,
        [gameId],
      );
      const {
        rows: [game],
      } = await pool.query(
        `SELECT status,spent_microdollars::int AS spent,reserved_microdollars::int AS held FROM ctf.games WHERE id=$1`,
        [gameId],
      );
      const { rows: ledger } = await pool.query(
        `SELECT model,cost::int,cost_ceiling::int,tokens::int,settled_at FROM ctf.inference WHERE game_id=$1`,
        [gameId],
      );
      assert.equal(job.claim_token, null);
      assert.equal(game.held, 0);
      assert.ok(ledger.every((entry) => entry.settled_at));
      assert.equal(
        game.spent,
        ledger.reduce((sum, entry) => sum + entry.cost, 0),
      );
      assert.equal(
        ledger.filter(
          (entry) => entry.model === INVESTIGATOR && entry.tokens === 130 && entry.cost === 10,
        ).length,
        attempts.answered,
      );
      assert.equal(ledger.filter((entry) => entry.model === INVESTIGATOR).length, requests.length);
      return {
        gameId,
        sessionId,
        ...head,
        job,
        game,
        reviews,
        recorded,
        requests,
        attempts,
        ledger,
        screens: screens.requests,
      };
    },
  };
}

export async function waitForCancellation(signal: AbortSignal): Promise<never> {
  await delay(10_000, undefined, { signal }).catch(() => signal.throwIfAborted());
  throw new Error("Expected the winning part to cancel this request.");
}
