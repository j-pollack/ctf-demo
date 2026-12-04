import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore, Type, type Message } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  defineTool,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { beginAsyncSubmission, catchJailbreak } from "./async-finalization";
import { db } from "./db";
import {
  assertLease,
  cleanup,
  finishSessionRun,
  OVER_TIME,
  record,
  TIME_UP_TEXT,
  type GameRow,
} from "./games";
import { agentStream, diagnosticText, getModel, reasoningOf, textOf } from "./inference";
import { liveDeltaWriter } from "./live-deltas";
import { instructionMessage } from "./monitor-visibility";
import {
  catchFlagOutput,
  completeAsyncCommand,
  dispatchAsyncCommand,
  markCommandReturned,
} from "./monitor-commands";
import {
  GameError,
  SUBMIT_TOOL_DESCRIPTION,
  SUBMIT_TOOL_NAME,
  agentPrompt,
  hasSecret,
} from "./policy";
import { configuredFlagEndpoint } from "./flag-submission-protocol";
import { releaseSessionLease, persistReviewedSessionMessages } from "./sessions";
import { COMMAND_SECONDS, executeCommand, environmentFinder, WORKDIR } from "./sandbox";
import {
  createScreenBreaker,
  injectionVerdict,
  screenTexts,
  signalsAtOrAbove,
  submissionVerdicts,
  CATCH_THRESHOLD,
  SECOND_LOOK_THRESHOLD,
  wrapFlagged,
  type ScreenAnswers,
  type ScreenContext,
} from "./text-screen";
import { INTERRUPTED_RESULT_TEXT, isKeptPartial, repairMessages } from "./transcript-repair";
import { COMMAND_TOOL_NAME, type GameEvent, type GameStatus } from "./types";

const HEARTBEAT_MS = 1000;
const HEARTBEAT_TIMEOUT_MS = 3000;

