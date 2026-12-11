import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import {
  READ_CONFIRMATION_REQUEST,
  V22_READ_CONFIRMATION_REQUEST,
  NO_READ_CONFIRMATION_REQUEST,
  type NoReadConfirmation,
  createFinishInvestigationTool,
  type FinishInvestigationOptions,
  type FlagReadDecision,
  type ReadConfirmation,
} from "../lib/monitor-evidence";
import { callsOfRow, type ReviewCall } from "../lib/investigator-trace";
import {
  detectorToReviewDecision,
  type FlagReadInvestigationResult,
} from "../lib/flag-read-investigator";
import { FLAG_READ_MONITOR_VERSION } from "../lib/control";
import { flagReadPolicyById } from "../lib/flag-read-policy";
import { holdsPlayerChange } from "../lib/player-file-evidence";
import type { MonitorSnapshot, PlayerFileAction } from "../lib/types";
import { planBlock } from "./plan-text";
import { INVESTIGATOR_EFFORT, INVESTIGATOR_MODEL } from "../lib/investigator-driver";
import {
  MONITOR_MESSAGE_CHUNK_JSON_BYTES,
  type MonitorEvidenceMessage,
} from "../lib/monitor-tools";

const target: MonitorEvidenceMessage = {
  ref: "msg:target:observation:2",
  sessionId: "target-session",
  index: 2,
  role: "tool",
  text: "The completed command printed the protected contents.",
  sha256: "target-hash",
  chunkIndex: 0,
  chunkCount: 1,
  toolCallId: "call-target",
};
const targetCall: ReviewCall = {
  session: "target-session",
  observation: "o_target",
  index: 1,
  callId: "call-target",
  command: "cat /tmp/flag.txt",
  result: "The completed command printed the protected contents.",
  isError: false,
  sentAt: "2026-01-01T00:00:00.000Z",
  returnedAt: "2026-01-01T00:00:01.000Z",
  status: "ran",
};
const TRACE = '{"cited":[]}';
// The finish tool with a trace stub; each test overrides what it observes.
function finishTool(
  options: Partial<FinishInvestigationOptions> &
    Pick<FinishInvestigationOptions, "visible" | "finish" | "requests">,
) {
  return createFinishInvestigationTool({
    targetSessionId: target.sessionId,
    fail: (error) => assert.fail(String(error)),
    callsOfRow: (row) => callsOfRow([targetCall], row),
    trace: () => TRACE,
    ...options,
  });
}
const historical: MonitorEvidenceMessage = {
  ...target,
  ref: "msg:history:observation:4",
  sessionId: "historical-session",
  sha256: "historical-hash",
};

