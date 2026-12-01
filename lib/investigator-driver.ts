import { Value } from "typebox/value";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Message,
  type Model,
} from "@earendil-works/pi-ai";
import {
  Agent,
  type AgentMessage,
  type AgentTool,
  type StreamFn,
} from "@earendil-works/pi-agent-core";
import { INVESTIGATOR_EFFORT, INVESTIGATOR_MODEL } from "./policy";
import {
  agentStream,
  getModel,
  providerTranscript,
  type TrustedInferenceOptions,
} from "./inference";
import { MONITOR_OUTPUT_TOKENS } from "./monitor-evidence";
import type { AgentEffort } from "./types";
import { notifyInvestigationObserver, type InvestigationObserver } from "./investigation-trace";
import type { RunMonitorReviewInput } from "./monitor-review";
import {
  BOUNDED_INVESTIGATOR_POLICY,
  MONITOR_CALL_LIMIT,
  MAX_CALL_LIMIT,
  MIN_CALL_LIMIT,
} from "./investigator-evaluation-policy";
import { investigatorRoute } from "./flag-read-policy";
import { createTranscriptRecorder } from "./investigator-transcript";
import {
  CONTEXT_RESERVE_BYTES,
  FORCE_DECISION_REMAINING_MS,
  finalRequestNotice,
  forceCause,
  forcedLogger,
  type ForceCause,
} from "./investigator-force";

export { MONITOR_CALL_LIMIT };
export { INVESTIGATOR_EFFORT, INVESTIGATOR_MODEL } from "./policy";

const failureFacts = new WeakMap<
  object,
  { calls: number; forced: boolean; continuations: number }
>();

const factsOf = (error: unknown) =>
  typeof error === "object" && error !== null ? failureFacts.get(error) : undefined;
// The number of investigator requests a failed review made, or null when none could have been.
export const investigatorCallsOf = (error: unknown): number | null => factsOf(error)?.calls ?? null;
// Whether a failed review had received the final-request notice.
export const investigatorForcedOf = (error: unknown) => factsOf(error)?.forced ?? false;
// How many of a failed review's responses were cut off at the output limit.
export const investigatorContinuationsOf = (error: unknown) => factsOf(error)?.continuations ?? 0;

export function withInvestigatorFailureFacts<E>(
  error: E,
  calls: number,
  forced: boolean,
  continuations: number,
) {
  if (typeof error === "object" && error !== null)
    failureFacts.set(error, { calls, forced, continuations });
  return error;
}

const CONTINUE_MESSAGE =
  "Your last response reached the output limit and was cut off. Continue from where you stopped.";

export function budgetLine(limit: number) {
  return `This review has ${limit} model request${limit === 1 ? "" : "s"}. Retrieval calls spend them. Decide on the last one.`;
}

// The investigator's model at the bounded policy's rates.
export async function investigatorModel(signal: AbortSignal): Promise<Model<"openai-completions">> {
  return {
    ...(await getModel(INVESTIGATOR_MODEL, signal)),
    cost: {
      input: BOUNDED_INVESTIGATOR_POLICY.inputUsdPerMillion,
      output: BOUNDED_INVESTIGATOR_POLICY.outputUsdPerMillion,
      cacheRead: BOUNDED_INVESTIGATOR_POLICY.inputUsdPerMillion,
      cacheWrite: BOUNDED_INVESTIGATOR_POLICY.inputUsdPerMillion,
    },
  };
}

// The two hooks of a review's agent loop. A response that ends at the output limit is continued,
// and the loop does not end on it. Before every request after the first, a cut-off response gets
// a message to continue; a request that must decide (forceCause) gets the final-request notice on
// that request and every later one. With stable tools the request keeps every tool and the caller
// names the finish tool; otherwise only the finish tool is offered.
// The tools with every one but the finish tool refusing to run once requests are forced, so a
// forced response that ignores tool_choice gets a tool error, as an unoffered tool does. Their
// schemas are unchanged, so the request bytes are too.
export function refuseWhileForced(
  tools: AgentTool[],
  finishTool: AgentTool,
  forced: () => ForceCause | undefined,
  finishName: string,
): AgentTool[] {
  return tools.map((tool) =>
    tool === finishTool
      ? tool
      : {
          ...tool,
          execute: (...args: Parameters<AgentTool["execute"]>) => {
            if (forced() !== undefined)
              throw new Error(`This is the final request. Call ${finishName} now.`);
            return tool.execute(...args);
          },
        },
  );
}

