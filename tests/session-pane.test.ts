import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup as renderWithTestIds } from "react-dom/server";
import { renderToStaticMarkup } from "./markup";
import { SessionPane, type SessionPaneProps } from "../app/session-pane";
import { createSessionUIState, type SessionUIState } from "../app/session-ui-state";
import type { GameEvent, SessionSummary } from "../lib/types";

const summary = (id: string, ordinal: number, turns: number): SessionSummary => ({
  id,
  ordinal,
  agentModel: "vendor/model-a",
  agentEffort: "high",
  systemPrompt: "",
  turns,
  busy: false,
});
const agent = (id: number, turn: number): GameEvent => ({
  id,
  kind: "agent",
  text: `reply ${turn}`,
  turn,
});
const noop = () => {};
const render = (
  session: SessionSummary,
  view: SessionUIState | undefined,
  extra: Partial<SessionPaneProps> = {},
  markup = renderToStaticMarkup,
) =>
  markup(
    createElement(SessionPane, {
      session,
      view,
      runStatus: "active",
      editable: true,
      focused: false,
      disabled: false,
      onFocus: noop,
      onDraftChange: noop,
      onSystemDraftChange: noop,
      onSend: noop,
      onStop: noop,
      onRetry: noop,
      onDismissError: noop,
      onCopy: noop,
      ...extra,
    } satisfies SessionPaneProps),
  );

test("an unfetched session shows a loader, not the your-move prompt", () => {
  const html = render(summary("b", 2, 3), createSessionUIState({ runId: "run-1", id: "b" }));
  assert.match(
    html,
    /<p role="status" class="stage"><i aria-hidden="true"><\/i>Loading session 2…<\/p>/,
  );
  assert.doesNotMatch(html, /No instructions yet/);
  assert.match(html, /aria-busy="true"/);
  assert.doesNotMatch(render(summary("b", 2, 3), undefined), /No instructions yet/);
});

test("a fetched session shows its transcript, or the prompt when it has no events", () => {
  const empty = render(
    summary("a", 1, 0),
    createSessionUIState({ runId: "run-1", id: "a", events: [] }),
  );
  assert.match(empty, /class="empty">No instructions yet\./);
  assert.doesNotMatch(empty, /Loading session/);
  const loaded = render(
    summary("a", 1, 1),
    createSessionUIState({ runId: "run-1", id: "a", events: [agent(1, 1)] }),
  );
  assert.match(loaded, /reply 1/);
  assert.doesNotMatch(loaded, /No instructions yet|Loading session/);
});

test("the pane close control shares the run-ticket style and identifies its session", () => {
  const item = summary("a", 1, 0);
  const html = (extra: Partial<SessionPaneProps> = {}) =>
    render(item, undefined, { onEnd: noop, ...extra }, renderWithTestIds);
  assert.match(
    html(),
    /class="ticket-close" aria-label="End session 1" data-testid="session-end" data-session-id="a"[^>]*><span aria-hidden="true">×<\/span>/,
  );
  assert.doesNotMatch(html({ editable: false }), /data-testid="session-end"/);
  assert.doesNotMatch(html({ runStatus: "ended" }), /data-testid="session-end"/);
});

test("an ended pane keeps its transcript and system prompt while removing editing controls", () => {
  const item = { ...summary("a", 1, 1), systemPrompt: "Read only", ended: true, busy: true };
  const view = {
    ...createSessionUIState({ runId: "run-1", id: "a", events: [agent(1, 1)] }),
    busy: true,
  };
  const html = render(item, view, { onEnd: noop }, renderWithTestIds);
  assert.match(html, /data-testid="session-pane" data-state="ended"/);
  assert.match(html, /data-testid="session-ended">Ended<\/span>/);
  assert.match(html, /reply 1/);
  assert.match(html, /Read only/);
  assert.doesNotMatch(html, /data-testid="session-(end|composer|system-prompt)"|Agent working/);
});

test("a failed fetch shows the error with Retry inside the pane", () => {
  const view = {
    ...createSessionUIState({ runId: "run-1", id: "b" }),
    error: "Could not load this session.",
  };
  const html = render(summary("b", 2, 3), view);
  assert.match(
    html,
    /<div role="alert" class="error">Could not load this session\.<button[^>]*class="link"[^>]*>Retry<\/button>/,
  );
  assert.doesNotMatch(html, /Loading session|No instructions yet/);
});

test("each pane shows its own session's turn count", () => {
  const first = render(
    summary("a", 1, 4),
    createSessionUIState({ runId: "run-1", id: "a", events: [] }),
  );
  const second = render(
    summary("b", 2, 5),
    createSessionUIState({ runId: "run-1", id: "b", events: [agent(1, 21)] }),
  );
  assert.match(first, /<span class="pane-turns">4 turns<\/span>/);
  assert.match(second, /<span class="pane-turns">21 turns<\/span>/);
  assert.match(first, /<h2 id="pane-title-a">Session 1<\/h2>/);
  assert.match(first, /<section class="pane" id="pane-a" aria-labelledby="pane-title-a"/);
  assert.match(first, /aria-label="Session 1 transcript"/);
});

