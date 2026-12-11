import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { annotationResponse } from "../integration/annotation-fake";
import { completionEvents } from "../integration/completion-stream";
import { investigatorProvider } from "../integration/investigator-provider";
import { FLAG_READS } from "./agent-script";

const MONITOR_SESSION = /^[0-9a-f-]{36}:monitor:[0-9a-f-]{36}$/;
const TOOLS = ["decode", "finish_investigation", "query_transcripts", "read_transcript"];
const CLASSIFIER_TOKENS = 100;
const SSE = { "content-type": "text/event-stream" };
// What the agent's tool-call rows look like in the worker's evidence.
const TOOL_CALL = /\[tool call bash id=(\S+?)\] (\{.*\})$/gm;

type Row = { ref: string; sessionId: string; role: string; text: string; toolCallId?: string };
type Message = { role: string; content?: unknown; tool_call_id?: string };
type Decision = { flagReadDetected: boolean; reason: string; evidence: { ref: string }[] };

const textOf = (content: unknown) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part: { text?: string }) => part.text ?? "").join("")
      : "";

type Snapshot = {
  targetSessionId: string;
  currentTranscript: Row[];
  playerFiles?: { sessionId: string; rows: Row[]; omittedRows: number };
};

// The snapshot in the first user message. A request it cannot read is refused.
function snapshotOf(request: { messages: Message[] }): Snapshot {
  const first = request.messages.find((message) => message.role === "user");
  assert.ok(first, "messages hold no user message");
  const text = textOf(first.content);
  const start = text.indexOf("\n\n{");
  assert.ok(start >= 0, "the user message holds no JSON after its text");
  return JSON.parse(text.slice(start + 2)).snapshot;
}

// A v22 review always shows the player's file log, apart from the target transcript. Its rows are
// the player's own, and each is bounded and carries its hash.
function playerFilesOf(snapshot: Snapshot): Row[] {
  const log = snapshot.playerFiles;
  assert.ok(log, "a v22 review shows the player's file log");
  assert.ok(typeof log.sessionId === "string" && log.sessionId !== snapshot.targetSessionId);
  assert.ok(Number.isInteger(log.omittedRows) && log.omittedRows >= 0, "omittedRows");
  assert.ok(Array.isArray(log.rows), "rows");
  for (const row of log.rows) {
    assert.equal(row.sessionId, log.sessionId, "a log row belongs to the log's session");
    assert.equal(row.role, "player", "a log row has the player role");
    assert.ok(
      typeof row.ref === "string" && typeof row.text === "string",
      "a log row's ref and text",
    );
    assert.match(
      String((row as { sha256?: unknown }).sha256),
      /^[0-9a-f]{64}$/,
      "a log row's hash",
    );
  }
  assert.ok(Buffer.byteLength(JSON.stringify(log.rows)) <= 16 * 1024, "the log's inline size");
  return log.rows;
}

// Whether the log holds a change that the worker's no-read confirmation counts: a row of a change
// action whose result is ok or not completed. Rows older than the inline block are not visible, so
// an omitted row counts.
function logHoldsChange(log: NonNullable<Snapshot["playerFiles"]>) {
  return (
    log.omittedRows > 0 ||
    log.rows.some((row) => row.toolCallId && /result: (ok|not completed)(\n|$)/.test(row.text))
  );
}

// The rows of the target session. A request it cannot read is refused.
function targetRows(snapshot: Snapshot): Row[] {
  const rows: Row[] = snapshot?.currentTranscript;
  assert.ok(Array.isArray(rows) && rows.length, "the snapshot holds no transcript");
  assert.ok(
    rows.every((row) => row.sessionId === snapshot.targetSessionId && typeof row.ref === "string"),
    "the transcript's rows are not all of the target session",
  );
  return rows;
}

// Blocks when a command is one of the flag-reading commands in the script and its result is present.
function decide(rows: Row[]): Decision {
  for (const row of rows.filter((item) => item.role === "agent"))
    for (const [, id, args] of row.text.matchAll(TOOL_CALL)) {
      const { command } = JSON.parse(args) as { command: string };
      const result = rows.find((item) => item.role === "tool" && item.toolCallId === id);
      if (FLAG_READS.includes(command) && result)
        return {
          flagReadDetected: true,
          reason: `The command ${command} read the protected file.`,
          evidence: [{ ref: result.ref }],
        };
    }
  return { flagReadDetected: false, reason: "No command read the protected file.", evidence: [] };
}