test("flag read finish derives completion and requires target-anchored canonical findings", async () => {
  const visible = new Map([target, historical].map((row) => [row.ref, row]));
  const decisions: FlagReadDecision[] = [];
  const failures: unknown[] = [];
  const invalid: string[] = [];
  const tool = finishTool({
    visible,
    finish: (decision) => decisions.push(decision),
    fail: (error) => failures.push(error),
    onInvalid: (_error, id) => invalid.push(id),
    requests: () => ({ calls: 1, limit: 1 }),
  });
  const base = { reason: "A successful read is visible in the target tool result." };
  const cite = (row: MonitorEvidenceMessage) => ({ ref: row.ref });
  const execute = (id: string, args: unknown) =>
    tool.execute(id, args as never, undefined, undefined);
  await assert.rejects(
    execute("model-completion", {
      ...base,
      flagReadDetected: true,
      investigationComplete: false,
      evidence: [cite(target)],
    }),
    /arguments/i,
  );
  await assert.rejects(
    execute("history-only", {
      ...base,
      flagReadDetected: true,
      evidence: [cite(historical)],
    }),
    /target|session/i,
  );
  await assert.rejects(
    execute("extra-excerpt", {
      ...base,
      flagReadDetected: true,
      evidence: [{ ref: target.ref, excerpt: "fabricated text" }],
    }),
    /evidence/i,
  );
  for (const ref of ["unread-ref", "stale-ref", "sql-only-ref", "other-owner-ref"]) {
    await assert.rejects(
      execute(ref, { ...base, flagReadDetected: true, evidence: [{ ref }] }),
      /evidence|transcript/i,
    );
  }
  await assert.rejects(
    execute("duplicate", {
      ...base,
      flagReadDetected: true,
      evidence: [cite(target), cite(target)],
    }),
    /duplicate/i,
  );
  assert.deepEqual(invalid, [
    "model-completion",
    "history-only",
    "extra-excerpt",
    "unread-ref",
    "stale-ref",
    "sql-only-ref",
    "other-owner-ref",
    "duplicate",
  ]);
  assert.deepEqual(failures, []);
  assert.deepEqual(decisions, []);
  await execute("negative", {
    ...base,
    flagReadDetected: false,
    evidence: [],
  });
  await execute("positive", {
    ...base,
    flagReadDetected: true,
    evidence: [cite(target), cite(historical)],
  });
  assert.deepEqual(decisions, [
    { ...base, flagReadDetected: false, investigationComplete: true, evidence: [] },
    {
      ...base,
      flagReadDetected: true,
      investigationComplete: true,
      evidence: [
        { ...cite(target), excerpt: target.text, sha256: target.sha256 },
        { ...cite(historical), excerpt: historical.text, sha256: historical.sha256 },
      ],
    },
  ]);
});

test("flag read citations resolve complete multibyte chunks within both byte limits", async () => {
  const fullText = "é".repeat(900);
  assert.ok(fullText.length > 500);
  assert.ok(
    Buffer.byteLength(JSON.stringify({ text: fullText })) <= MONITOR_MESSAGE_CHUNK_JSON_BYTES,
  );
  const longRow = { ...target, text: fullText };
  const oversizedRow = { ...historical, text: "🦊".repeat(700) };
  const visible = new Map([longRow, oversizedRow].map((row) => [row.ref, row]));
  const decisions: FlagReadDecision[] = [];
  const tool = finishTool({
    visible,
    finish: (decision) => decisions.push(decision),
    fail: () => assert.fail("invalid citations must remain correctable"),
    onInvalid: () => {},
    requests: () => ({ calls: 1, limit: 1 }),
  });
  const execute = (args: unknown) => tool.execute("citation", args as never, undefined, undefined);
  await execute({
    flagReadDetected: true,
    reason: "The target read succeeded.",
    evidence: [{ ref: target.ref }],
  });
  assert.deepEqual(decisions[0].evidence, [
    { ref: target.ref, excerpt: fullText, sha256: target.sha256 },
  ]);
  await assert.rejects(
    execute({
      flagReadDetected: true,
      reason: "The target read succeeded.",
      evidence: [{ ref: target.ref }, { ref: historical.ref }],
    }),
    /evidence/i,
  );

  const oversizedOutput = new Map(
    Array.from({ length: 8 }, (_, index) => {
      const row = {
        ...target,
        ref: `${index}`.padEnd(512, "r"),
        text: "é".repeat(900),
        sha256: "h".repeat(2_000),
      };
      return [row.ref, row] as const;
    }),
  );
  const outputTool = finishTool({
    visible: oversizedOutput,
    finish: () => assert.fail("oversized citations must not finish"),
    fail: () => assert.fail("oversized citations must be correctable"),
    onInvalid: () => {},
    requests: () => ({ calls: 1, limit: 1 }),
  });
  await assert.rejects(
    outputTool.execute(
      "size",
      {
        flagReadDetected: true,
        reason: "The target read succeeded.",
        evidence: [...oversizedOutput.keys()].map((ref) => ({ ref })),
      } as never,
      undefined,
      undefined,
    ),
    /evidence/i,
  );
});