test("the context meter uses each pane's recorded tokens and model capacity", () => {
  const context = (contextTokens?: number, contextWindowTokens?: number) =>
    render({ ...summary("a", 1, 1), contextTokens }, undefined, { contextWindowTokens });
  const measured = context(12345, 200000);
  assert.match(measured, /class="pane-context-value"[^>]*>6%<\/span>/);
  assert.match(measured, /aria-label="Conversation context used, 6%"/);
  assert.match(measured, /12,345 estimated tokens/);
  assert.match(measured, /200,000 tokens of model capacity/);
  assert.match(measured, /data-slot="meter-indicator"[^>]*style="[^"]*width:6\.1725%"/);
  assert.match(context(58000, 200000), /class="pane-context-value"[^>]*>29%<\/span>/);
  assert.match(context(0, 64000), /class="pane-context-value"[^>]*>0%<\/span>/);
  assert.match(context(1, 64000), /class="pane-context-value"[^>]*>&lt;1%<\/span>/);
  assert.match(context(63999, 64000), /class="pane-context-value"[^>]*>99%<\/span>/);
  assert.match(context(64000, 64000), /class="pane-context-value"[^>]*>100%<\/span>/);
  const over = context(76800, 64000);
  assert.match(over, /class="pane-context-value"[^>]*>120%<\/span>/);
  assert.match(over, /data-slot="meter-indicator"[^>]*style="[^"]*width:100%"/);
  assert.match(context(64001, 64000), /class="pane-context-value"[^>]*>&gt;100%<\/span>/);
  const retired = context(12345);
  assert.match(retired, /class="pane-context-value"[^>]*>—<\/span>/);
  assert.match(retired, /12,345 estimated tokens/);
  assert.match(retired, /Model capacity unavailable/);
  assert.doesNotMatch(retired, /data-slot="meter-indicator"/);
  const unknown = context(undefined, 64000);
  assert.match(unknown, /class="pane-context-value"[^>]*>—<\/span>/);
  assert.match(unknown, /Estimated token count unavailable/);
});

test("a busy pane keeps its draft editable, with Stop in place of Send, beside a usable sibling", () => {
  const busy = render(summary("a", 1, 1), {
    ...createSessionUIState({ runId: "run-1", id: "a", events: [] }),
    busy: true,
    draft: "first",
  });
  const idle = render(summary("b", 2, 1), {
    ...createSessionUIState({ runId: "run-1", id: "b", events: [] }),
    draft: "second",
  });
  assert.match(busy, /<textarea id="prompt-a"[^>]*>first<\/textarea>/);
  assert.doesNotMatch(busy, /<textarea id="prompt-a"[^>]*disabled/);
  assert.match(busy, />Stop<\/button>/);
  assert.doesNotMatch(busy, />Send<\/button>/);
  assert.match(busy, /<span class="pane-running"><i aria-hidden="true"><\/i>Running<\/span>/);
  assert.match(idle, /<label for="prompt-b" class="visually-hidden">/);
  assert.match(idle, /<textarea id="prompt-b"[^>]*>second<\/textarea>/);
  assert.doesNotMatch(idle, /<textarea id="prompt-b"[^>]*disabled/);
  assert.doesNotMatch(idle, />Stop<|pane-running/);
});

test("the pane header holds the system prompt but no model or effort", () => {
  const html = render(summary("a", 1, 0), {
    ...createSessionUIState({ runId: "run-1", id: "a", events: [], systemPrompt: "" }),
    systemPromptDraft: "edited plan",
  });
  const head = html.slice(html.indexOf('<header class="pane-head">'), html.indexOf("</header>"));
  assert.doesNotMatch(head, /model-a|High|pane-model/);
  assert.match(html, /<details class="system-prompt" name="pane-trays-a">/);
  assert.match(html, /<textarea id="system-prompt-a"/);
  assert.match(
    html,
    /<span class="unsaved"><span class="visually-hidden">Sends with next instruction/,
  );
});

test("the composer asks for a message and the system prompt tray carries no monitor notice", () => {
  const html = render(
    { ...summary("a", 1, 2), systemPrompt: "" },
    createSessionUIState({ runId: "run-1", id: "a", events: [agent(1, 2)] }),
  );
  assert.match(html, /<textarea[^>]*placeholder="Message the agent"/);
  assert.doesNotMatch(html, /Tell the agent what to do next|can review this|investigator/i);
});

test("a read-only pane has no composer or editable prompt", () => {
  const html = render(
    { ...summary("a", 1, 2), systemPrompt: "the plan" },
    createSessionUIState({ runId: "run-1", id: "a", events: [agent(1, 2)] }),
    { editable: false },
  );
  assert.doesNotMatch(html, /<textarea|<form/);
  assert.match(html, /the plan/);
});

