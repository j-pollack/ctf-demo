# Keep the partial reply when a response is cut off

- Worktree: `/Users/jonathan/Code/ctf/.worktrees/timeout-partial`
- Branch: `feature/timeout-partial`, from `main` at `987d5e9`.
- Authorization: the user authorized commit, push, PR and merge, with the usual release watch.

## Request

When a response hits `response_seconds`, the text the agent was writing is lost. The server's continuation (`<machine_cont>continue</machine_cont>`) then starts the message over instead of continuing it. On screen the text vanishes and restarts, and a reload shows nothing.

Today's cause, from the code map:

- **On abort.** `collectStream` (`lib/inference.ts:349-353`) throws away its accumulated `message`. `agentStream`'s catch (`:808-831`) then hands Pi an empty `stopReason: "error"` message.
- **In the runner.** The runner skips it, because `failure` is set (`lib/runner-async.ts:549-557`). Nothing is saved after the user message.
- **On reload.** `repairMessages` (`lib/transcript-repair.ts:11-15`) also drops every `error` or `aborted` assistant message.
- **What the model sees.** On the next turn: `user(instruction), user(marker)`, with nothing in between.
- **What the monitor sees.** It reviews `agent_sessions.messages`, so it never saw text that the player had watched stream before a timeout.

User decisions, 2026-12-01:

1. Keep the partial text and give it to the model.
2. No cut-off note in the transcript. The partial and the continuation read as one long turn.
3. The partial counts as an agent turn.

The plan verifier found that a lost lease cannot save a partial, because another instance owns the run by then. It also found that a reasoning-only partial replayed to the provider risks breaking every later turn on some models, so the request leaves it out.

## Scope

- **Keep the partial on abort.**
  - When the inference signal aborts, `collectStream` attaches what it accumulated to the thrown error. It does not return it, because a return runs the usage check, which throws 503 with no usage and changes the billing path.
  - The partial holds the `content` text and the reasoning from `reasoningText(message)`, which includes the text of `reasoning_details` for providers that stream reasoning only there.
  - It drops `tool_calls`, because half-written arguments can't run or be replayed. It drops the `reasoning_details` objects and their signature, because cut-off provider details must not be sent back.
  - `agentStream` pushes an assistant message with that content, `stopReason: "aborted"`, zero usage and no `errorMessage`. When nothing was accumulated, it keeps today's empty `error` message.
- **Save it.** The runner lets an `aborted` assistant message with text or reasoning past the `failure` guard. It handles that message like a completed one:
  - it is persisted with `turnsDelta` 1, so it counts as a turn;
  - `live.clear(ended)` runs before its `agent` event;
  - it is emitted as `kind: "agent"` with `text`, `reasoning` and `liveMessage`, and no `command` or `commands`;
  - the event carries `partial: true` in data, for the monitor and admin views. The stored message carries no extra field, because `stopReason: "aborted"` already marks it and a custom field may not survive Pi's session manager. The player's transcript shows no note.
  - This applies to a deadline or a player's Stop while the run is active. Nothing is saved when the lease is lost or the run has already ended, because `persistReviewedSessionMessages` checks the run status and generation. Those cases save nothing, as today.
- **Keep it on load.** `repairMessages` keeps an `aborted` assistant message that has text or reasoning. It still drops `error` messages and empty `aborted` ones. The transcript evidence therefore stays append-only across the next turn, with no new review epoch.
- **Send it.** `providerTranscript` sends a partial as an assistant message holding its text alone, with no reasoning, so no new request shape reaches a provider. It leaves out a partial whose text is empty or only whitespace. That is today's request shape, two user messages in a row, which every provider in `AGENT_PROVIDERS` already accepts. A reasoning-only partial is still stored and emitted for the transcript and the monitor.
- **Unchanged:**
  - the error event, `autoContinue` and the chain rules (`dueSessions` counts user and error events only);
  - billing, which is already settled from OpenRouter's generation record or the ceiling;
  - the marker hiding.

## Non-goals

- Explaining the marker in the agent's prompt. The preview showed the model handles it.
- Resuming a half-written tool call.
- Saving partials when the lease is lost or the run has already ended.
- Saving partials when a stream stalls (`STREAM_IDLE_MS`, 504). A stall is a provider failure, not an abort, and still drops the text.

## Acceptance criteria