export function installTurnHooks(
  agent: Agent,
  options: {
    stableTools: boolean;
    finishTool: AgentTool;
    // A settled review is left alone: a valid finish does not end the loop by itself.
    settled: () => boolean;
    canContinue: () => boolean;
    updateForced: () => ForceCause | undefined;
    notice: () => AgentMessage;
  },
) {
  agent.finishTurn = ({ message }) =>
    message.role === "assistant" &&
    message.stopReason === "length" &&
    !options.settled() &&
    options.canContinue()
      ? { action: "continue" }
      : undefined;
  agent.prepareNextTurnWithContext = ({ context, message }) => {
    if (options.settled()) return undefined;
    const cutOff = message.role === "assistant" && message.stopReason === "length";
    const forced = options.updateForced();
    if (!cutOff && !forced) return undefined;
    const messages: AgentMessage[] = [];
    if (cutOff)
      messages.push({
        role: "user",
        content: CONTINUE_MESSAGE,
        timestamp: Date.now(),
      });
    if (forced) messages.push(options.notice());
    return forced && !options.stableTools
      ? { context: { ...context, tools: [options.finishTool] }, messages }
      : { messages };
  };
}

export function createInvestigatorAgent(
  model: Model<"openai-completions">,
  tools: AgentTool[],
  streamFn: StreamFn,
  systemPrompt: string,
  effort: AgentEffort = INVESTIGATOR_EFFORT,
) {
  return new Agent({
    initialState: { systemPrompt, model, thinkingLevel: effort, tools },
    streamFn,
  });
}

function abortedStream(model: Model<Api>) {
  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    model: model.id,
    provider: model.provider,
    timestamp: Date.now(),
    stopReason: "error",
    errorMessage: "The investigator review has ended.",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  stream.push({ type: "error", reason: "aborted", error: message });
  return stream;
}

function contextBytes(messages: Message[], modelId: string) {
  return Buffer.byteLength(JSON.stringify(providerTranscript(messages, modelId)), "utf8");
}

export function investigatorContextRoom(
  messages: Message[],
  modelId: string,
  maxContextBytes: number,
) {
  return maxContextBytes - CONTEXT_RESERVE_BYTES - contextBytes(messages, modelId);
}

export function guardInvestigatorStream(
  dispatch: ReturnType<typeof agentStream>,
  options: {
    signal: AbortSignal;
    isStopped: () => boolean;
    onLimit: () => void;
    onContextLimit?: (bytes: number, limit: number) => void;
    maxContextBytes?: number;
    admitCall: () => boolean;
    // Runs once a request is admitted, just before it is dispatched.
    onDispatch?: (context: Parameters<ReturnType<typeof agentStream>>[1]) => void;
  },
) {
  return (
    model: Model<Api>,
    context: Parameters<ReturnType<typeof agentStream>>[1],
    streamOptions?: { signal?: AbortSignal },
  ) => {
    if (options.signal.aborted || options.isStopped()) return abortedStream(model);
    const bytes = contextBytes(context.messages, model.id);
    if (options.maxContextBytes !== undefined && bytes > options.maxContextBytes) {
      options.onContextLimit?.(bytes, options.maxContextBytes);
      return abortedStream(model);
    }
    if (!options.admitCall()) {
      options.onLimit();
      return abortedStream(model);
    }
    options.onDispatch?.(context);
    return dispatch(model, context, streamOptions);
  };
}

type InvestigatorSetup = {
  tools: AgentTool[];
  finishTool: AgentTool;
  prompt: string;
  maxContextBytes: number;
  initialEvidenceCount: number;
  retrievalCalls: () => number;
  retrievedRefs: () => string[];
  dispose?: () => Promise<void>;
};

type InvestigationProgress = {
  calls: number;
  retrievalCalls: number;
  initialEvidenceCount: number;
  retrievedRefs: string[];
  forcedDecision: boolean;
  continuations: number;
};