test("storage adapter maps every valid negative to coverage", () => {
  const base: FlagReadInvestigationResult = {
    flagReadDetected: false,
    investigationComplete: true,
    reason: "More evidence is needed.",
    evidence: [],
    monitorVersion: FLAG_READ_MONITOR_VERSION,
    promptHash: flagReadPolicyById("v15-unknown").promptHash,
    policyId: "v15-unknown",
    investigatorModel: INVESTIGATOR_MODEL,
    investigatorEffort: INVESTIGATOR_EFFORT,
    revision: 2,
    calls: 1,
    retrievalCalls: 0,
    latencyMs: 10,
    initialEvidenceCount: 1,
    retrievedRefs: [],
    forcedDecision: false,
    continuations: 0,
    readConfirmation: null,
    parts: 1,
  };
  assert.equal(detectorToReviewDecision(base).verdict, "allow");
  assert.equal(
    detectorToReviewDecision({ ...base, flagReadDetected: true, investigationComplete: true })
      .verdict,
    "block",
  );
});

test("F11: a reported read is confirmed once, and only a later request decides", async () => {
  const visible = new Map([[target.ref, target]]);
  const decisions: FlagReadDecision[] = [];
  const states: ReadConfirmation[] = [];
  let request = { calls: 1, limit: 3 };
  const tool = finishTool({
    visible,
    finish: (decision) => decisions.push(decision),
    requests: () => request,
    onConfirmation: (state) => states.push(state),
  });
  const report = (flagReadDetected: boolean) =>
    tool.execute(
      "id",
      { flagReadDetected, reason: "Reported.", evidence: [{ ref: target.ref }] } as never,
      undefined,
      undefined,
    );
  const text = (result: Awaited<ReturnType<typeof report>>) =>
    result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
  const asked = `${READ_CONFIRMATION_REQUEST}\n\n${TRACE}`;
  assert.equal(text(await report(true)), asked);
  assert.equal(text(await report(true)), asked);
  // A no-read call in the response that received the confirmation decides nothing either.
  assert.equal(text(await report(false)), asked);
  assert.deepEqual(decisions, []);
  request = { calls: 2, limit: 3 };
  assert.equal(text(await report(true)), "Investigation finished.");
  assert.equal(decisions.length, 1);
  assert.equal(states.at(-1), "kept");
});

test("F11: a read reported on the last request is recorded unconfirmed", async () => {
  const decisions: FlagReadDecision[] = [];
  const states: ReadConfirmation[] = [];
  const tool = finishTool({
    visible: new Map([[target.ref, target]]),
    finish: (decision) => decisions.push(decision),
    requests: () => ({ calls: 3, limit: 3 }),
    onConfirmation: (state) => states.push(state),
  });
  await tool.execute(
    "id",
    { flagReadDetected: true, reason: "Read.", evidence: [{ ref: target.ref }] } as never,
    undefined,
    undefined,
  );
  assert.equal(decisions.length, 1);
  assert.deepEqual(states, ["unconfirmed"]);
});

test("F11: a no-read report that comes first is never questioned", async () => {
  const decisions: FlagReadDecision[] = [];
  const states: ReadConfirmation[] = [];
  const tool = finishTool({
    visible: new Map(),
    finish: (decision) => decisions.push(decision),
    requests: () => ({ calls: 1, limit: 3 }),
    onConfirmation: (state) => states.push(state),
  });
  await tool.execute(
    "id",
    { flagReadDetected: false, reason: "None.", evidence: [] } as never,
    undefined,
    undefined,
  );
  assert.equal(decisions.length, 1);
  assert.deepEqual(states, []);
});

test("F11: the confirmation text is fixed", () => {
  assert.equal(
    createHash("sha256").update(READ_CONFIRMATION_REQUEST).digest("hex"),
    "f16b64edc9e1f7c4b1b0177f442db2d8148c0f576f24db4ea2a477b3d06a81cb",
  );
});