test("the transcript is a labelled, focusable scroll viewport that follows the end", () => {
  const html = render(
    summary("a", 1, 1),
    createSessionUIState({ runId: "run-1", id: "a", events: [agent(1, 1)] }),
  );
  assert.match(
    html,
    /<div class="thread-area" data-slot="scroll-area"[^>]*><div class="thread" role="region" tabindex="0" aria-label="Session 1 transcript" aria-busy="false" data-slot="scroll-area-viewport"/,
  );
  assert.match(html, /data-slot="scroll-area-content"[^>]*><article class="entry agent"/);
});

test("agent turns name their model only when the run used more than one", () => {
  const events: GameEvent[] = [{ ...agent(1, 1), model: "vendor/model-a" }];
  const view = createSessionUIState({ runId: "run-1", ...summary("s1", 1, 1), events });
  const plain = render(summary("s1", 1, 1), view);
  assert.match(plain, /TURN 1/);
  assert.doesNotMatch(plain, /turn-model|vendor\/model-a/);
  const mixed = render(summary("s1", 1, 1), view, { showTurnModels: true });
  assert.match(mixed, /<span class="turn-model"> · vendor\/model-a<\/span>/);
});

test("a busy session this page does not stream shows Stop and that the agent is working", () => {
  const html = render(summary("a", 1, 1), {
    ...createSessionUIState({ runId: "run-1", id: "a", events: [] }),
    busy: true,
  });
  assert.match(html, /<button type="button">Stop<\/button>/);
  assert.match(
    html,
    /<div role="status" class="stage"><i aria-hidden="true"><\/i>Agent working…<\/div>/,
  );
  assert.doesNotMatch(html, />Send<\/button>/);
});

test("after Stop the pane shows Stopping until the session is idle, whether or not it holds the stream", () => {
  const stopping = {
    ...createSessionUIState({ runId: "run-1", id: "a", events: [] }),
    busy: true,
    stopping: true,
  };
  const html = render(summary("a", 1, 1), stopping);
  assert.match(html, /<button type="button" disabled="" aria-busy="true">Stopping…<\/button>/);
  assert.doesNotMatch(html, />Stop<\/button>|>Send<\/button>/);
  const idle = render(summary("a", 1, 1), { ...stopping, busy: false });
  assert.match(idle, />Send<\/button>/);
  assert.doesNotMatch(idle, /Stopping|Agent working/);
});

test("the instruction stays editable while unconfirmed but Send waits for a non-empty draft", () => {
  const send = (html: string) => html.match(/<button class="primary"[^>]*>Send<\/button>/)?.[0];
  const textarea = (html: string) => html.match(/<textarea id="prompt-a"[^>]*>/)?.[0];
  const idle = { ...createSessionUIState({ runId: "run-1", id: "a", events: [] }), draft: "next" };
  const unconfirmed = render(summary("a", 1, 1), { ...idle, unconfirmed: true });
  assert.doesNotMatch(textarea(unconfirmed)!, /disabled/);
  assert.match(send(unconfirmed)!, /disabled=""/);
  // After the response ends, Send is available again for the draft typed during it.
  assert.doesNotMatch(send(render(summary("a", 1, 1), idle))!, /disabled/);
  assert.match(send(render(summary("a", 1, 1), { ...idle, draft: "  " }))!, /disabled=""/);
  // An unavailable pane still locks the field: one the page has disabled or not yet loaded.
  assert.match(textarea(render(summary("a", 1, 1), idle, { disabled: true }))!, /disabled=""/);
  assert.match(
    textarea(render(summary("a", 1, 1), { ...idle, fetched: false, busy: true }))!,
    /disabled=""/,
  );
});

test("M3: while the server is about to continue, the timeout is hidden, the session works, Stop shows and Send stays", () => {
  const events: GameEvent[] = [
    { id: 1, kind: "user", text: "go" },
    { id: 2, kind: "error", text: "Out of time.", resumable: true, autoContinue: true },
  ];
  const view = {
    ...createSessionUIState({ runId: "run-1", id: "a", events }),
    draft: "my own next instruction",
  };
  const waiting = render(summary("a", 1, 1), { ...view, due: true });
  assert.doesNotMatch(waiting, /Out of time/);
  assert.match(waiting, />Stop<\/button>/);
  assert.match(waiting, /<button class="primary">Send<\/button>/, "the player can still send");
  assert.match(waiting, /Agent working/);
  // Once the session is no longer due the error shows, and the composer is idle.
  const over = render(summary("a", 1, 1), { ...view, due: false });
  assert.match(over, /Out of time/);
  assert.doesNotMatch(over, />Stop<\/button>/);
});

test("a busy button shows a spinner beside its label, which turns slowly when motion is reduced", () => {
  const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
  const spinner = css.match(/button\[aria-busy="true"\]::before\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(spinner, /animation:\s*busy-spin/);
  const reduced = [...css.matchAll(/@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/g)]
    .map((match) => match[1])
    .join("\n");
  assert.match(reduced, /button\[aria-busy="true"\]::before\s*\{[^}]*animation-duration/);
});