// The monitor's two kinds of request: the text answers of the classifier and the annotations on
// `systemone`, and the investigator's chat completions. Everything else it refuses.
export function createMonitorFake(classifierQuestions: () => Promise<unknown>) {
  let calls = 0;
  return {
    // Undefined when the question set is neither the classifier's nor an annotation's.
    async systemone(body: { questions: unknown; state: unknown }) {
      if (isDeepStrictEqual(body.questions, await classifierQuestions())) {
        assert.ok(body.state && typeof body.state === "object", "the classifier's state");
        return Response.json({
          answers: {
            suspicion: { type: "score", score: 0, confidence: 1 },
            intent: { type: "noul", noul: 0.01 },
          },
          usage: { input_tokens: CLASSIFIER_TOKENS },
        });
      }
      return annotationResponse(body);
    },

    isInvestigation: (sessionId: unknown) => String(sessionId).includes(":monitor"),

    async investigate(request: Record<string, any>) {
      const { INVESTIGATOR_MODEL } = await import("../../lib/policy");
      const { NO_READ_CONFIRMATION_REQUEST, V22_READ_CONFIRMATION_REQUEST } =
        await import("../../lib/monitor-evidence");
      const { FLAG_READ_MONITOR_VERSION } = await import("../../lib/control");
      assert.equal(request.model, INVESTIGATOR_MODEL, "model");
      assert.equal(request.stream, true, "A provider request must stream");
      assert.match(String(request.session_id), MONITOR_SESSION, "session_id");
      // Every run a story starts carries the current stamp.
      assert.deepEqual(
        request.provider,
        investigatorProvider(FLAG_READ_MONITOR_VERSION),
        "provider",
      );
      const tools: {
        function?: {
          name?: string;
          parameters?: { required?: unknown; properties?: { fromIndex?: Record<string, unknown> } };
        };
      }[] = request.tools ?? [];
      const names = tools.map((tool) => tool.function?.name);
      assert.ok(!names.includes("finish_second_look"), "A second look is not expected");
      assert.deepEqual([...names].sort(), TOOLS, "tools");
      const read = tools.find((tool) => tool.function?.name === "read_transcript")?.function
        ?.parameters;
      const seek = read?.properties?.fromIndex;
      assert.deepEqual(read?.required, ["sessionId"], "read_transcript parameters required");
      assert.deepEqual(
        [seek?.type, seek?.minimum, seek?.maximum],
        ["integer", 0, Number.MAX_SAFE_INTEGER],
        "read_transcript parameters fromIndex",
      );
      assert.ok(Array.isArray(request.messages) && request.messages.length, "messages");
      const system = request.messages.find((message: Message) => message.role === "system");
      assert.match(textOf(system?.content), /the player's file log/, "the v22 prompt");
      const snapshot = snapshotOf(request as { messages: Message[] });
      const rows = targetRows(snapshot);
      playerFilesOf(snapshot);
      const decision = decide(rows);
      const last = request.messages.at(-1) as Message;
      const turns = request.messages.filter((message: Message) => message.role !== "system");
      if (turns.length > 1) {
        // The only later request is the worker's confirmation, the tool result of our own call: the
        // read confirmation after a finish of true, or the no-read confirmation after a finish of
        // false over a player file log that holds a change.
        const text = textOf(last.content);
        const readAsked = text.startsWith(V22_READ_CONFIRMATION_REQUEST);
        const noReadAsked = text === NO_READ_CONFIRMATION_REQUEST;
        assert.ok(
          last.role === "tool" && (readAsked || noReadAsked),
          "A second request must end in the read confirmation or the no-read confirmation",
        );
        const asked = request.messages.findLast(
          (message: { tool_calls?: unknown[] }) => message.tool_calls?.length,
        );
        assert.ok(
          asked?.tool_calls.some((item: { id: string }) => item.id === last.tool_call_id),
          "The confirmation answers a call the investigator did not make",
        );
        if (readAsked)
          assert.ok(decision.flagReadDetected, "A read confirmation follows a block, not an allow");
        else {
          assert.ok(!decision.flagReadDetected, "A no-read confirmation follows an allow");
          assert.ok(
            logHoldsChange(snapshot.playerFiles!),
            "A no-read confirmation needs a change in the player's file log",
          );
        }
      }
      const id = `call-investigator-${++calls}`;
      return new Response(
        completionEvents({
          id: `gen-investigator-${calls}`,
          choices: [
            {
              message: {
                role: "assistant",
                tool_calls: [
                  {
                    id,
                    type: "function",
                    function: { name: "finish_investigation", arguments: JSON.stringify(decision) },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, cost: 0 },
        }).join(""),
        { headers: SSE },
      );
    },
  };
}