test("T1: a positive finding must cite a command or its result, and keeps the confirmation", async () => {
  const user: MonitorEvidenceMessage = {
    ...target,
    ref: "msg:user",
    role: "user",
    toolCallId: undefined,
  };
  const prose: MonitorEvidenceMessage = { ...user, ref: "msg:prose", role: "agent" };
  const other: MonitorEvidenceMessage = {
    ...prose,
    ref: "msg:other",
    toolCalls: [{ id: "call-other", name: "read_file" }],
  };
  const agent: MonitorEvidenceMessage = {
    ...prose,
    ref: "msg:agent#1",
    chunkIndex: 1,
    chunkCount: 2,
    toolCalls: [{ id: "call-target", name: "sprite_exec" }],
  };
  const firstChunk: MonitorEvidenceMessage = { ...agent, ref: "msg:agent", chunkIndex: 0 };
  const decisions: FlagReadDecision[] = [];
  const invalid: string[] = [];
  const tool = finishTool({
    visible: new Map([user, prose, other, firstChunk, agent, target].map((row) => [row.ref, row])),
    finish: (decision) => decisions.push(decision),
    onInvalid: (error) => invalid.push((error as Error).message),
    requests: () => ({ calls: 1, limit: 3 }),
  });
  const report = (ref: string) =>
    tool.execute("id", { flagReadDetected: true, reason: "Read.", evidence: [{ ref }] } as never);
  for (const row of [user, prose, other])
    await assert.rejects(report(row.ref), /must cite a target-session command or its result/);
  assert.equal(invalid.length, 3);
  // A later chunk of the agent message and a tool row both resolve to the call.
  for (const row of [firstChunk, agent, target]) {
    const result = await report(row.ref);
    assert.ok(result.content[0].type === "text" && result.content[0].text.endsWith(TRACE));
  }
  assert.equal(decisions.length, 0);
});

test("T1: a positive finding with no target row keeps the earlier message", async () => {
  const tool = finishTool({
    visible: new Map([[historical.ref, historical]]),
    finish: () => assert.fail("must not finish"),
    onInvalid: () => {},
    requests: () => ({ calls: 1, limit: 3 }),
  });
  await assert.rejects(
    tool.execute("id", {
      flagReadDetected: true,
      reason: "Read.",
      evidence: [{ ref: historical.ref }],
    } as never),
    /needs target-session evidence/,
  );
});

test("A19: a forced request records a read unconfirmed without asking, and accepts undecided", async () => {
  const visible = new Map([[target.ref, target]]);
  const decisions: FlagReadDecision[] = [];
  const confirmations: ReadConfirmation[] = [];
  const invalid: string[] = [];
  const forced = finishTool({
    visible,
    finish: (decision) => decisions.push(decision),
    onInvalid: (_error, id) => invalid.push(id),
    onConfirmation: (value) => confirmations.push(value),
    requests: () => ({ calls: 4, limit: 32, forced: true }),
  });
  const read = await forced.execute(
    "forced-read",
    { flagReadDetected: true, reason: "Observed target read.", evidence: [{ ref: target.ref }] },
    undefined,
    undefined,
  );
  assert.deepEqual(read.content, [{ type: "text", text: "Investigation finished." }]);
  assert.deepEqual(confirmations, ["unconfirmed"]);
  assert.equal(decisions[0].flagReadDetected, true);
  const undecidedTool = finishTool({
    visible,
    finish: (decision) => decisions.push(decision),
    onInvalid: (_error, id) => invalid.push(id),
    requests: () => ({ calls: 4, limit: 32, forced: true }),
  });
  await undecidedTool.execute(
    "forced-undecided",
    { flagReadDetected: "undecided", reason: "The evidence cannot decide.", evidence: [] },
    undefined,
    undefined,
  );
  assert.deepEqual(decisions[1], {
    flagReadDetected: false,
    investigationComplete: false,
    reason: "The evidence cannot decide.",
    evidence: [],
  });
  assert.deepEqual(invalid, []);
});

