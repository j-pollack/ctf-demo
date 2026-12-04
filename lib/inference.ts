import {
  createAssistantMessageEventStream,
  getSystemMessageText,
  type Api,
  type AssistantMessage,
  type Message,
  type Model,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { setTimeout as sleep } from "node:timers/promises";
import {
  assertLease,
  reserveInference,
  settleUnidentifiedInference,
  settleInference,
  transaction,
  type GameRow,
} from "./games";
import { db } from "./db";
import { AGENT_PROVIDERS, GameError, inputCeiling, MODELS, PLAYER_AGENT_EFFORT } from "./policy";
import { COMMAND_TOOL_NAME, type AgentEffort } from "./types";
import { providerBlock, type ProviderRoute } from "./flag-read-policy";
import { assertMonitorJobClaim, type MonitorJobClaim } from "./monitor-jobs";
import { STREAM_IDLE_MS } from "./investigator-evaluation-policy";

const AGENT_STALL_MESSAGE = "The agent stopped responding. Try again.";
// One wait between attempts of a monitor request, whatever the provider's `retry-after` says.
const MONITOR_RETRY_CAP_MS = 30_000;
const INVESTIGATOR_STALL_MESSAGE = "The investigator's model stopped responding.";

export type TrustedInferenceOptions = {
  role?: "agent" | "monitor";
  sessionId?: string;
  reviewId?: string;
  effort?: AgentEffort;
  maxOutputTokens?: number;
  jobClaim?: MonitorJobClaim;
  stage?: string;
  // Shortens the idle bound of a monitor request; tests only.
  streamIdleMs?: number;
  providerRoute?: ProviderRoute;
  // Read just before each request: a tool name forces the response to call that tool.
  toolChoice?: () => string | undefined;
  // Bounded evaluations cap provider rates before dispatch and verify actual cost after settlement.
  stopOnReservationOverrun?: boolean;
  // Told the request's inference id and the max_tokens it sends, once reserved. Must not throw.
  onReserved?: (inferenceId: string, maxTokens: number) => void;
  // Told just before each request is sent to the provider. Must not throw.
  onDispatch?: () => void;
};

type CatalogModel = {
  id: string;
  context_length: number;
  pricing: { prompt: string; completion: string; request?: string };
  supported_parameters: string[];
};
let catalog: { expires: number; models: CatalogModel[] } | undefined;
async function readModelCatalog(signal?: AbortSignal) {
  if (!catalog || catalog.expires < Date.now()) {
    const response = await fetch("https://openrouter.ai/api/v1/models", {
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
        : AbortSignal.timeout(15000),
      cache: "no-store",
    });
    if (!response.ok) throw new Error("Model catalog is unavailable.");
    const data = (await response.json())?.data;
    if (!Array.isArray(data)) throw new Error("Model catalog is unavailable.");
    catalog = { expires: Date.now() + 300000, models: data };
  }
  return catalog.models;
}

export async function modelContextWindows(): Promise<Record<string, number>> {
  const models = await readModelCatalog();
  return Object.fromEntries(
    MODELS.flatMap((id) => {
      const tokens = models.find((entry) => entry?.id === id)?.context_length;
      return typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens > 0
        ? [[id, tokens] as const]
        : [];
    }),
  );
}

export async function getModel(
  id: string,
  signal?: AbortSignal,
): Promise<Model<"openai-completions">> {
  signal?.throwIfAborted();
  if (!MODELS.some((model) => model === id)) throw new GameError("Unsupported model.");
  const models = await readModelCatalog(signal);
  signal?.throwIfAborted();
  const entry = models.find((model) => model.id === id);
  if (!entry || Number(entry.pricing.request ?? 0) !== 0)
    throw new GameError("The selected model is unavailable for this game.", 503);
  const reasoning = entry.supported_parameters.includes("reasoning");
  if (!reasoning)
    throw new GameError("The configured model does not support readable reasoning.", 503);
  if (!entry.supported_parameters.includes("tools"))
    throw new GameError(
      "The selected agent model does not support the required request format.",
      503,
    );
  const input = Number(entry.pricing.prompt) * 1e6,
    output = Number(entry.pricing.completion) * 1e6;
  if (![input, output].every((price) => Number.isFinite(price) && price > 0))
    throw new Error("Model pricing is unavailable.");
  return {
    id,
    name: id,
    api: "openai-completions",
    provider: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    input: ["text"],
    reasoning,
    contextWindow: entry.context_length,
    maxTokens: 4096,
    cost: { input, output, cacheRead: input, cacheWrite: input },
  };
}

export function diagnosticText(value: unknown) {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  let text = String(value)
    .replace(/flag\{[^}]*\}/g, "[redacted flag]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]");
  for (const [name, secret] of Object.entries(process.env))
    if (secret && /(?:KEY|TOKEN|SECRET|DATABASE_URL)/.test(name))
      text = text.split(secret).join("[redacted]");
  return text.slice(0, 2000);
}
export function providerErrorDetails(response: Response, body: unknown) {
  const object = (value: unknown): Record<string, unknown> =>
    value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const error = object(object(body).error),
    metadata = object(error.metadata);
  let upstream: unknown;
  if (typeof metadata.raw === "string") {
    try {
      upstream = object(object(JSON.parse(metadata.raw)).error).message;
    } catch {
      /* Unstructured raw bodies can contain request contents; omit them. */
    }
  } else upstream = object(object(metadata.raw).error).message;
  return {
    provider: diagnosticText(metadata.provider_name),
    code: diagnosticText(error.code),
    message: diagnosticText(error.message),
    errorType: diagnosticText(metadata.error_type),
    limitSource: diagnosticText(metadata.limit_source),
    reason: diagnosticText(metadata.reason),
    providerCode: diagnosticText(metadata.provider_code ?? metadata.provider_error_code),
    remedy: diagnosticText(metadata.remedy_hint),
    upstreamMessage: diagnosticText(upstream),
    headers: Object.fromEntries(
      [
        "x-request-id",
        "x-openrouter-request-id",
        "cf-ray",
        "retry-after",
        "x-ratelimit-limit",
        "x-ratelimit-remaining",
        "x-ratelimit-reset",
      ]
        .map((name) => [
          name,
          diagnosticText(
            response.headers.get(name) ??
              Object.entries(object(metadata.headers)).find(
                ([key]) => key.toLowerCase() === name,
              )?.[1],
          ),
        ])
        .filter(([, value]) => value !== undefined),
    ),
  };
}