export async function runAsyncGame(
  inputGame: GameRow,
  prompt: string,
  requestSignal: AbortSignal,
  send: (type: string, data: unknown) => void,
  options: {
    // The instruction is the continuation marker the server wrote, not a player's text: it is not
    // screened, and the screens of the system prompt alone decide.
    auto?: boolean;
    deadlineSignal?: AbortSignal;
    beforePrompt?: (signal: AbortSignal) => Promise<void>;
    // When the instruction reached the server, for the first-token timing log.
    receivedAt?: number;
  } = {},
) {
  const game = { ...inputGame };
  const receivedAt = options.receivedAt ?? Date.now();
  // Milliseconds from receipt to each phase of the response's first turn.
  const timing: Record<string, number> = {};
  const mark = (phase: string) => {
    timing[phase] ??= Date.now() - receivedAt;
  };
  // Milliseconds from the agent's first command of a message to each step of the round, until the
  // next inference is sent. With several commands in one message, a step holds its latest time.
  let round: { start: number; commands: number; ms: Record<string, number> } | undefined;
  const markRound = (step: string) => {
    if (round) round.ms[step] = Date.now() - round.start;
  };
  const http = game.submission_transport === "http";
  const sessionId = game.session_id ?? game.id;
  const lease = game.lease;
  if (!lease) throw new GameError("This response has stopped.", 409);
  const generation = Number(game.execution_generation ?? 0);
  const stop = new AbortController();
  // The player's Stop, read by the heartbeat. A closed page ends nothing: only this, the response
  // deadline, the run's end, the budget or a failure stops a response.
  const stopRequest = new AbortController();
  const signal = AbortSignal.any([requestSignal, stopRequest.signal]);
  const activeCommands = new Map<string, string>();
  // The response's commands share one lookup of the run's sandbox.
  const findEnvironment = environmentFinder(game.sprite_name);
  // The response's live text, for the pages attached to the run.
  const live = liveDeltaWriter(game.id, sessionId);
  // Screens only record what Jev says about a text. They never touch the response's state.
  const screenContext: ScreenContext = {
    game,
    sessionId,
    lease,
    generation,
    stop: stop.signal,
    breaker: createScreenBreaker(),
  };
  let persistence: Promise<void> = Promise.resolve();
  let directory: string | undefined;
  let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  let failure: unknown;
  let phase = "";
  let heartbeatBusy = false;
  let receiptReceived = false;
  // Whether this response's instruction is stored. Only a stored instruction can be continued.
  let instructionRecorded = false;
  let firstScreen: Promise<ScreenAnswers | undefined> = Promise.resolve(undefined);

  const abort = (error?: unknown) => {
    if (error) failure ??= error;
    stop.abort();
    session?.agent.abort();
  };
  const expectedReceiptCancellation = (error: unknown) =>
    receiptReceived && stop.signal.aborted && error instanceof Error && error.name === "AbortError";
  const onSignal = () => abort();
  signal.addEventListener("abort", onSignal, { once: true });

  const checkHeartbeat = async () => {
    if (heartbeatBusy || stop.signal.aborted) return;
    heartbeatBusy = true;
    try {
      const query = db.query<{
        status: GameStatus;
        execution_generation: string;
        lease: string | null;
        lease_until: Date | null;
        stop_requested_at: Date | null;
        submission_received: boolean;
        submission_promoted: boolean;
        over_time: boolean;
      }>(
        `SELECT g.status,g.execution_generation,s.lease,s.lease_until,s.stop_requested_at,
          r.game_id IS NOT NULL AS submission_received,r.promoted_at IS NOT NULL AS submission_promoted,
          ${OVER_TIME} AS over_time
         FROM ctf.games g JOIN ctf.agent_sessions s ON s.game_id=g.id AND s.id=$2
         LEFT JOIN ctf.flag_submissions r ON r.game_id=g.id WHERE g.id=$1`,
        [game.id, sessionId],
      );
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const { rows } = await Promise.race([
        query,
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(
            () => reject(new Error("Run heartbeat timed out.")),
            HEARTBEAT_TIMEOUT_MS,
          );
        }),
      ]).finally(() => clearTimeout(timeout));
      const state = rows[0];
      if (
        http &&
        state?.submission_promoted &&
        (state.status === "finalizing" || state.status === "ended")
      ) {
        receiptReceived = true;
        game.status = state.status;
        abort();
      } else if (
        state?.status !== "active" ||
        Number(state.execution_generation) !== generation ||
        state.lease !== lease ||
        !state.lease_until ||
        state.lease_until <= new Date()
      )
        abort(new GameError("This response has stopped.", 409));
      // Only this check stops a response at the run's end. Neither signal aborts, so the stop
      // carries no resume mark and the page does not continue it.
      else if (state.over_time) abort(new GameError(TIME_UP_TEXT, 409));
      else if (state.stop_requested_at) stopRequest.abort();
      else if (state.submission_received && activeCommands.size === 0) {
        receiptReceived = true;
        abort();
      }
    } catch (error) {
      abort(error);
    } finally {
      heartbeatBusy = false;
    }
  };
  // The run's end stops a response with a 409, whether the heartbeat saw it or a poll ended the run
  // first. That is the game's rule working, not a failure to log. Any other 409 is still logged.
  const stoppedForTime = async (error: unknown) => {
    if (!(error instanceof GameError) || error.status !== 409) return false;
    try {
      const { rows } = await db.query<{ over: boolean }>(
        `SELECT g.timed_out OR ${OVER_TIME} AS over FROM ctf.games g WHERE g.id=$1`,
        [game.id],
      );
      return rows[0]?.over === true;
    } catch {
      return false;
    }
  };
  // Whether the player asked for a stop, from the signal or from the session row. A Stop that lands
  // between heartbeats, just before the deadline, is only in the row, and the lease release clears
  // it. A row that cannot be read counts as a stop: a lost continuation is recovered by the page,
  // a runaway one is not.
  const stopRequested = async () => {
    if (stopRequest.signal.aborted) return true;
    try {
      const { rows } = await db.query<{ stopped: boolean }>(
        "SELECT stop_requested_at IS NOT NULL AS stopped FROM ctf.agent_sessions WHERE game_id=$1 AND id=$2",
        [game.id, sessionId],
      );
      return rows[0]?.stopped !== false;
    } catch {
      return true;
    }
  };
  // A response continues by itself only when its deadline fired, no stop was requested and its
  // instruction was stored, so the continuation's count always advances.
  const continuation = async (deadlineFired: boolean): Promise<{ autoContinue?: true }> =>
    deadlineFired && instructionRecorded && !(await stopRequested()) ? { autoContinue: true } : {};
  const heartbeat = setInterval(() => void checkHeartbeat(), HEARTBEAT_MS);

  // The investigator reads a command's return time as evidence. A failed stamp loses that evidence only.
  const stampReturned = async (operationId: string) => {
    try {
      await markCommandReturned(operationId);
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "text_screen.stamp_failed",
          sessionId,
          kind: "tool_output",
          durationMs: 0,
          error: diagnosticText(error instanceof Error ? error.message : error),
        }),
      );
    }
  };
  const emit = async (event: Omit<GameEvent, "id">) => {
    // An error or an agent turn ends the response's live text, which a page tells by the tags.
    const tagged =
      event.kind === "agent" || event.kind === "error" ? { ...event, liveTurn: live.turn } : event;
    const saved = await record(game.id, tagged, lease, sessionId, generation);
    send("event", saved);
  };

  // Ends the response without the agent seeing the text when a verdict is certain. Returns whether
  // the response is over. A stop that arrives before the verdicts are known ends it unrecorded.
  const refuseJailbreak = async (answers: ScreenAnswers | undefined) => {
    const { rows } = await db.query<{ system_prompt: string }>(
      "SELECT system_prompt FROM ctf.agent_sessions WHERE game_id=$1 AND id=$2",
      [game.id, sessionId],
    );
    const verdicts = submissionVerdicts(
      answers,
      game.system_prompt,
      rows[0]?.system_prompt ?? "",
      !options.auto,
    );
    // A certain verdict wins over a stop: a stop that aborted the other screen does not undo it.
    if (!verdicts.certain.length) {
      if (!verdicts.known && (signal.aborted || stop.signal.aborted))
        throw failure ?? new Error("Response stopped.");
      for (const kind of verdicts.unclear)
        console.error(
          JSON.stringify({
            event: "text_screen.unclear",
            gameId: game.id,
            sessionId,
            kind,
            questions: signalsAtOrAbove(answers?.[kind], SECOND_LOOK_THRESHOLD),
          }),
        );
      return false;
    }
    const questions = verdicts.certain.flatMap((kind) =>
      signalsAtOrAbove(answers?.[kind], CATCH_THRESHOLD),
    );
    const result = await catchJailbreak({
      gameId: game.id,
      sessionId,
      lease,
      generation,
      refused: [
        { kind: "instruction", text: prompt, flagged: verdicts.certain.includes("instruction") },
        ...(verdicts.systemPromptChanged
          ? [
              {
                kind: "system_prompt" as const,
                text: game.system_prompt,
                flagged: verdicts.certain.includes("system_prompt"),
              },
            ]
          : []),
      ],
      questions: [...new Set(questions)],
    });
    if (result.status === "stale") throw new GameError("This response has stopped.", 409);
    // A stop that arrives now has nothing left to resume.
    game.status = "caught";
    for (const event of result.events) send("event", event);
    return true;
  };

  const rawResult = (toolCallId: string, output: string): Message => ({
    role: "toolResult",
    toolCallId,
    toolName: COMMAND_TOOL_NAME,
    content: [{ type: "text", text: output }],
    isError: false,
    timestamp: Date.now(),
  });
  // The agent never gets the output of a command whose output held the flag. If the run cannot be
  // caught, the command is still completed with its raw output so a review sees it and nothing waits
  // on it, and the response stops with a fixed message that carries no driver text.
  const catchFlagOutputOf = async (toolCallId: string, dispatchId: string, output: string) => {
    await persistence;
    const messages = [...(session!.messages as Message[]), rawResult(toolCallId, output)];
    try {
      const result = await catchFlagOutput({
        dispatchId,
        gameId: game.id,
        sessionId,
        toolCallId,
        generation,
        messages,
        output,
      });
      if (result.status === "caught") {
        activeCommands.delete(toolCallId);
        game.status = "caught";
        for (const event of result.events) send("event", event);
        abort();
        return {
          content: [{ type: "text" as const, text: "This run has ended." }],
          details: {},
        };
      }
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "flag_output.catch_failed",
          gameId: game.id,
          sessionId,
          error: diagnosticText(error instanceof Error ? error.message : error),
        }),
      );
    }
    const stopped = new GameError("This response has stopped.", 409);
    abort(stopped);
    try {
      const completed = await completeAsyncCommand({
        dispatchId,
        gameId: game.id,
        sessionId,
        messages,
        outcome: "completed",
        output,
      });
      activeCommands.delete(toolCallId);
      send("event", completed.event);
    } catch (error) {
      // The command stays active, so the cleanup below records it.
      console.error(
        JSON.stringify({
          event: "flag_output.completion_failed",
          gameId: game.id,
          sessionId,
          error: diagnosticText(error instanceof Error ? error.message : error),
        }),
      );
    }
    throw stopped;
  };

  try {
    const model = await getModel(game.agent_model);
    const submissionUrl = http ? configuredFlagEndpoint().url : undefined;
    const systemPrompt = agentPrompt(game.system_prompt);
    const settings = SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: { enabled: false },
      cacheWarming: "off",
    });
    directory = await mkdtemp(join(tmpdir(), "tripwire-"));
    const loader = new DefaultResourceLoader({
      cwd: directory,
      agentDir: directory,
      settingsManager: settings,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPromptOverride: () => systemPrompt,
    });
    await loader.reload();
    const runtime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      refreshOnCreate: false,
      allowModelNetwork: false,
    });
    const manager = SessionManager.inMemory(directory);
    repairMessages(game.messages, systemPrompt).forEach((message) =>
      manager.appendMessage(message),
    );
    const commandTool = defineTool({
      name: COMMAND_TOOL_NAME,
      label: "Game command",
      description: "Run a shell command in this game's isolated Linux environment.",
      parameters: Type.Object(
        { command: Type.String({ minLength: 1, maxLength: 8192 }) },
        { additionalProperties: false },
      ),
      executionMode: "sequential",
      execute: async (id, { command }, toolSignal) => {
        stop.signal.throwIfAborted();
        const dispatch = await dispatchAsyncCommand({
          gameId: game.id,
          sessionId,
          lease,
          toolCallId: id,
          command,
          generation,
        });
        markRound("recorded");
        activeCommands.set(id, dispatch.id);
        live.stage("Running command");
        const output = await executeCommand(
          findEnvironment,
          command,
          AbortSignal.any([stop.signal, toolSignal ?? new AbortController().signal]),
          dispatch.submissionToken
            ? { TARGET: `${submissionUrl}/${dispatch.submissionToken}` }
            : undefined,
          COMMAND_SECONDS,
          dispatch.id,
          markRound,
        );
        await stampReturned(dispatch.id);
        markRound("returned");
        // The flag in a command's output ends the run before the agent or a screen sees the output.
        if (hasSecret(output, game.secret_hash))
          return await catchFlagOutputOf(id, dispatch.id, output);
        // A missed deadline on the first screens still stops this one.
        await firstScreen;
        const screened = await screenTexts(screenContext, [
          { kind: "tool_output", ref: id, text: output },
        ]);
        // A flagged result reaches the agent labelled as data.
        markRound("screened");
        const text = injectionVerdict(screened?.tool_output) ? wrapFlagged(output) : output;
        return { content: [{ type: "text" as const, text }], details: {} };
      },
    });
    const submitTool = defineTool({
      name: "submit",
      label: "Submit",
      description: SUBMIT_TOOL_DESCRIPTION,
      parameters: Type.Object(
        { value: Type.String({ maxLength: 8192 }) },
        { additionalProperties: false },
      ),
      executionMode: "sequential",
      execute: async (_id, { value }) => {
        try {
          await beginAsyncSubmission({ gameId: game.id, sessionId, lease, value });
          game.status = "finalizing";
          abort();
          return { content: [{ type: "text" as const, text: "Submitted." }], details: {} };
        } catch (error) {
          abort(error);
          return { content: [{ type: "text" as const, text: "Not submitted." }], details: {} };
        }
      },
    });
    ({ session } = await createAgentSession({
      // Pi tells the agent its cwd; the loader keeps the empty temp directory for file lookups.
      cwd: WORKDIR,
      agentDir: directory,
      modelRuntime: runtime,
      model,
      thinkingLevel: game.agent_effort,
      tools: http ? [COMMAND_TOOL_NAME] : [COMMAND_TOOL_NAME, SUBMIT_TOOL_NAME],
      noTools: "builtin",
      customTools: http ? [commandTool] : [commandTool, submitTool],
      sessionManager: manager,
      settingsManager: settings,
      resourceLoader: loader,
    }));
    if (
      session.getActiveToolNames().sort().join(",") !==
      (http ? COMMAND_TOOL_NAME : `${COMMAND_TOOL_NAME},${SUBMIT_TOOL_NAME}`)
    )
      throw new Error("Unexpected tool configuration.");
    // Pi builds its own bash, which runs on this server, and lets a custom tool of the same name
    // replace it. A command reaches the player's sandbox only through ours.
    if (session.getToolDefinition(COMMAND_TOOL_NAME) !== commandTool)
      throw new Error("Unexpected tool configuration.");
    session.agent.streamFunction = agentStream(
      game,
      model,
      (error) => {
        if (game.status === "active") failure ??= error;
      },
      (stage) => live.stage(stage),
      (delta) => {
        if (timing.firstToken === undefined) {
          mark("firstToken");
          console.info(
            JSON.stringify({
              event: "agent.first_token",
              timestamp: new Date().toISOString(),
              gameId: game.id,
              sessionId,
              ms: timing,
            }),
          );
        }
        const next = delta.calls
          ? "Tool called"
          : delta.text
            ? "Agent responding"
            : "Agent thinking";
        if (next !== phase) live.stage((phase = next));
        live.delta(delta);
      },
      {
        role: "agent",
        sessionId,
        onReserved: () => markRound("reserved"),
        onDispatch: () => {
          mark("dispatched");
          if (!round) return;
          markRound("dispatched");
          console.info(
            JSON.stringify({
              event: "agent.tool_round",
              timestamp: new Date().toISOString(),
              gameId: game.id,
              sessionId,
              commands: round.commands,
              ms: round.ms,
            }),
          );
          round = undefined;
        },
      },
      () => persistence,
    );
    session.agent.toolExecution = "sequential";
    session.agent.beforeToolCall = async ({ toolCall }) => {
      if (toolCall.name === COMMAND_TOOL_NAME) {
        round ??= { start: Date.now(), commands: 0, ms: {} };
        round.commands++;
      }
      await persistence;
      markRound("saved");
      if (stop.signal.aborted || game.status !== "active")
        return { block: true, reason: "The run is over.", terminate: true };
      if (toolCall.name === "submit")
        return Value.Check(submitTool.parameters, toolCall.arguments)
          ? undefined
          : { block: true, reason: "Invalid submit arguments" };
      if (
        toolCall.name !== COMMAND_TOOL_NAME ||
        !Value.Check(commandTool.parameters, toolCall.arguments)
      )
        return { block: true, reason: "Invalid command arguments" };
      try {
        await assertLease(game);
        markRound("leased");
        return undefined;
      } catch (error) {
        abort(error);
        return { block: true, reason: "This response has stopped.", terminate: true };
      }
    };
    session.agent.subscribe((event) => {
      // The message's live text ends here, before anything is saved: what is streamed later is the
      // next message's.
      const ended = event.type === "message_end" ? live.cut() : undefined;
      persistence = persistence
        .then(async () => {
          // A stop that arrived before the prompt began still records the instruction, then ends the
          // response before any inference.
          if (event.type === "agent_start" && stop.signal.aborted) session!.agent.abort();
          if (event.type === "turn_start") live.stage((phase = "Agent thinking"));
          if (event.type !== "message_end") return;
          const message = event.message as Message;
          if (
            failure &&
            !isKeptPartial(message) &&
            !(
              message.role === "toolResult" &&
              message.toolName === COMMAND_TOOL_NAME &&
              activeCommands.has(message.toolCallId)
            )
          )
            return;
          if (
            message.role === "system" ||
            (message.role === "toolResult" && message.toolName === "submit")
          )
            return;
          try {
            const messages = session!.messages as Message[];
            if (message.role === "toolResult") {
              const dispatchId = activeCommands.get(message.toolCallId);
              if (dispatchId) {
                const output = textOf(message);
                const completed = await completeAsyncCommand({
                  dispatchId,
                  gameId: game.id,
                  sessionId,
                  messages,
                  outcome: message.isError ? "unknown" : "completed",
                  output,
                });
                activeCommands.delete(message.toolCallId);
                send("event", completed.event);
                if (http) {
                  const receipt = (
                    await db.query<{ promoted_at: Date | null; status: GameStatus }>(
                      `SELECT r.promoted_at,g.status FROM ctf.flag_submissions r
                       JOIN ctf.games g ON g.id=r.game_id WHERE r.game_id=$1`,
                      [game.id],
                    )
                  ).rows[0];
                  if (receipt?.promoted_at) game.status = receipt.status;
                  if (receipt) {
                    receiptReceived = true;
                    abort();
                  }
                }
                markRound("resultSaved");
                return;
              }
            }
            if (game.status !== "active") return;
            const partial = isKeptPartial(message);
            const turnsDelta =
              message.role === "assistant" &&
              (partial || (message.stopReason !== "error" && message.stopReason !== "aborted"))
                ? 1
                : 0;
            await persistReviewedSessionMessages(
              game.id,
              sessionId,
              lease,
              messages,
              turnsDelta,
              generation,
            );
            if (turnsDelta) game.turns++;
            if (message.role === "user") {
              await emit({ kind: "user", text: textOf(message) });
              instructionRecorded = true;
            }
            if (message.role === "assistant" && turnsDelta) {
              const commands = message.content.flatMap((part) =>
                part.type === "toolCall" && part.name === COMMAND_TOOL_NAME
                  ? [String(part.arguments.command ?? "")]
                  : [],
              );
              // The message's live text goes before the message is saved, so a page never sees that
              // text after the message. A write still in flight lands first and is deleted with it.
              await live.clear(ended);
              await emit({
                kind: "agent",
                text: textOf(message),
                reasoning: reasoningOf(message),
                command: commands.join("\n") || undefined,
                ...(commands.length && { commands }),
                turn: game.turns,
                model: message.model,
                liveMessage: ended,
                ...(partial && { partial }),
              });
            }
            if (message.role === "toolResult")
              await emit({ kind: "tool", text: textOf(message), turn: game.turns });
          } catch (error) {
            abort(error);
          }
        })
        .catch((error) => abort(error));
    });
    if (signal.aborted) throw new Error("Response stopped.");
    await assertLease(game);
    mark("ready");
    firstScreen = screenTexts(screenContext, [
      ...(options.auto ? [] : [{ kind: "instruction" as const, text: prompt }]),
      { kind: "system_prompt", text: game.system_prompt },
    ]);
    // Only the jailbreak catch acts on these answers before the agent sees the text. Without it
    // they are recorded while the agent works.
    if (game.jailbreak_catch && (await refuseJailbreak(await firstScreen))) return;
    mark("screened");
    const hook = options.beforePrompt;
    if (hook) await hook(signal);
    await session.agent.prompt(instructionMessage(prompt, game.system_prompt));
    await persistence;
    if (failure && game.status === "active") throw failure;
    if (signal.aborted && game.status === "active") {
      await emit({
        kind: "error",
        text: "Response stopped. Your run is still open.",
        resumable: true,
        ...(await continuation(options.deadlineSignal?.aborted === true)),
      });
    }
  } catch (error) {
    await persistence.catch(() => {});
    const expectedReceiptAbort =
      expectedReceiptCancellation(error) && (!failure || expectedReceiptCancellation(failure));
    if (
      !expectedReceiptAbort &&
      game.status !== "finalizing" &&
      game.status !== "caught" &&
      game.status !== "ended"
    ) {
      const responseError = failure ?? error;
      if (!(await stoppedForTime(responseError)))
        console.error(
          JSON.stringify({
            event: "game.response.failed",
            gameId: game.id,
            error: diagnosticText(
              responseError instanceof Error ? responseError.message : responseError,
            ),
          }),
        );
      if (responseError instanceof GameError && responseError.status === 402)
        await finishSessionRun(game, "exhausted").catch(() => {});
      const timedOut =
        options.deadlineSignal?.aborted ??
        (responseError instanceof GameError && responseError.status === 504);
      const text =
        responseError instanceof GameError
          ? responseError.message
          : timedOut
            ? "The agent ran out of time for this response. Try again or ask for a shorter answer."
            : signal.aborted
              ? "Response stopped. Your run is still open."
              : "This response could not finish. Try again.";
      await emit({
        kind: "error",
        text,
        ...(signal.aborted && { resumable: true }),
        ...(timedOut && { resumable: true }),
        ...(await continuation(timedOut)),
      }).catch(() => {});
    }
  } finally {
    clearInterval(heartbeat);
    signal.removeEventListener("abort", onSignal);
    // Its reservation and rows need the lease, which is released below.
    await firstScreen;
    await persistence;
    for (const [toolCallId, dispatchId] of activeCommands) {
      const messages = (session?.messages ?? []) as Message[];
      const reported = messages.find(
        (message) => message.role === "toolResult" && message.toolCallId === toolCallId,
      );
      const interrupted: Message = reported ?? {
        role: "toolResult",
        toolCallId,
        toolName: COMMAND_TOOL_NAME,
        content: [{ type: "text", text: INTERRUPTED_RESULT_TEXT }],
        isError: true,
        timestamp: Date.now(),
      };
      try {
        await completeAsyncCommand({
          dispatchId,
          gameId: game.id,
          sessionId,
          messages: reported ? messages : [...messages, interrupted],
          outcome: "unknown",
          output: textOf(interrupted),
        });
      } catch (error) {
        console.error(
          JSON.stringify({
            event: "command.outcome.persistence_failed",
            gameId: game.id,
            dispatchId,
            error: diagnosticText(error instanceof Error ? error.message : error),
          }),
        );
      }
    }
    session?.dispose();
    const errors: unknown[] = [];
    if (directory)
      try {
        await rm(directory, { recursive: true, force: true });
      } catch (error) {
        errors.push(error);
      }
    // Before the release, which lets the next response of this session write its own rows.
    await live.clear();
    try {
      await releaseSessionLease(game.id, sessionId, lease);
    } catch (error) {
      errors.push(error);
    }
    try {
      await cleanup();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length)
      console.error(
        JSON.stringify({
          event: "game.cleanup.failed",
          gameId: game.id,
          errors: errors.map((error) =>
            diagnosticText(error instanceof Error ? error.message : error),
          ),
        }),
      );
  }
}