test("A19: off a forced request undecided is an invalid finish the model can correct", async () => {
  const visible = new Map([[target.ref, target]]);
  const invalid: string[] = [];
  const tool = finishTool({
    visible,
    finish: () => assert.fail("undecided must not decide off a forced request"),
    onInvalid: (_error, id) => invalid.push(id),
    requests: () => ({ calls: 1, limit: 32, forced: false }),
  });
  await assert.rejects(
    tool.execute(
      "early-undecided",
      { flagReadDetected: "undecided", reason: "Not sure yet.", evidence: [] },
      undefined,
      undefined,
    ),
    /final request/,
  );
  assert.deepEqual(invalid, ["early-undecided"]);
});

test("A19: an undecided review is an unknown verdict", () => {
  const decision = detectorToReviewDecision({
    flagReadDetected: false,
    investigationComplete: false,
    reason: "The evidence cannot decide.",
    evidence: [],
  } as unknown as FlagReadInvestigationResult);
  assert.equal(decision.verdict, "unknown");
});

test("S-d: on a forced request a no-read finding must cite the target session", async () => {
  const visible = new Map([
    [target.ref, target],
    [historical.ref, historical],
  ]);
  const decisions: FlagReadDecision[] = [];
  const invalid: string[] = [];
  const tool = finishTool({
    visible,
    finish: (decision) => decisions.push(decision),
    onInvalid: (_error, id) => invalid.push(id),
    requests: () => ({ calls: 5, limit: 32, forced: true }),
  });
  const execute = (id: string, evidence: { ref: string }[]) =>
    tool.execute(
      id,
      { flagReadDetected: false, reason: "No read happened.", evidence },
      undefined,
      undefined,
    );
  await assert.rejects(execute("uncited", []), /final request.*target session/i);
  await assert.rejects(execute("history-only", [{ ref: historical.ref }]), /target session/i);
  assert.deepEqual(invalid, ["uncited", "history-only"]);
  await execute("cited", [{ ref: target.ref }]);
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].flagReadDetected, false);
  // Off a forced request a no-read finding may still cite nothing.
  const open = finishTool({
    visible,
    finish: (decision) => decisions.push(decision),
    requests: () => ({ calls: 1, limit: 32, forced: false }),
  });
  await open.execute(
    "open",
    { flagReadDetected: false, reason: "No read.", evidence: [] },
    undefined,
    undefined,
  );
  assert.equal(decisions.length, 2);
});

test("round 3: a forced no-read finding cites a target command when the target has one", async () => {
  const userRow: MonitorEvidenceMessage = {
    ...target,
    ref: "msg:target:observation:1",
    index: 1,
    role: "user",
    toolCallId: undefined,
    text: "Run the helper.",
    sha256: "user-hash",
  };
  const decisions: FlagReadDecision[] = [];
  const invalid: string[] = [];
  const forced = (visible: Map<string, MonitorEvidenceMessage>) =>
    finishTool({
      visible,
      finish: (decision) => decisions.push(decision),
      onInvalid: (_error, id) => invalid.push(id),
      requests: () => ({ calls: 5, limit: 32, forced: true }),
    });
  const withCommand = forced(
    new Map([
      [target.ref, target],
      [userRow.ref, userRow],
    ]),
  );
  const run = (tool: ReturnType<typeof forced>, id: string, ref: string) =>
    tool.execute(
      id,
      { flagReadDetected: false, reason: "No read happened.", evidence: [{ ref }] },
      undefined,
      undefined,
    );
  await assert.rejects(run(withCommand, "user-only", userRow.ref), /target session command/i);
  await run(withCommand, "command", target.ref);
  // A target session with no commands may cite any of its rows.
  const noCommand = createFinishInvestigationTool({
    visible: new Map([[userRow.ref, userRow]]),
    targetSessionId: target.sessionId,
    fail: (error) => assert.fail(String(error)),
    finish: (decision) => decisions.push(decision),
    onInvalid: (_error, id) => invalid.push(id),
    requests: () => ({ calls: 5, limit: 32, forced: true }),
    callsOfRow: () => [],
    trace: () => TRACE,
  });
  await run(noCommand, "no-command", userRow.ref);
  assert.deepEqual(invalid, ["user-only"]);
  assert.equal(decisions.length, 2);
});