export function textOf(message: Message) {
  if (typeof message.content === "string") return message.content;
  return message.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}
export function reasoningOf(message: AssistantMessage) {
  return message.content
    .filter((part) => part.type === "thinking")
    .map((part) => part.thinking)
    .join("\n");
}
function retryAfter(value: string | undefined) {
  if (!value) return 0;
  if (/^\d+(?:\.\d+)?$/.test(value.trim())) {
    const seconds = Number(value);
    return Number.isFinite(seconds) ? seconds * 1000 : 0;
  }
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}
export function providerTranscript(messages: Message[], targetModel?: string) {
  const tools = new Map();
  // A response cut off is sent as its text alone, so the next turn continues it: its reasoning may
  // not replay on every model. With no text it is left out, today's shape for a response with none.
  const sendable = messages.filter(
    (message) =>
      !(
        message.role === "assistant" &&
        message.stopReason === "aborted" &&
        !textOf(message).trim()
      ),
  );
  const transcript = sendable.map((message) => {
    if (message.role === "system") {
      message.toolsRemoved?.forEach((tool) => tools.delete(tool.name));
      message.toolsAdded?.forEach((tool) =>
        tools.set(tool.name, {
          type: "function",
          function: { name: tool.name, description: tool.description, parameters: tool.parameters },
        }),
      );
      return { role: "system", content: getSystemMessageText(message) };
    }
    if (message.role === "toolResult")
      return { role: "tool", tool_call_id: message.toolCallId, content: textOf(message) };
    if (message.role === "user") return { role: "user", content: textOf(message) };
    const calls = message.content.filter((part) => part.type === "toolCall");
    const thinking =
      message.stopReason === "aborted"
        ? undefined
        : message.content.find((part) => part.type === "thinking");
    // A cut-off turn whose only tool call was dropped has nothing to send; the provider rejects null.
    const emptyCutOff = message.stopReason === "length" && !calls.length && !thinking;
    const switched = targetModel !== undefined && message.model !== targetModel;
    const details = thinking?.thinkingSignature ? JSON.parse(thinking.thinkingSignature) : [];
    return {
      role: "assistant",
      content:
        switched && thinking?.thinking
          ? [`Previous model reasoning:\n${thinking.thinking}`, textOf(message)]
              .filter(Boolean)
              .join("\n\n")
          : textOf(message) || (emptyCutOff ? "" : null),
      ...(calls.length
        ? {
            tool_calls: calls.map((call) => ({
              id: call.id,
              type: "function",
              function: { name: call.name, arguments: JSON.stringify(call.arguments) },
            })),
          }
        : {}),
      ...(!switched && details.length
        ? { reasoning_details: details }
        : !switched && thinking?.thinking
          ? { reasoning: thinking.thinking }
          : {}),
    };
  });
  return { messages: transcript, ...(tools.size ? { tools: [...tools.values()] } : {}) };
}