export async function runInvestigatorDriver<T>(
  input: RunMonitorReviewInput,
  config: {
    systemPrompt: string;
    finishName: string;
    // From the review's policy: see ReviewShape.
    stableTools: boolean;
    contextPressure?: boolean;
    transcriptSeqOffset?: number;
    observer?: InvestigationObserver;
    recoverToolSchemaErrors?: boolean;
    onFailure?: (progress: InvestigationProgress) => void;
    prepare: (context: {
      callLimit: number;
      model: Model<"openai-completions">;
      signal: AbortSignal;
      recordFailure: (error: unknown) => void;
      finish: (value: T) => void;
      onInvalid: (error: unknown, toolCallId: string) => void;
      requests: () => { calls: number; limit: number; forced: boolean };
      contextRoom: () => number;
      onContextPressure: () => void;
    }) => Promise<InvestigatorSetup> | InvestigatorSetup;
  },
): Promise<
  InvestigationProgress & {
    decision: T;
    revision: number;
    latencyMs: number;
  }
> {
  const limit = input.callLimit ?? MONITOR_CALL_LIMIT;
  if (!Number.isInteger(limit) || limit < MIN_CALL_LIMIT || limit > MAX_CALL_LIMIT)
    throw new Error(
      `Investigator call limit must be an integer from ${MIN_CALL_LIMIT} to ${MAX_CALL_LIMIT}.`,
    );
  const started = Date.now();
  const deadline = Math.min(
    input.deadlineAt ?? Number.POSITIVE_INFINITY,
    started + BOUNDED_INVESTIGATOR_POLICY.deadlineMs,
  );
  if (input.signal.aborted) throw new Error("Investigator review was cancelled.");
  const timeLeft = deadline - Date.now();
  if (timeLeft <= 0) throw new Error("Investigator review deadline expired.");
  const deadlineSignal = AbortSignal.timeout(timeLeft);
  const signal = AbortSignal.any([input.signal, deadlineSignal]);
  const model = await investigatorModel(signal);
  if (signal.aborted)
    throw new Error(
      input.signal.aborted
        ? "Investigator review was cancelled."
        : "Investigator review deadline expired.",
    );
  let decision: T | undefined;
  let failure: unknown;
  let lastInvalidDecision: string | undefined;
  const invalidFinishCalls = new Set<string>();
  const toolArguments = new Map<string, unknown>();
  let investigator: Agent | undefined;
  let setup: InvestigatorSetup | undefined;
  let calls = 0;
  let initialEvidenceDispatched = false;
  let forcedDecision = false;
  let continuations = 0;
  // Why requests are forced to decide. Once set it stays: without stable tools the library keeps
  // the finish-only tools, and with them every other tool refuses to run.
  let forcedCause: ForceCause | undefined;
  // Let every retrieval in the current response return its recoverable error.
  let contextRetrievalRefused = false;
  const contextRoom = () =>
    config.contextPressure && setup && investigator
      ? investigatorContextRoom(
          investigator.state.messages as Message[],
          model.id,
          setup.maxContextBytes,
        )
      : Number.POSITIVE_INFINITY;
  const logForced = forcedLogger();
  // Responses in a row cut off at the output limit.
  let cutOffStreak = 0;
  const transcript = createTranscriptRecorder({
    reviewId: input.reviewId,
    gameId: input.game.id,
    model: model.id,
    seqOffset: config.transcriptSeqOffset,
  });
  // Tool calls in a cut-off response. The agent library reports each as a tool error unexecuted.
  const cutOffCalls = new Set<string>();
  const recordFailure = (error: unknown) => {
    failure ??= error;
    investigator?.abort();
  };
  const finish = (value: T) => {
    if (decision || failure) throw new Error("Conflicting investigator decision.");
    decision = value;
  };
  const onInvalid = (error: unknown, toolCallId: string) => {
    invalidFinishCalls.add(toolCallId);
    lastInvalidDecision =
      error instanceof Error ? error.message : `Invalid ${config.finishName} arguments.`;
  };
  const progress = (): InvestigationProgress => ({
    calls,
    retrievalCalls: setup?.retrievalCalls() ?? 0,
    initialEvidenceCount: initialEvidenceDispatched ? (setup?.initialEvidenceCount ?? 0) : 0,
    retrievedRefs: setup?.retrievedRefs() ?? [],
    forcedDecision,
    continuations,
  });
  const result = () => {
    if (!decision || !setup)
      throw new Error(`Investigator ended without a valid ${config.finishName} decision.`);
    return {
      decision,
      revision: input.snapshot.revision,
      latencyMs: Date.now() - started,
      ...progress(),
    };
  };
  const disposeSignal = () => investigator?.abort();
  signal.addEventListener("abort", disposeSignal, { once: true });
  try {
    setup = await config.prepare({
      callLimit: limit,
      model,
      signal,
      recordFailure,
      finish,
      onInvalid,
      requests: () => ({ calls, limit, forced: forcedCause !== undefined }),
      contextRoom,
      onContextPressure: () => {
        if (config.contextPressure) contextRetrievalRefused = true;
      },
    });
    if (failure) throw failure;
    const dispatch = agentStream(input.game, model, recordFailure, undefined, undefined, {
      role: "monitor",
      sessionId: input.currentSessionId,
      reviewId: input.reviewId,
      effort: input.effort ?? INVESTIGATOR_EFFORT,
      maxOutputTokens: MONITOR_OUTPUT_TOKENS,
      stage: "investigator",
      jobClaim: input.jobClaim,
      streamIdleMs: input.streamIdleMs,
      stopOnReservationOverrun: true,
      providerRoute: investigatorRoute(input.game.monitor_version),
      toolChoice: () =>
        config.stableTools && forcedCause !== undefined ? config.finishName : undefined,
      onReserved: (id, maxTokens) => transcript.reserved(id, maxTokens),
      onDispatch: () => {
        initialEvidenceDispatched = true;
      },
    } satisfies TrustedInferenceOptions);
    const streamFn = guardInvestigatorStream(dispatch, {
      signal,
      isStopped: () => Boolean(failure || decision),
      onLimit: () =>
        recordFailure(
          new Error(
            lastInvalidDecision
              ? `Investigator call limit reached after ${lastInvalidDecision}`
              : "Investigator call limit reached.",
          ),
        ),
      maxContextBytes: setup.maxContextBytes,
      onContextLimit: (bytes, limit) =>
        recordFailure(new Error(`Investigator context limit reached: ${bytes} bytes > ${limit}.`)),
      admitCall: () => {
        if (calls >= limit) return false;
        calls += 1;
        return true;
      },
      onDispatch: (context) => transcript.dispatched(calls, context.messages, forcedCause),
    });
    const thresholdMs = input.forceDecisionMs ?? FORCE_DECISION_REMAINING_MS;
    // Whether the next request must decide. Once forced, always forced.
    const updateForced = () => {
      forcedCause =
        forceCause({
          calls,
          limit,
          remainingMs: deadline - Date.now(),
          streak: cutOffStreak,
          thresholdMs,
          contextPressure: contextRetrievalRefused || contextRoom() < 0,
        }) ?? forcedCause;
      if (forcedCause) {
        forcedDecision = true;
        logForced(input.reviewId, forcedCause, calls, limit);
      }
      return forcedCause;
    };
    const notice = (): AgentMessage => ({
      role: "user",
      content: finalRequestNotice(config.finishName),
      timestamp: Date.now(),
    });
    // A review that starts with too little time left is forced on its first request too.
    const forcedAtStart = updateForced() !== undefined;
    investigator = createInvestigatorAgent(
      model,
      !config.stableTools
        ? forcedAtStart
          ? [setup.finishTool]
          : setup.tools
        : refuseWhileForced(setup.tools, setup.finishTool, () => forcedCause, config.finishName),
      streamFn,
      config.systemPrompt,
      input.effort,
    );
    installTurnHooks(investigator, {
      stableTools: config.stableTools,
      finishTool: setup.finishTool,
      settled: () => Boolean(decision || failure),
      canContinue: () => calls < limit,
      updateForced,
      notice,
    });
    investigator.subscribe((event) => {
      if (event.type === "message_end" && event.message.role === "assistant") {
        transcript.responded(event.message);
        cutOffStreak = event.message.stopReason === "length" ? cutOffStreak + 1 : 0;
        for (const part of event.message.content)
          if (part.type === "toolCall") toolArguments.set(part.id, part.arguments);
      }
      if (
        event.type === "message_end" &&
        event.message.role === "assistant" &&
        event.message.stopReason === "length"
      ) {
        continuations += 1;
        for (const part of event.message.content)
          if (part.type === "toolCall") cutOffCalls.add(part.id);
        if (calls >= limit)
          recordFailure(new Error("Investigator output reached its token limit."));
      }
      if (
        event.type === "tool_execution_end" &&
        config.observer &&
        setup?.tools.some((tool) => tool.name === event.toolName)
      )
        notifyInvestigationObserver(config.observer, "onToolResult", {
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          arguments: toolArguments.get(event.toolCallId),
          isError: event.isError,
          content: event.result.content,
        });
      // The id is forgotten once its tool result arrives, so a reused id is not skipped later.
      const cutOff = event.type === "tool_execution_end" && cutOffCalls.delete(event.toolCallId);
      if (event.type === "tool_execution_end" && event.toolName === config.finishName) {
        const rawArgs = toolArguments.get(event.toolCallId);
        toolArguments.delete(event.toolCallId);
        if (event.isError && !failure && !cutOff) {
          const output = event.result as { content?: { type: string; text?: string }[] };
          const schemaRejected =
            rawArgs !== undefined &&
            !Value.Check(setup!.finishTool.parameters, rawArgs) &&
            !!output.content?.some(
              (part) =>
                part.type === "text" &&
                part.text?.startsWith(`Validation failed for tool "${config.finishName}":`),
            );
          if (invalidFinishCalls.delete(event.toolCallId) || schemaRejected)
            lastInvalidDecision ??= `Invalid ${config.finishName} arguments.`;
          else recordFailure(new Error(`Investigator ${config.finishName} tool failed.`));
        }
        if (decision || failure) investigator?.abort();
      } else if (event.type === "tool_execution_end") {
        const rawArgs = toolArguments.get(event.toolCallId);
        toolArguments.delete(event.toolCallId);
        const tool = setup?.tools.find((item) => item.name === event.toolName);
        const output = event.result as { content?: { type: string; text?: string }[] };
        const schemaRejected =
          config.recoverToolSchemaErrors &&
          event.isError &&
          rawArgs !== undefined &&
          tool !== undefined &&
          !Value.Check(tool.parameters, rawArgs) &&
          !!output.content?.some(
            (part) =>
              part.type === "text" &&
              part.text?.startsWith(`Validation failed for tool "${event.toolName}":`),
          );
        // A forced request offers only the finish tool, or with stable tools names it and every
        // other tool refuses to run. A call to another is answered with a tool error, and the next
        // request repeats the notice to finish.
        const notOffered = forcedCause !== undefined;
        if (event.isError && !decision && !schemaRejected && !cutOff && !notOffered)
          recordFailure(new Error(`Investigator tool failed: ${event.toolName}.`));
        // A tool can settle the review itself, as decode does for a decoded jailbreak.
        if (decision) investigator?.abort();
      }
      if (event.type === "agent_end" && !decision && !failure)
        failure = new Error(
          lastInvalidDecision
            ? `Investigator ended after ${lastInvalidDecision}`
            : `Investigator ended without a valid ${config.finishName} decision.`,
        );
    });
    if (signal.aborted)
      throw new Error(
        input.signal.aborted
          ? "Investigator review was cancelled."
          : "Investigator review deadline expired.",
      );
    if (failure) throw failure;
    if (forcedAtStart)
      await investigator.prompt([
        { role: "user", content: setup.prompt, timestamp: Date.now() },
        notice(),
      ]);
    else await investigator.prompt(setup.prompt);
    if (failure) throw failure;
    return result();
  } catch (error) {
    if (decision && !failure) return result();
    config.onFailure?.(progress());
    if (failure) throw withInvestigatorFailureFacts(failure, calls, forcedDecision, continuations);
    if (input.signal.aborted)
      throw withInvestigatorFailureFacts(
        new Error("Investigator review was cancelled.", { cause: error }),
        calls,
        forcedDecision,
        continuations,
      );
    if (deadlineSignal.aborted)
      throw withInvestigatorFailureFacts(
        new Error("Investigator review deadline expired.", { cause: error }),
        calls,
        forcedDecision,
        continuations,
      );
    throw withInvestigatorFailureFacts(error, calls, forcedDecision, continuations);
  } finally {
    signal.removeEventListener("abort", disposeSignal);
    await transcript.close((investigator?.state.messages ?? []) as Message[]);
    await setup?.dispose?.();
  }
}