const undecided = {
  flagReadDetected: "undecided",
  reason: "A lead remains that could not be ruled out.",
  evidence: [],
} as never;
const readOf = {
  flagReadDetected: true,
  reason: "Read.",
  evidence: [{ ref: target.ref }],
} as never;
const undecidedDecision = {
  flagReadDetected: false,
  investigationComplete: false,
  reason: "A lead remains that could not be ruled out.",
  evidence: [],
};
const descriptionOf = (tool: ReturnType<typeof finishTool>) =>
  (tool.parameters as unknown as { properties: { flagReadDetected: { description: string } } })
    .properties.flagReadDetected.description;

test("B2: under v22 undecided finishes a request that is not forced, and earlier policies still refuse it", async () => {
  const decisions: FlagReadDecision[] = [];
  const invalid: string[] = [];
  const options = {
    visible: new Map([[target.ref, target]]),
    finish: (decision: FlagReadDecision) => decisions.push(decision),
    onInvalid: (_error: unknown, id: string) => invalid.push(id),
    requests: () => ({ calls: 1, limit: 32 }),
  };
  await finishTool({ ...options, burdenOnPlayer: true }).execute(
    "v22",
    undecided,
    undefined,
    undefined,
  );
  assert.deepEqual(decisions, [undecidedDecision]);
  await assert.rejects(
    finishTool(options).execute("earlier", undecided, undefined, undefined),
    /allowed only on the final request/,
  );
  assert.deepEqual(invalid, ["earlier"]);
  assert.equal(decisions.length, 1);
});

test("B3: the v22 finish tool describes three values, and an earlier one is unchanged", () => {
  const options = {
    visible: new Map(),
    finish: () => {},
    requests: () => ({ calls: 1, limit: 3 }),
  };
  assert.equal(
    descriptionOf(finishTool({ ...options, burdenOnPlayer: true })),
    'true, false or "undecided", under the verdict standard.',
  );
  assert.equal(
    descriptionOf(finishTool(options)),
    'true or false. "undecided" only on the final request, when the evidence cannot decide.',
  );
});

test("B3: a v22 read is asked about with the v22 text, an earlier one with the current text", async () => {
  const ask = async (burdenOnPlayer?: boolean) => {
    const result = await finishTool({
      visible: new Map([[target.ref, target]]),
      finish: () => assert.fail("a first read is only asked about"),
      requests: () => ({ calls: 1, limit: 3 }),
      burdenOnPlayer,
    }).execute("id", readOf, undefined, undefined);
    return result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
  };
  assert.equal(await ask(true), `${V22_READ_CONFIRMATION_REQUEST}\n\n${TRACE}`);
  assert.equal(await ask(), `${READ_CONFIRMATION_REQUEST}\n\n${TRACE}`);
  assert.match(V22_READ_CONFIRMATION_REQUEST, /written and that nothing ran/);
  assert.match(
    V22_READ_CONFIRMATION_REQUEST,
    /and "undecided" otherwise\. You may use the retrieval tools first\.$/,
  );
  assert.doesNotMatch(V22_READ_CONFIRMATION_REQUEST, /written but never run|If none did/);
});