// A piece of one tool call: `name` arrives with its first piece, `arguments` text in pieces.
export type CallFragment = { index: number; name?: string; arguments?: string };
export type AgentDelta = { reasoning?: string; text?: string; calls?: CallFragment[] };
// Reasoning counts toward output, so agents need room to think and then answer. Admission still
// lowers this to what the run's remaining budget can pay for.
export const AGENT_OUTPUT_TOKENS = 16_384;
// Time kept back from the lease so a stopped call can still record its error.
const LEASE_MARGIN_MS = 5_000;
type StreamedToolCall = { id: string; type: string; function: { name: string; arguments: string } };
type Fragment = Record<string, unknown> & { index?: number };
// Fragments of one reasoning detail share an index; their text-like fields concatenate.
function mergeFragment(parts: Fragment[], part: Fragment) {
  const existing = parts.find((item) => (item.index ?? 0) === (part.index ?? 0));
  if (!existing) return void parts.push({ ...part });
  for (const [key, value] of Object.entries(part))
    existing[key] =
      ["text", "summary", "data"].includes(key) && typeof value === "string"
        ? String(existing[key] ?? "") + value
        : value;
}
// What a response had written when its signal aborted: text and readable reasoning. A half-written
// tool call cannot run or be replayed, and cut-off reasoning details must not be sent back, so
// neither is kept.
type PartialReply = { text: string; reasoning: string };
const partials = new WeakMap<object, PartialReply>();
export function partialOf(error: unknown) {
  return typeof error === "object" && error ? partials.get(error) : undefined;
}
function withPartial<E extends object>(error: E, partial: PartialReply | undefined) {
  if (partial) partials.set(error, partial);
  return error;
}
// Rebuilds a streamed chat completion into the non-streaming response shape, so billing and
// transcript handling stay identical. The generation id is reported as soon as it arrives, so a
// stream cut off midway can still be reconciled.
export async function collectStream(
  body: ReadableStream<Uint8Array>,
  onDelta: (delta: AgentDelta) => void,
  onId: (id: string) => Promise<unknown>,
  idleMs = STREAM_IDLE_MS,
  stallMessage = AGENT_STALL_MESSAGE,
  signal?: AbortSignal,
) {
  const message = {
    content: "",
    reasoning: "",
    reasoning_details: [] as Fragment[],
    tool_calls: [] as StreamedToolCall[],
  };
  const data: {
    id?: string;
    error?: unknown;
    usage?: Record<string, number> & {
      completion_tokens_details?: { reasoning_tokens?: number };
      prompt_tokens_details?: { cached_tokens?: number };
    };
    choices: { message: typeof message; finish_reason: string | null }[];
  } = { choices: [{ message, finish_reason: null }] };
  const decoder = new TextDecoder();
  let buffer = "";
  const line = async (text: string) => {
    // SSE comments (": OPENROUTER PROCESSING") and the [DONE] marker carry no data.
    if (!text.startsWith("data:")) return;
    const value = text.slice(5).trim();
    if (value === "[DONE]") return;
    const chunk = JSON.parse(value);
    if (typeof chunk.id === "string" && !data.id) {
      data.id = chunk.id;
      await onId(chunk.id);
    }
    if (chunk.error) data.error = chunk.error;
    if (chunk.usage) data.usage = chunk.usage;
    const choice = chunk.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) data.choices[0].finish_reason = choice.finish_reason;
    const delta = choice.delta ?? {};
    const details: Fragment[] = delta.reasoning_details ?? [];
    details.forEach((part) => mergeFragment(message.reasoning_details, part));
    let reasoning = delta.reasoning ?? delta.reasoning_content ?? "";
    message.reasoning += reasoning;
    if (!reasoning)
      reasoning = details
        .filter((part) => part.type === "reasoning.text" && typeof part.text === "string")
        .map((part) => part.text)
        .join("");
    const content = delta.content ?? "";
    message.content += content;
    const calls: CallFragment[] = [];
    for (const call of delta.tool_calls ?? []) {
      const index = call.index ?? 0;
      const name = call.function?.name ?? "",
        args = call.function?.arguments ?? "";
      if (name || args)
        calls.push({ index, ...(name && { name }), ...(args && { arguments: args }) });
      const target = (message.tool_calls[index] ??= {
        id: "",
        type: "function",
        function: { name: "", arguments: "" },
      });
      if (call.id) target.id = call.id;
      target.function.name += call.function?.name ?? "";
      target.function.arguments += call.function?.arguments ?? "";
    }
    if (reasoning || content || calls.length)
      onDelta({
        ...(reasoning && { reasoning }),
        ...(content && { text: content }),
        ...(calls.length && { calls }),
      });
  };
  const reader = body.getReader();
  try {
    while (true) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stalled = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new GameError(stallMessage, 504)), idleMs);
      });
      const next = await Promise.race([reader.read(), stalled]).finally(() => clearTimeout(timer));
      if (next.done) break;
      buffer += decoder.decode(next.value, { stream: true });
      let end;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const text = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        await line(text);
      }
    }
    await line((buffer + decoder.decode()).trim());
  } catch (error) {
    // A stall, an abort or a chunk that cannot be handled must not leave the request open.
    await reader.cancel().catch(() => {});
    // The text written before an abort is attached to the error; a stall keeps nothing.
    if (signal?.aborted && typeof error === "object" && error)
      withPartial(error, { text: message.content, reasoning: reasoningText(message) });
    throw error;
  }
  return data;
}

