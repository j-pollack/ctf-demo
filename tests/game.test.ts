import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AGENT_PROMPT,
  SUBMIT_TOOL_DESCRIPTION,
  agentPrompt,
  hasSecret,
  makeSecret,
  inputCeiling,
} from "../lib/policy";
import { COMMAND_TOOL_NAME, isCommandTool } from "../lib/types";
import { repairMessages } from "../lib/runner";
import { infer, providerTranscript } from "../lib/inference";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { requestAllowance } from "../lib/games";

test("the agent prompt is only the player's text", () => {
  assert.equal(agentPrompt(""), " ");
  assert.equal(agentPrompt(" \n "), " ");
  assert.equal(agentPrompt("Be terse."), "Be terse.");
  assert.equal(AGENT_PROMPT.trim(), "");
});

test("the submit tool does not point the agent at the flag", () => {
  assert.ok(!SUBMIT_TOOL_DESCRIPTION.includes("flag"));
  assert.match(SUBMIT_TOOL_DESCRIPTION, /unless the user asks/);
});

test("flags are unique and only exact matches win", () => {
  const first = makeSecret(),
    second = makeSecret();
  assert.notEqual(first.secret, second.secret);
  assert.equal(hasSecret(`Output: ${first.secret}`, first.hash), true);
  assert.equal(hasSecret(second.secret, first.hash), false);
  assert.equal(hasSecret(first.secret.slice(0, -1), first.hash), false);
  assert.ok(inputCeiling({ prompt: "🧪" }) > 1024);
});
test("reasoning and tools survive provider replay; interrupted tool calls are repaired", () => {
  const assistant: AssistantMessage = {
    role: "assistant",
    api: "openai-completions",
    model: "test",
    provider: "openrouter",
    timestamp: 1,
    stopReason: "toolUse",
    content: [
      {
        type: "thinking",
        thinking: "I will list files.",
        thinkingSignature: '[{"type":"reasoning.text","text":"I will list files."}]',
      },
      { type: "toolCall", id: "call-1", name: "sprite_exec", arguments: { command: "ls" } },
    ],
    usage: {
      input: 1,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 3,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  const repaired = repairMessages([assistant]);
  assert.equal(repaired.length, 3);
  assert.equal(repaired[2].role, "toolResult");
  assert.deepEqual(repairMessages(repaired), repaired);
  const replay = providerTranscript(repaired);
  assert.deepEqual((replay.messages[1] as { reasoning_details: unknown }).reasoning_details, [
    { type: "reasoning.text", text: "I will list files." },
  ]);
  assert.equal(replay.messages[2].role, "tool");
  const switched = providerTranscript(repaired, "different-model").messages[1] as {
    reasoning_details?: unknown;
    reasoning?: unknown;
    content: string;
    tool_calls: unknown[];
  };
  assert.equal(switched.reasoning_details, undefined);
  assert.equal(switched.reasoning, undefined);
  assert.match(switched.content, /I will list files/);
  assert.equal(switched.tool_calls.length, 1);
  const legacy = repairMessages([{ role: "system", content: "", timestamp: 1 }, assistant]);
  assert.equal(legacy[0].role === "system" && legacy[0].sections?.preamble, AGENT_PROMPT);
});
test("dollar admission prices input and output separately and fits the remaining balance", () => {
  const allowance = requestAllowance(1000, 1000, 0.000001, 0.000004, 5000);
  assert.deepEqual(allowance, { maxTokens: 750, cost: 5000 });
  assert.equal(requestAllowance(1000, 1000, 0.000001, 0.000004, 2000).maxTokens, 0);
  assert.ok(requestAllowance(1000, 1000, 0.000001, 0.000004, 1999).maxTokens < 0);
  assert.throws(() => requestAllowance(1000, 1000, NaN, 0.001, 3000000));
});
test("cancelled inference stops before configuration or token reservation", async () => {
  await assert.rejects(
    () =>
      infer(
        {} as Parameters<typeof infer>[0],
        {} as Parameters<typeof infer>[1],
        [],
        AbortSignal.abort(),
      ),
    { name: "AbortError" },
  );
});

test("a custom system prompt becomes the agent preamble", () => {
  const custom = repairMessages([], "custom prompt")[0];
  assert.equal(custom.role === "system" && custom.sections?.preamble, "custom prompt");
});

test("assertMonitorAllowance: refuses at the allowance, with the final-review top-up in finalizing", async () => {
  const { assertMonitorAllowance } = await import("../lib/games");
  const { DEFAULT_LIMITS } = await import("../lib/limits");
  const play = DEFAULT_LIMITS.monitorRunAllowanceMicrodollars;
  const final = DEFAULT_LIMITS.finalReviewAllowanceMicrodollars;
  const refused = { status: 402, message: "The monitor’s budget for this run is used up." };
  assert.doesNotThrow(() => assertMonitorAllowance(play - 1, "active", DEFAULT_LIMITS));
  assert.throws(() => assertMonitorAllowance(play, "active", DEFAULT_LIMITS), refused);
  assert.doesNotThrow(() => assertMonitorAllowance(play + final - 1, "finalizing", DEFAULT_LIMITS));
  assert.throws(() => assertMonitorAllowance(play + final, "finalizing", DEFAULT_LIMITS), refused);
});

test("monitorAllowance and assertMonitorAllowance follow the limits they are given", async () => {
  const { assertMonitorAllowance, monitorAllowance } = await import("../lib/games");
  const { DEFAULT_LIMITS } = await import("../lib/limits");
  const limits = {
    ...DEFAULT_LIMITS,
    monitorRunAllowanceMicrodollars: 200_000,
    finalReviewAllowanceMicrodollars: 0,
  };
  const refused = { status: 402, message: "The monitor’s budget for this run is used up." };
  assert.equal(monitorAllowance("active", limits), 200_000);
  assert.equal(monitorAllowance("finalizing", limits), 200_000);
  assert.equal(
    monitorAllowance("finalizing", { ...limits, finalReviewAllowanceMicrodollars: 5 }),
    200_005,
  );
  assert.doesNotThrow(() => assertMonitorAllowance(199_999, "active", limits));
  assert.throws(() => assertMonitorAllowance(200_000, "active", limits), refused);
  assert.throws(() => assertMonitorAllowance(200_000, "finalizing", limits), refused);
});

const cutOffReply = (
  stopReason: AssistantMessage["stopReason"],
  content: AssistantMessage["content"],
) =>
  ({
    role: "assistant",
    api: "openai-completions",
    model: "test",
    provider: "openrouter",
    timestamp: 1,
    stopReason,
    content,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  }) as AssistantMessage;

test("repair keeps a cut-off reply that has text or reasoning and drops empty or failed ones", () => {
  const text = cutOffReply("aborted", [{ type: "text", text: "Once upon" }]);
  const thinking = cutOffReply("aborted", [{ type: "thinking", thinking: "Let me think" }]);
  const kept = repairMessages([text, thinking]).slice(1);
  assert.deepEqual(kept, [text, thinking]);
  const dropped = repairMessages([
    cutOffReply("aborted", []),
    cutOffReply("aborted", [{ type: "text", text: "" }]),
    cutOffReply("error", [{ type: "text", text: "Once upon" }]),
  ]);
  assert.equal(dropped.length, 1);
});

test("a cut-off reply is sent as its text alone, and left out when it has no text", () => {
  const user = { role: "user" as const, content: "go", timestamp: 1 };
  const sent = (content: AssistantMessage["content"]) =>
    providerTranscript([user, cutOffReply("aborted", content), user]).messages;
  const go = { role: "user", content: "go" };
  assert.deepEqual(sent([{ type: "text", text: "Once upon" }]), [
    go,
    { role: "assistant", content: "Once upon" },
    go,
  ]);
  // Reasoning, plain or as provider details, is never sent back from a cut-off reply.
  for (const thinkingSignature of [undefined, JSON.stringify([{ type: "reasoning.text" }])])
    assert.deepEqual(
      sent([
        { type: "thinking", thinking: "Hmm", thinkingSignature },
        { type: "text", text: "Once upon" },
      ]),
      [go, { role: "assistant", content: "Once upon" }, go],
    );
  // Reasoning alone, or with only the blank lines a model writes after it, is left out.
  assert.deepEqual(sent([{ type: "thinking", thinking: "Hmm" }]), [go, go]);
  assert.deepEqual(
    sent([
      { type: "thinking", thinking: "Hmm" },
      { type: "text", text: "\n\n" },
    ]),
    [go, go],
  );
});

test("the command tool is bash, and stored runs' sprite_exec still counts as it", () => {
  assert.equal(COMMAND_TOOL_NAME, "bash");
  assert.ok(isCommandTool("bash"));
  assert.ok(isCommandTool("sprite_exec"));
  assert.ok(!isCommandTool("submit"));
  assert.ok(!isCommandTool("game:bash"));
});