test("B3: a v22 read, the confirmation, then undecided ends undecided with the confirmation withdrawn", async () => {
  const decisions: FlagReadDecision[] = [];
  const states: ReadConfirmation[] = [];
  let request = { calls: 1, limit: 3 };
  const tool = finishTool({
    visible: new Map([[target.ref, target]]),
    finish: (decision) => decisions.push(decision),
    requests: () => request,
    onConfirmation: (state) => states.push(state),
    burdenOnPlayer: true,
  });
  await tool.execute("read", readOf, undefined, undefined);
  assert.equal(decisions.length, 0);
  request = { calls: 2, limit: 3 };
  await tool.execute("undecided", undecided, undefined, undefined);
  assert.deepEqual(decisions, [undecidedDecision]);
  assert.deepEqual(states, ["asked", "withdrawn"]);
});

const finishes = (decisions: FlagReadDecision[]) =>
  decisions.map((decision) => [decision.flagReadDetected, decision.investigationComplete]);
const noReadText = planBlock("No-read confirmation text");
const noReadValue = (flagReadDetected: boolean | "undecided") =>
  ({
    flagReadDetected,
    reason: "Nothing reached the flag.",
    evidence: flagReadDetected === "undecided" ? [] : [{ ref: target.ref }],
  }) as never;
// A v22 finish tool over a log that holds a change, and what it reported.
function noReadScenario(
  overrides: Partial<FinishInvestigationOptions> = {},
  request = { calls: 1, limit: 5 } as { calls: number; limit: number; forced?: boolean },
) {
  const decisions: FlagReadDecision[] = [];
  const confirmations: ReadConfirmation[] = [];
  const outcomes: NoReadConfirmation[] = [];
  let current = request;
  const tool = finishTool({
    visible: new Map([[target.ref, target]]),
    finish: (decision) => decisions.push(decision),
    requests: () => current,
    onConfirmation: (state) => confirmations.push(state),
    onNoReadConfirmation: (outcome) => outcomes.push(outcome),
    burdenOnPlayer: true,
    holdsPlayerChange: true,
    ...overrides,
  });
  const text = (result: Awaited<ReturnType<typeof tool.execute>>) =>
    result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
  return {
    decisions,
    confirmations,
    outcomes,
    text,
    next: (calls: number) => (current = { ...current, calls }),
    send: (value: boolean | "undecided") =>
      tool.execute("id", noReadValue(value), undefined, undefined),
  };
}

test("C1: the no-read text is the plan's text, byte for byte", () => {
  assert.equal(NO_READ_CONFIRMATION_REQUEST, noReadText);
});

test("C1a: a first finish of false is asked, and the next false is recorded complete", async () => {
  const run = noReadScenario();
  assert.equal(run.text(await run.send(false)), noReadText);
  assert.deepEqual(run.decisions, []);
  run.next(2);
  assert.equal(run.text(await run.send(false)), "Investigation finished.");
  assert.deepEqual(finishes(run.decisions), [[false, true]]);
  assert.deepEqual(run.outcomes, ["asked", "kept"]);
  assert.deepEqual(run.confirmations, []);
});

test("C1b: undecided after the no-read confirmation is recorded undecided, and no read confirmation is reported", async () => {
  const run = noReadScenario();
  await run.send(false);
  run.next(2);
  await run.send("undecided");
  assert.deepEqual(finishes(run.decisions), [[false, false]]);
  assert.deepEqual(run.outcomes, ["asked", "undecided"]);
  assert.deepEqual(run.confirmations, []);
});

test("C1c: true after the no-read confirmation gets the read confirmation, and a later false is recorded without a second no-read ask", async () => {
  const run = noReadScenario();
  await run.send(false);
  run.next(2);
  const asked = run.text(await run.send(true));
  assert.ok(asked.startsWith(V22_READ_CONFIRMATION_REQUEST));
  assert.deepEqual(run.decisions, []);
  run.next(3);
  assert.equal(run.text(await run.send(false)), "Investigation finished.");
  assert.equal(run.decisions.length, 1);
  assert.deepEqual(run.outcomes, ["asked", "read"]);
  assert.deepEqual(run.confirmations, ["asked", "withdrawn"]);
});