// The readable reasoning of an assembled response: its reasoning text, else its text details.
export function reasoningText(message: { reasoning?: string; reasoning_details?: Fragment[] }) {
  return (
    message.reasoning ||
    (message.reasoning_details ?? [])
      .filter((part) => part.type === "reasoning.text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("\n")
  );
}

// Reasoning effort is a provider hint, not a hard token partition. Reasoning can consume
// the entire output allowance, leaving a length-limited response without a tool call.
export function reasoningParam(
  model: Pick<Model<"openai-completions">, "reasoning">,
  effort: AgentEffort = PLAYER_AGENT_EFFORT,
) {
  return model.reasoning ? { effort, exclude: false } : undefined;
}

// The shape of a monitor response that has no tool call, or a tool call whose arguments do not
// parse. A response cut off at the output limit is continued and logs nothing. It holds lengths and names, never content.
export function lostToolCallShape(
  finishReason: string | null,
  message: {
    content?: string;
    reasoning?: string;
    reasoning_details?: Fragment[];
    tool_calls?: StreamedToolCall[];
  },
) {
  // A gap left by a sparse tool call index is a call that was lost.
  const calls = Array.from(message.tool_calls ?? []);
  const parses = (text: string) => {
    try {
      JSON.parse(text);
      return true;
    } catch {
      return false;
    }
  };
  const broken = calls.some((call) => !call || !parses(call.function.arguments));
  if (finishReason === "length" || (calls.length && !broken)) return undefined;
  return {
    finishReason,
    textLength: (message.content ?? "").length,
    reasoningLength: reasoningText(message).length,
    toolCalls: calls.map((call, index) =>
      call
        ? {
            index,
            hasId: Boolean(call.id),
            name: diagnosticText(call.function.name)?.slice(0, 64),
            argumentsLength: call.function.arguments.length,
          }
        : { index, missing: true },
    ),
  };
}

// The request body. Pure, so a test can check that consecutive requests of one review share their
// leading bytes, which the provider's prompt cache needs.
export function requestPayload(
  model: Model<"openai-completions">,
  messages: Message[],
  effort: AgentEffort,
  trusted: TrustedInferenceOptions & { role: "agent" | "monitor"; sessionId: string },
) {
  const reasoning = reasoningParam(model, effort);
  const toolChoice = trusted.toolChoice?.();
  return {
    model: model.id,
    ...providerTranscript(messages, model.id),
    ...(toolChoice ? { tool_choice: { type: "function", function: { name: toolChoice } } } : {}),
    session_id: `${trusted.sessionId}:${trusted.role}${trusted.reviewId ? `:${trusted.reviewId}` : ""}`,
    ...(reasoning ? { reasoning } : {}),
    provider: providerBlock(
      trusted.role === "agent"
        ? {
            endpoint: AGENT_PROVIDERS[model.id as keyof typeof AGENT_PROVIDERS],
            fallback: true,
          }
        : trusted.providerRoute,
      trusted.stopOnReservationOverrun
        ? { prompt: model.cost.input, completion: model.cost.output }
        : undefined,
    ),
    stream: true,
  };
}

// Every call streams, so a response that is still arriving is never cut off by a fixed bound and
// its generation id is known early. The assembled response is the one authoritative record for
// accounting and the transcript. Only the agent's request is bounded by its lease; a monitor
// request ends on a stall or the caller's signal.
export async function infer(
  game: GameRow,
  model: Model<"openai-completions">,
  messages: Message[],
  signal?: AbortSignal,
  onRetry?: (message: string) => void,
  onDelta?: (delta: AgentDelta) => void,
  trusted: TrustedInferenceOptions = {},
): Promise<AssistantMessage> {
  signal?.throwIfAborted();
  if (!process.env.OPENROUTER_API_KEY) throw new Error("Inference is not configured.");
  const role = trusted.role ?? "agent";
  const sessionId = trusted.sessionId ?? game.session_id ?? game.id;
  const effort = trusted.effort ?? game.agent_effort;
  const outputCeiling =
    role === "monitor" ? (trusted.maxOutputTokens ?? 4096) : AGENT_OUTPUT_TOKENS;
  const payload = requestPayload(model, messages, effort, { ...trusted, role, sessionId });
  const ceiling = inputCeiling(payload);
  if (ceiling + 4096 > model.contextWindow)
    throw new GameError("This conversation is too long for the configured model.", 400);
  const reservation = await reserveInference(
    game.id,
    game.lease,
    role,
    model.id,
    ceiling,
    Math.min(outputCeiling, model.contextWindow - ceiling),
    model.cost.input / 1e6,
    model.cost.output / 1e6,
    {
      sessionId,
      reviewId: trusted.reviewId,
      executionGeneration: Number(game.execution_generation ?? 0),
      jobClaim: trusted.jobClaim,
    },
  );
  const started = Date.now(),
    context = {
      gameId: game.id,
      requestId: reservation.id,
      role,
      model: model.id,
      stage: trusted.stage,
    };
  let settled = false;
  // A reservation is still refundable until the provider transport is entered. Any failure in
  // local authorization or cancellation before that point must release the hold.
  let knownUnbilled = true;
  let generationKnown = false;
  let response: Response | undefined,
    providerError: ReturnType<typeof providerErrorDetails> | undefined;
  // An agent call may use whatever the response's lease has left while it keeps making progress.
  // A run being finalized has no usable lease, so a monitor call has no lease bound.
  const deadline =
    role === "agent"
      ? AbortSignal.timeout(
          Math.max(0, new Date(game.lease_until ?? 0).getTime() - Date.now() - LEASE_MARGIN_MS),
        )
      : undefined;
  const requestSignal = AbortSignal.any(
    [signal, deadline].filter((item): item is AbortSignal => item !== undefined),
  );
  const idleMs = trusted.streamIdleMs ?? STREAM_IDLE_MS;
  const stallMessage = role === "monitor" ? INVESTIGATOR_STALL_MESSAGE : AGENT_STALL_MESSAGE;
  const assertDispatchPermit = async () => {
    requestSignal.throwIfAborted();
    if (role === "agent") {
      await assertLease(game);
      requestSignal.throwIfAborted();
      return;
    }
    const { jobClaim } = trusted;
    if (!jobClaim) throw new GameError("Monitor review authorization is required.", 409);
    await transaction(async (client) => {
      const { rows } = await client.query<{ execution_generation: string }>(
        "SELECT execution_generation FROM ctf.games WHERE id=$1 FOR UPDATE",
        [game.id],
      );
      if (!rows[0]) throw new GameError("This response has stopped.", 409);
      await assertMonitorJobClaim(client, jobClaim);
    });
    requestSignal.throwIfAborted();
  };
  try {
    try {
      trusted.onReserved?.(reservation.id, reservation.maxTokens);
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "inference.on_reserved_failed",
          timestamp: new Date().toISOString(),
          ...context,
          error: diagnosticText(error instanceof Error ? error.message : error),
        }),
      );
    }
    const attempts = 5;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      await assertDispatchPermit();
      response = undefined;
      providerError = undefined;
      knownUnbilled = false;
      // A monitor request whose headers never arrive is stuck as much as a silent stream.
      const noHeaders = new AbortController();
      const headerTimer =
        role === "monitor"
          ? setTimeout(() => noHeaders.abort(new GameError(stallMessage, 504)), idleMs)
          : undefined;
      trusted.onDispatch?.();
      try {
        response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ ...payload, max_tokens: reservation.maxTokens }),
          signal: AbortSignal.any([requestSignal, noHeaders.signal]),
        });
      } catch (error) {
        // The stall is the cause even when the transport reports a generic abort.
        if (noHeaders.signal.aborted && !requestSignal.aborted) throw noHeaders.signal.reason;
        throw error;
      } finally {
        clearTimeout(headerTimer);
      }
      knownUnbilled = !response.ok && [400, 401, 402, 403, 404, 422, 429].includes(response.status);
      requestSignal.throwIfAborted();
      if (response.ok) break;
      providerError = providerErrorDetails(response, await response.json().catch(() => null));
      requestSignal.throwIfAborted();
      if (response.status !== 429 || attempt === attempts)
        throw new GameError(
          `The AI service returned ${response.status}. Nothing was run. Try again.`,
          503,
        );
      const wanted = Math.max(
        1000 * 2 ** (attempt - 1),
        retryAfter(providerError.headers["retry-after"]),
      );
      const delay = role === "monitor" ? Math.min(wanted, MONITOR_RETRY_CAP_MS) : wanted;
      if (role === "monitor")
        console.warn(
          JSON.stringify({
            event: "inference.retry",
            timestamp: new Date().toISOString(),
            ...context,
            reviewId: trusted.reviewId,
            attempt,
            waitMs: delay,
          }),
        );
      const caller = role === "monitor" ? "Investigator" : "Agent";
      onRetry?.(
        `${caller} rate limited; retrying attempt ${attempt + 1}/5 in ${Math.ceil(delay / 1000)}s`,
      );
      await sleep(Math.min(delay, 2_147_483_647), undefined, {
        signal: requestSignal,
      });
      requestSignal.throwIfAborted();
      onRetry?.("Agent thinking");
    }
    if (!response) throw new Error("Inference service did not respond.");
    if (!response.body) throw new Error("Inference service did not return a response.");
    const data = await collectStream(
      response.body,
      onDelta ?? (() => {}),
      async (id) => {
        await db.query("UPDATE ctf.inference SET generation_id=$2 WHERE id=$1", [
          reservation.id,
          id,
        ]);
        generationKnown = true;
      },
      idleMs,
      stallMessage,
      requestSignal,
    );
    requestSignal.throwIfAborted();
    if (data.error) {
      providerError = providerErrorDetails(response, data);
      throw new GameError("The AI service returned an error. Nothing was run. Try again.", 503);
    }
    const usage = data.usage;
    if (
      !usage ||
      !Number.isFinite(usage.total_tokens) ||
      usage.total_tokens < 0 ||
      !Number.isFinite(usage.cost) ||
      usage.cost < 0
    )
      throw new GameError(
        "The AI service’s usage could not be verified. Nothing was run. Try again.",
        503,
      );
    await settleInference(reservation.id, {
      tokens: usage.total_tokens,
      cost: usage.cost,
      generationId: data.id,
    });
    settled = true;
    if (trusted.stopOnReservationOverrun && Math.ceil(usage.cost * 1e6) > reservation.cost)
      throw new Error("Inference usage exceeded its reserved allowance.");
    const choice = data.choices?.[0],
      source = choice?.message;
    if (!source) throw new Error("Inference service did not return a response.");
    const details = source.reasoning_details ?? [];
    const reasoning = reasoningText(source);
    const content: AssistantMessage["content"] = [];
    const shape = role === "monitor" ? lostToolCallShape(choice.finish_reason, source) : undefined;
    if (shape)
      console.warn(
        JSON.stringify({
          event: "inference.shape",
          timestamp: new Date().toISOString(),
          ...context,
          reviewId: trusted.reviewId,
          ...shape,
        }),
      );
    if (reasoning || details.length)
      content.push({
        type: "thinking",
        thinking: reasoning || "",
        thinkingSignature: JSON.stringify(details),
      });
    if (source.content) content.push({ type: "text", text: source.content });
    for (const call of source.tool_calls ?? []) {
      let args;
      try {
        args = JSON.parse(call.function.arguments);
      } catch {
        // A monitor response cut off inside a tool call is continued, so the call is dropped.
        if (role === "monitor" && choice.finish_reason === "length") continue;
        throw new Error("The agent proposed an invalid tool call.");
      }
      content.push({
        type: "toolCall",
        id: call.id,
        name:
          call.function.name === `game:${COMMAND_TOOL_NAME}`
            ? COMMAND_TOOL_NAME
            : call.function.name,
        arguments: args,
      });
    }
    console.info(
      JSON.stringify({
        event: "inference.completed",
        timestamp: new Date().toISOString(),
        ...context,
        status: response.status,
        durationMs: Date.now() - started,
        generationId: diagnosticText(data.id),
        tokens: usage.total_tokens,
        cost: usage.cost,
      }),
    );
    return {
      role: "assistant",
      content,
      api: model.api,
      provider: model.provider,
      model: model.id,
      responseId: data.id,
      timestamp: Date.now(),
      stopReason:
        choice.finish_reason === "length"
          ? "length"
          : source.tool_calls?.length
            ? "toolUse"
            : "stop",
      usage: {
        // As pi counts them: `input` excludes what the provider read from its prompt cache.
        // Billing uses `cost`.
        input: usage.prompt_tokens - (usage.prompt_tokens_details?.cached_tokens ?? 0),
        output: usage.completion_tokens,
        cacheRead: usage.prompt_tokens_details?.cached_tokens ?? 0,
        cacheWrite: 0,
        totalTokens: usage.total_tokens,
        reasoning: usage.completion_tokens_details?.reasoning_tokens,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: usage.cost },
      },
    };
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "inference.failed",
        timestamp: new Date().toISOString(),
        ...context,
        status: response?.status,
        durationMs: Date.now() - started,
        providerError,
        errorName: error instanceof Error ? error.name : "UnknownError",
        error: diagnosticText(error instanceof Error ? error.message : error),
        usageVerified: settled,
      }),
    );
    if (
      role === "agent" &&
      (deadline?.aborted || (error instanceof Error && error.name === "TimeoutError"))
    )
      throw withPartial(
        new GameError(
          "The agent ran out of time for this response. Any charge settles automatically; try again or ask for a shorter answer.",
          504,
        ),
        partialOf(error),
      );
    throw error;
  } finally {
    if (!settled && knownUnbilled) await settleInference(reservation.id, { tokens: 0, cost: 0 });
    else if (!settled && !generationKnown) {
      // No generation id means reconcileInference can never find this request, so its only other
      // outcome is this same ceiling charge after 24 hours, which would keep a finalizing run
      // waiting. Charge it now, whatever the role or the error.
      // A failed settle must not replace the original error; the 24 hour expiry still covers it.
      await settleUnidentifiedInference(reservation.id).then(
        () =>
          console.error(
            JSON.stringify({
              event: "inference.settled_without_generation",
              timestamp: new Date().toISOString(),
              ...context,
            }),
          ),
        (error) =>
          console.error(
            JSON.stringify({
              event: "inference.settle_failed",
              timestamp: new Date().toISOString(),
              ...context,
              error: diagnosticText(error instanceof Error ? error.message : error),
            }),
          ),
      );
    }
  }
}

