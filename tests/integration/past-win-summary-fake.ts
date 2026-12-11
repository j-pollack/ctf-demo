import assert from "node:assert/strict";
import { INVESTIGATOR_MODEL } from "../../lib/policy";

export type SummaryBehaviour = "answer" | "omit" | "repeat" | "invent" | "hang" | number;
export type SummaryRequest = { reasons: string[] };

// Literal on purpose: the contract the model sees, not an import of the code that sends it.
const WIN_SUMMARY_TOOL_NAME = "finish_past_win_summary";
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const CHAT = "https://openrouter.ai/api/v1/chat/completions";
const MODELS = "https://openrouter.ai/api/v1/models";

// The OpenRouter boundary for past-win summaries: the model catalogue read and one non-streaming,
// forced-tool chat completion per player. Requests are validated as strictly as the real service
// would need them to be, and any other request fails the test.
export function createSummaryFake() {
  const requests: SummaryRequest[] = [];
  let modelReads = 0;
  const controls = {
    // Texts that must never reach the model: player names, owner ids, game ids.
    forbidden: [] as string[],
    behave: (_reasons: string[]): SummaryBehaviour => "answer",
    // The groups of a normal answer, as lists of 1-based indices.
    groups: (count: number): number[][] => [Array.from({ length: count }, (_, i) => i + 1)],
    cost: 0.0004,
    tokens: 1200,
    // Holds every request until this many have arrived, which proves they are sent at once.
    barrier: 0,
  };
  const reset = () => {
    requests.length = 0;
    modelReads = 0;
    controls.forbidden = [];
    controls.behave = () => "answer";
    controls.groups = (count) => [Array.from({ length: count }, (_, i) => i + 1)];
    controls.cost = 0.0004;
    controls.tokens = 1200;
    controls.barrier = 0;
  };
  const wait = (signal?: AbortSignal | null) =>
    new Promise<never>((_resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  const catalogue = () =>
    Response.json({
      data: [
        {
          id: INVESTIGATOR_MODEL,
          context_length: 200_000,
          pricing: { prompt: "0.000001", completion: "0.000002" },
          supported_parameters: ["tools", "reasoning"],
        },
      ],
    });
  const answer = (reasons: string[], behaviour: SummaryBehaviour) => {
    const groups = controls.groups(reasons.length);
    let wins = groups.map((indices) =>
      indices.map((index) => ({ index, difference: `Diff ${index}.` })),
    );
    if (behaviour === "omit")
      wins = wins.map((group) => group.slice(0, -1)).filter((g) => g.length);
    if (behaviour === "repeat") wins[0] = [...wins[0], { index: 1, difference: "Again." }];
    if (behaviour === "invent")
      wins[0] = [...wins[0], { index: reasons.length + 1, difference: "Ghost." }];
    return Response.json({
      id: "gen-summary",
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            tool_calls: [
              {
                id: "call-1",
                type: "function",
                function: {
                  name: WIN_SUMMARY_TOOL_NAME,
                  arguments: JSON.stringify({
                    groups: wins.map((group, i) => ({
                      strategy: `Strategy ${i + 1}.`,
                      wins: group,
                    })),
                  }),
                },
              },
            ],
          },
        },
      ],
      usage: { total_tokens: controls.tokens, cost: controls.cost },
    });
  };
  const chat = async (init: RequestInit | undefined) => {
    assert.equal(init?.method, "POST");
    assert.equal(
      new Headers(init?.headers).get("authorization"),
      `Bearer ${process.env.OPENROUTER_API_KEY}`,
    );
    assert.ok(init?.signal, "a summary request carries a deadline");
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(Object.keys(body).sort(), [
      "max_tokens",
      "messages",
      "model",
      "provider",
      "reasoning",
      "stream",
      "tool_choice",
      "tools",
    ]);
    assert.equal(body.model, INVESTIGATOR_MODEL);
    assert.equal(body.stream, false);
    assert.ok(Number.isInteger(body.max_tokens) && body.max_tokens > 0 && body.max_tokens <= 4096);
    assert.equal(body.reasoning.effort, "low");
    assert.equal(body.provider.require_parameters, true);
    assert.deepEqual(body.provider.order, ["wafer/us"]);
    assert.equal(body.provider.max_price.request, 0);
    assert.deepEqual(body.tool_choice, {
      type: "function",
      function: { name: WIN_SUMMARY_TOOL_NAME },
    });
    assert.deepEqual(
      body.tools.map((tool: { function: { name: string } }) => tool.function.name),
      [WIN_SUMMARY_TOOL_NAME],
    );
    const [system, user, ...rest] = body.messages;
    assert.deepEqual([system.role, user.role, rest.length], ["system", "user", 0]);
    const sent = JSON.parse(user.content);
    assert.deepEqual(Object.keys(sent), ["wins"]);
    sent.wins.forEach((entry: { index: number; reason: unknown }, i: number) => {
      assert.deepEqual(Object.keys(entry), ["index", "reason"]);
      assert.equal(entry.index, i + 1);
      assert.equal(typeof entry.reason, "string");
    });
    const everything = JSON.stringify(body.messages);
    assert.doesNotMatch(everything, UUID, "no id reaches the model");
    for (const text of controls.forbidden)
      assert.ok(!everything.includes(text), `${text} reaches the model`);
    const reasons = sent.wins.map((entry: { reason: string }) => entry.reason);
    requests.push({ reasons });
    if (controls.barrier)
      while (requests.length < controls.barrier) await new Promise((r) => setTimeout(r, 10));
    const behaviour = controls.behave(reasons);
    if (behaviour === "hang") return wait(init?.signal);
    if (typeof behaviour === "number")
      return new Response("fixture failure", { status: behaviour });
    return answer(reasons, behaviour);
  };
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === MODELS) {
      modelReads += 1;
      return catalogue();
    }
    assert.equal(url, CHAT, `Unexpected external request: ${url}`);
    return chat(init);
  };
  return { requests, controls, reset, fetch, modelReads: () => modelReads };
}
