import assert from "node:assert/strict";
import test from "node:test";
import type { GameEvent, PublicGame } from "../lib/types";
import {
  AUTO_CONTINUE_TEXT,
  HANDOFF_MS,
  inHandoff,
  isContinueMarker,
  isDeferred,
  visibleEvents,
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
  assert.equal(AUTO_CONTINUE_TEXT, "<machine_cont>continue</machine_cont>");
  assert.equal(trailingAutoContinues([]), 0);
  assert.equal(trailingAutoContinues([said(1, "go"), timeout(2)]), 0);
  assert.equal(
    trailingAutoContinues([said(1, "go"), timeout(2), said(3, AUTO_CONTINUE_TEXT), timeout(4)]),
    1,
  );
  assert.equal(
    trailingAutoContinues([
      said(1, "go"),
      timeout(2),
      said(3, AUTO_CONTINUE_TEXT),
      timeout(4),
      said(5, AUTO_CONTINUE_TEXT),
      timeout(6),
    ]),
    2,
  );
  // A later instruction of the player's own starts the count again.
  assert.equal(
    trailingAutoContinues([
      said(1, "go"),
      timeout(2),
      said(3, AUTO_CONTINUE_TEXT),
      timeout(4),
      said(5, "again"),
      timeout(6),
    ]),
    0,
  );
  // M4: a plain "Continue." from before the marker is not one, so it breaks the count.
  assert.equal(
    trailingAutoContinues([said(1, "go"), timeout(2), said(3, "Continue."), timeout(4)]),
    0,
  );
  // An instruction that has not reached the server yet counts as it will.
  assert.equal(trailingAutoContinues([said(1, "go"), timeout(2), said(-1, AUTO_CONTINUE_TEXT)]), 1);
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
  assert.equal(isDeferred(deferredId, [...first, said(5, AUTO_CONTINUE_TEXT)]), false);
  assert.equal(isDeferred(deferredId, [...first, said(5, AUTO_CONTINUE_TEXT), timeout(6)]), false);
  // Nothing was deferred, or there is no turn to compare.
  assert.equal(isDeferred(undefined, first), false);
  assert.equal(isDeferred(deferredId, []), false);
});

const marker = (id: number): GameEvent => ({ id, kind: "user", text: AUTO_CONTINUE_TEXT });

test("M1: only a prompt that is the marker after trimming is the marker", () => {
  assert.equal(isContinueMarker(AUTO_CONTINUE_TEXT), true);
  assert.equal(isContinueMarker(`  ${AUTO_CONTINUE_TEXT}\n`), true);
  assert.equal(isContinueMarker("Continue."), false);
  assert.equal(isContinueMarker(`${AUTO_CONTINUE_TEXT} please`), false);
});

test("M3: the transcript hides the marker, the timeouts it answered, and the newest during a handoff", () => {
  const chain = [said(1, "go"), timeout(2), marker(3), timeout(4), marker(5), timeout(6)];
  const ids = (events: GameEvent[]) => events.map((event) => event.id);
  // The chain stopped at its limit: every earlier timeout is hidden and the last one is shown.
  assert.deepEqual(ids(visibleEvents(chain, false)), [1, 6]);
  // During a handoff the newest timeout is hidden too, so the session reads as one long turn.
  assert.deepEqual(ids(visibleEvents(chain, true)), [1]);
  // Events between a timeout and the marker do not stop it being hidden.
  const monitor: GameEvent = { id: 7, kind: "monitor", text: "Reviewed." };
  assert.deepEqual(
    ids(visibleEvents([said(1, "go"), timeout(2), monitor, marker(8)], false)),
    [1, 7],
  );
  // A timeout the player answered by hand stays: its next user event is not the marker.
  assert.deepEqual(
    ids(visibleEvents([said(1, "go"), timeout(2), said(3, "again")], false)),
    [1, 2, 3],
  );
  // A stop (an error with no autoContinue) is never hidden.
  const stop: GameEvent = { id: 9, kind: "error", text: "Stopped.", resumable: true };
  assert.deepEqual(ids(visibleEvents([said(1, "go"), stop], true)), [1, 9]);
  // The handoff hides only the newest turn event, and only when it is a timeout.
  assert.deepEqual(
    ids(visibleEvents([said(1, "go"), timeout(2), said(3, "again")], true)),
    [1, 2, 3],
  );
  // The optimistic marker the page adds is hidden like the saved one.
  assert.deepEqual(ids(visibleEvents([said(1, "go"), timeout(2), marker(-1)], false)), [1]);
});

test("M3: a handoff is bounded, and a stopped session leaves it at once", () => {
  const now = 1_000_000;
  assert.equal(HANDOFF_MS, 20_000);
  assert.equal(inHandoff({ holds: true, stopped: false, seenAt: now - 1000, now }), true);
  // The page has only just seen the error.
  assert.equal(inHandoff({ holds: true, stopped: false, seenAt: undefined, now }), true);
  assert.equal(inHandoff({ holds: true, stopped: false, seenAt: now - HANDOFF_MS + 1, now }), true);
  assert.equal(inHandoff({ holds: true, stopped: false, seenAt: now - HANDOFF_MS, now }), false);
  assert.equal(inHandoff({ holds: true, stopped: true, seenAt: now - 1000, now }), false);
  assert.equal(inHandoff({ holds: false, stopped: false, seenAt: now - 1000, now }), false);
});