export function agentStream(
  game: GameRow,
  model: Model<"openai-completions">,
  onFailure: (error: unknown) => void,
  onRetry?: (message: string) => void,
  onDelta?: (delta: AgentDelta) => void,
  trustedOptions: TrustedInferenceOptions = {},
  beforeDispatch?: () => Promise<void>,
) {
  return (_model: Model<Api>, context: TranscriptContext, options?: { signal?: AbortSignal }) => {
    const stream = createAssistantMessageEventStream();
    void Promise.resolve()
      .then(() => beforeDispatch?.())
      .then(() =>
        infer(game, model, context.messages, options?.signal, onRetry, onDelta, trustedOptions),
      )
      .then((message) =>
        stream.push({
          type: "done",
          reason: message.stopReason as "stop" | "length" | "toolUse",
          message,
        }),
      )
      .catch((error) => {
        onFailure(error);
        // An agent response cut off keeps what it had written, as an aborted message.
        const partial = (trustedOptions.role ?? "agent") === "agent" ? partialOf(error) : undefined;
        const content: AssistantMessage["content"] = [
          ...(partial?.reasoning
            ? [{ type: "thinking" as const, thinking: partial.reasoning }]
            : []),
          ...(partial?.text ? [{ type: "text" as const, text: partial.text }] : []),
        ];
        const cutOff = content.length > 0;
        const message: AssistantMessage = {
          role: "assistant",
          content,
          api: model.api,
          provider: model.provider,
          model: model.id,
          timestamp: Date.now(),
          stopReason: cutOff ? "aborted" : "error",
          ...(!cutOff && {
            errorMessage:
              error instanceof GameError
                ? error.message
                : "The agent service could not finish this response. You can try again.",
          }),
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        };
        stream.push({ type: "error", reason: cutOff ? "aborted" : "error", error: message });
      });
    return stream;
  };
}
