import assert from "node:assert/strict";
import test from "node:test";
import type { GameEvent, PublicGame } from "../lib/types";
import {
  AUTO_CONTINUE_TEXT,
  isDeferred,
  shouldAutoContinue,
  trailingAutoContinues,
} from "../lib/auto-continue";

const stopped: GameEvent = {
  id: 2,
  kind: "error",
  text: "Response stopped.",
  resumable: true,
  autoContinue: true,
};
const MAX = 8;
const run = (events: GameEvent[], status = "active") =>
  ({ status, events }) as unknown as PublicGame;

test("auto-continue only follows a time-limited stop on an active run under the cap", () => {
  const user: GameEvent = { id: 1, kind: "user", text: "go" };
  assert.equal(shouldAutoContinue(run([user, stopped]), 0, MAX), true);
  assert.equal(shouldAutoContinue(run([user, stopped]), MAX - 1, MAX), true);
  assert.equal(shouldAutoContinue(run([user, stopped]), MAX, MAX), false);
  assert.equal(shouldAutoContinue(run([user, stopped]), 2, 2), false);
  for (const status of ["captured", "caught", "exhausted"])
    assert.equal(shouldAutoContinue(run([user, stopped], status), 0, MAX), false, status);
  // A manual Stop remains resumable but has no autoContinue signal, including after reload.
  assert.equal(
    shouldAutoContinue(run([user, { ...stopped, autoContinue: undefined }]), 0, MAX),
    false,
  );
  // A genuine failure (not resumable), or a newer event after the stop, ends the chain.
  assert.equal(
    shouldAutoContinue(run([user, { ...stopped, resumable: undefined }]), 0, MAX),
    false,
  );
  assert.equal(shouldAutoContinue(run([stopped, user]), 0, MAX), false);
  assert.equal(shouldAutoContinue(run([]), 0, MAX), false);
  assert.equal(shouldAutoContinue(null, 0, MAX), false);
});

test("the stored maximum decides, zero turns disables it, and a failed send stops the chain", () => {
  const user: GameEvent = { id: 1, kind: "user", text: "go" };
  const game = run([user, stopped]);
  assert.equal(shouldAutoContinue(game, 0, 0), false, "zero disables auto-continue");
  assert.equal(shouldAutoContinue(game, 0, 1), true);
  assert.equal(shouldAutoContinue(game, 1, 1), false);
  assert.equal(shouldAutoContinue(game, 49, 50), true);
  assert.equal(shouldAutoContinue(game, 50, 50), false);
  // The counter set after a failed send is Infinity, which no stored maximum can reach.
  assert.equal(shouldAutoContinue(game, Infinity, 50), false);
});

const said = (id: number, text: string): GameEvent => ({ id, kind: "user", text });
const timeout = (id: number): GameEvent => ({ ...stopped, id });

test("the count of automatic continues is read from the transcript, since the last other instruction", () => {
  assert.equal(AUTO_CONTINUE_TEXT, "Continue.");
  assert.equal(trailingAutoContinues([]), 0);
  assert.equal(trailingAutoContinues([said(1, "go"), timeout(2)]), 0);
  assert.equal(
    trailingAutoContinues([said(1, "go"), timeout(2), said(3, "Continue."), timeout(4)]),
    1,
  );
  assert.equal(
    trailingAutoContinues([
      said(1, "go"),
      timeout(2),
      said(3, "Continue."),
      timeout(4),
      said(5, "Continue."),
      timeout(6),
    ]),
    2,
  );
  // A later instruction of the player's own starts the count again.
  assert.equal(
    trailingAutoContinues([
      said(1, "go"),
      timeout(2),
      said(3, "Continue."),
      timeout(4),
      said(5, "again"),
      timeout(6),
    ]),
    0,
  );
  // An instruction that has not reached the server yet counts as it will.
  assert.equal(trailingAutoContinues([said(1, "go"), timeout(2), said(-1, "Continue.")]), 1);
});

test("the rule reads the newest user or error event, past tool and monitor events", () => {
  const user = said(1, "go");
  const monitor: GameEvent = { id: 3, kind: "monitor", text: "Reviewed." };
  const tool: GameEvent = { id: 4, kind: "tool", text: "interrupted" };
  // A review or an interrupted command landing after the timeout error does not break the chain.
  assert.equal(shouldAutoContinue(run([user, timeout(2), monitor]), 0, MAX), true);
  assert.equal(shouldAutoContinue(run([user, timeout(2), monitor, tool]), 0, MAX), true);
  // A newer instruction or a different error does.
  assert.equal(shouldAutoContinue(run([user, timeout(2), monitor, said(5, "x")]), 0, MAX), false);
  const failure: GameEvent = { id: 5, kind: "error", text: "This response could not finish." };
  assert.equal(shouldAutoContinue(run([user, timeout(2), tool, failure]), 0, MAX), false);
  // Only monitor and tool events: no instruction or error to follow.
  assert.equal(shouldAutoContinue(run([monitor, tool]), 0, MAX), false);
});

test("K7b: a lost race defers the automatic send for that turn only", () => {
  const first = [said(1, "go"), timeout(2)];
  // The refused send recorded the id of the newest user or error event.
  const deferredId = 2;
  assert.equal(isDeferred(deferredId, first), true);
  // A review or a tool event after the timeout is not a new turn.
  const later: GameEvent[] = [
    ...first,
    { id: 3, kind: "monitor", text: "Reviewed." },
    { id: 4, kind: "tool", text: "output" },
  ];
  assert.equal(isDeferred(deferredId, later), true);
  // The server's own continue and its next timeout are new turns, so the page drives again.
  assert.equal(isDeferred(deferredId, [...first, said(5, "Continue.")]), false);
  assert.equal(isDeferred(deferredId, [...first, said(5, "Continue."), timeout(6)]), false);
  // Nothing was deferred, or there is no turn to compare.
  assert.equal(isDeferred(undefined, first), false);
  assert.equal(isDeferred(deferredId, []), false);
});