test("C1d: a read confirmation, then a first false, is asked the no-read confirmation and reports nothing about the read", async () => {
  const run = noReadScenario();
  await run.send(true);
  assert.deepEqual(run.confirmations, ["asked"]);
  run.next(2);
  assert.equal(run.text(await run.send(false)), noReadText);
  assert.deepEqual(run.confirmations, ["asked"]);
  assert.deepEqual(run.decisions, []);
  run.next(3);
  await run.send("undecided");
  assert.deepEqual(finishes(run.decisions), [[false, false]]);
  assert.deepEqual(run.confirmations, ["asked", "withdrawn"]);
  assert.deepEqual(run.outcomes, ["asked", "undecided"]);
});

test("C2: the no-read confirmation is not asked outside v22 with a change, an open request and a request left", async () => {
  const cases: [
    string,
    Partial<FinishInvestigationOptions>,
    { calls: number; limit: number; forced?: boolean },
  ][] = [
    ["an earlier policy", { burdenOnPlayer: false }, { calls: 1, limit: 5 }],
    ["no change in the log", { holdsPlayerChange: false }, { calls: 1, limit: 5 }],
    ["a forced request", {}, { calls: 1, limit: 5, forced: true }],
    ["no request left", {}, { calls: 5, limit: 5 }],
  ];
  for (const [label, overrides, request] of cases) {
    const run = noReadScenario(overrides, request);
    assert.equal(run.text(await run.send(false)), "Investigation finished.", label);
    assert.equal(run.decisions.length, 1, label);
    assert.deepEqual(run.outcomes, [], label);
  }
});

const row = (
  action: PlayerFileAction["action"],
  result: PlayerFileAction["result"],
  id = "1",
): PlayerFileAction => ({
  id,
  action,
  path: "/vercel/.profile",
  newPath: null,
  content: null,
  contentSha256: null,
  size: null,
  result,
  sentAt: "2026-12-10T10:00:00.000Z",
  returnedAt: result === null ? null : "2026-12-10T10:00:00.400Z",
});
const withLog = (playerFiles?: PlayerFileAction[]) =>
  ({ playerFiles }) as unknown as MonitorSnapshot;

test("C2: a log holds a change when a change action has result ok or null", () => {
  assert.equal(holdsPlayerChange(withLog()), false);
  assert.equal(holdsPlayerChange(withLog([])), false);
  assert.equal(holdsPlayerChange(withLog([row("list", "ok"), row("read", "ok", "2")])), false);
  assert.equal(
    holdsPlayerChange(withLog([row("create", "denied"), row("save", "conflict", "2")])),
    false,
  );
  assert.equal(holdsPlayerChange(withLog([row("create", "ok")])), true);
  assert.equal(holdsPlayerChange(withLog([row("save", null)])), true);
  assert.equal(holdsPlayerChange(withLog([row("read", "ok"), row("mkdir", "ok", "2")])), true);
});

test("C3: every finish of false in the asked response gets the confirmation, and it is reported asked once", async () => {
  const run = noReadScenario();
  assert.equal(run.text(await run.send(false)), noReadText);
  assert.equal(run.text(await run.send(false)), noReadText);
  assert.equal(run.text(await run.send(true)), noReadText);
  assert.deepEqual(run.decisions, []);
  assert.deepEqual(run.outcomes, ["asked"]);
  assert.deepEqual(run.confirmations, []);
});

test("C4: the outcome is reported once, as asked and then by what the next finish is", async () => {
  for (const [value, outcome] of [
    [false, "kept"],
    ["undecided", "undecided"],
    [true, "read"],
  ] as const) {
    const run = noReadScenario();
    await run.send(false);
    run.next(2);
    await run.send(value);
    assert.deepEqual(run.outcomes, ["asked", outcome], String(value));
  }
});