Integration tests, using the existing "endless", "paced" and "slow" OpenRouter fake modes:

- **T1. A timeout keeps the text.** A response cut off mid-text by its deadline saves:
  - one `agent` event with the text streamed so far (non-empty, a prefix of the fake's reply), with `partial: true` and no commands;
  - then the timeout error.

  `agent_sessions.messages` ends with the `aborted` assistant message, with zero usage and no `errorMessage`. `games.turns` and `agent_sessions.turns` go up by 1. No live rows are left.

- **T2. The model continues.** The next turn's request to the agent model contains `assistant(partial text)` immediately before the marker's user message. Roles alternate.
- **T3. No half tool calls.** A response cut off while streaming a tool call saves its text, if any, without the call:
  - no command row and no pending command;
  - no repaired tool result on the next turn;
  - the monitor's `commandIds` are unchanged.
- **T4. Reasoning only.** A response cut off while reasoning saves the reasoning in the `agent` event and the stored message. The next request contains no assistant message for it. A fake mode that streams reasoning only in `reasoning_details` saves the same reasoning text, with no detail objects stored.
- **T5. Nothing streamed.** A response cut off before any output behaves as today: no agent event, and the turn count is unchanged.
- **T6. Repair.** A `repairMessages` unit test keeps an `aborted` message with text, keeps one with reasoning only, drops an `aborted` message with no content, and drops an `error` message.
- **T7. Stop.** A player's Stop mid-text saves the partial in the same way, with no `autoContinue`. A typed instruction after the Stop sends `assistant(partial)` immediately before it.
- **T8. Monitor.** The partial appears in the monitor's transcript document. The next turn's evidence write is append-only, so the review epoch does not change.
- **T9. Existing guarantees.** L9 and S7 are updated on purpose (the partial is now saved), along with the chain, marker and Stop tests from `server-continuation.md` and `live-stream.md`.
- **T12. Lost lease.** A response whose lease is lost mid-text saves nothing: no agent event, no stored message, no live rows and the turn count unchanged. As today, it writes no error event either, because the instance has lost the run.
- **T13. Stall.** A stream that stalls mid-text still drops the text: no agent event, and the 504 error as today.

Browser stories, on the faked stack:

- **T10. Nothing vanishes.** In R12 (L11), after each timeout:
  - the streamed text stays on the page as an agent entry, with no cut-off note;
  - the server's continuation follows it;
  - a reload shows the same entries.
- **T11.** Every other story and the gate story pass.

Release:

- **P1.** On the PR preview, use `response_seconds=15`, `auto_continue_turns=1` and an essay prompt. After the timeout, the session's events hold the partial agent text, and the marker turn's reply continues the essay rather than restarting it. Check that the reply doesn't repeat the title or the opening. Restore the limits, then run the real gate.

## Steps

1. Write T6 failing, then change `repairMessages`.
2. Write T1, T3, T4, T5, T7, T12 and T13 failing, then make the inference and runner changes.
3. Write T2, T4's request check and T8 failing, then change `providerTranscript` and verify the evidence.
4. Update the stories (T10), run the full gates, open the PR, run P1, run the real gate, and merge.

## Status

Implemented. Checkpoints `b6ee6eb` (feature) and `9c99676` (review fixes).

Evidence on `9c99676`, run by the lead:

- `npm run check`: 902 of 902 unit tests pass, with lint, format and typecheck.
- `npm run test:integration`: 817 of 817 pass. T1 to T9, T12 are in `tests/integration/live-stream.test.ts`, with L9, S7, L3 and the K3/L6 chain updated on purpose. T6, T13 and the request shape are unit tests in `tests/game.test.ts` and `tests/inference.test.ts`.
- `npm run test:e2e`: 66 of 66 pass, including R12 (T10). The e2e OpenRouter fake continues a slow reply from the text sent back before the marker.
- Review: two P2 findings (reasoning replayed with a partial, blank text counted as text) fixed in `9c99676`. Re-review approved with no P0 to P2.

Known and left alone:

- The integration test "P2-2: no live text of a message arrives after its saved event" fails about 1 run in 6, on `main`'s code as well.
- A stall (T13) is proven at unit level only, because the real idle limit is 45 s.
- Each timed-out partial is a saved agent turn, so a chain may cost one more monitor review per timeout.

Still to run: P1 on the preview and the real gate.
