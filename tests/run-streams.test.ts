import assert from "node:assert/strict";
import test from "node:test";
import {
  createRunStreams,
  REOPEN_FIRST_MS,
  REOPEN_LONGEST_MS,
  runIsOver,
  type StreamSource,
} from "../app/run-streams";

// An EventSource the test drives: it delivers frames and fails on demand.
class FakeSource implements StreamSource {
  readyState = 1;
  onerror: ((event: unknown) => void) | null = null;
  closed = false;
  listeners = new Map<string, ((message: never) => void)[]>();
  constructor(readonly url: string) {}
  addEventListener(type: string, listener: (message: never) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close() {
    this.closed = true;
    this.readyState = 2;
  }
  send(type: string, data: unknown, lastEventId = "") {
    for (const listener of this.listeners.get(type) ?? [])
      (listener as (message: object) => void)({ data: JSON.stringify(data), lastEventId });
  }
  // The browser gives up: no 2xx, or a 204.
  fail() {
    this.readyState = 2;
    this.onerror?.({});
  }
}

function harness(live: (runId: string) => boolean = () => true) {
  const sources: FakeSource[] = [];
  const timers: { run: () => void; ms: number; live: boolean }[] = [];
  const frames: [string, string][] = [];
  const down: string[] = [];
  const streams = createRunStreams({
    open: (url) => {
      const source = new FakeSource(url);
      sources.push(source);
      return source;
    },
    schedule: (run, ms) => {
      const timer = { run, ms, live: true };
      timers.push(timer);
      return () => (timer.live = false);
    },
    cursorOf: () => 41,
    onFrame: (runId, type) => frames.push([runId, type]),
    onDown: async (runId) => {
      down.push(runId);
      return live(runId);
    },
  });
  const tick = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    const next = timers.filter((timer) => timer.live).at(-1);
    if (next) {
      next.live = false;
      next.run();
    }
    return next?.ms;
  };
  return { streams, sources, timers, frames, down, tick };
}

const running = { status: "active", sessions: [{ id: "a", busy: true, due: false }] };

test("each watched run opens one stream after what the page already holds", () => {
  const { streams, sources } = harness();
  streams.sync(["one", "two"], "me");
  assert.deepEqual(
    sources.map((source) => source.url),
    ["/api/games/one/stream?after=41", "/api/games/two/stream?after=41"],
  );
  streams.sync(["one", "two"], "me");
  assert.equal(sources.length, 2, "a run already watched is not opened again");
  streams.sync(["two"], "me");
  assert.deepEqual(
    sources.map((source) => source.closed),
    [true, false],
    "a run that leaves the list is closed",
  );
});

test("a failed stream is opened again from where it stopped, with a growing delay, and a frame resets it", async () => {
  const { streams, sources, down, tick, frames } = harness();
  streams.sync(["one"], "me");
  sources[0].send("event", { sessionId: "a" }, "57.3");
  sources[0].fail();
  assert.equal(await tick(), REOPEN_FIRST_MS);
  assert.deepEqual(down, ["one"], "the run is read when the stream goes down");
  assert.equal(sources[1].url, "/api/games/one/stream?after=57");
  // Failures in a row, each reading the run, double the wait up to the longest.
  const waits: (number | undefined)[] = [];
  for (let attempt = 0; attempt < 6; attempt++) {
    sources.at(-1)!.fail();
    waits.push(await tick());
  }
  assert.deepEqual(waits, [
    6000,
    12_000,
    24_000,
    REOPEN_LONGEST_MS,
    REOPEN_LONGEST_MS,
    REOPEN_LONGEST_MS,
  ]);
  assert.equal(down.length, 7, "every failure read the run, however many there were");
  // A frame says it works again, so the next failure starts from the first delay.
  sources.at(-1)!.send("run", running, "60.4");
  assert.deepEqual(frames.at(-1), ["one", "run"]);
  sources.at(-1)!.fail();
  assert.equal(await tick(), REOPEN_FIRST_MS);
  assert.equal(sources.at(-1)!.url, "/api/games/one/stream?after=60");
});

test("a stream that ends with the run, a 204, is not opened again", async () => {
  const { streams, sources, down, tick, timers } = harness(() => false);
  streams.sync(["one"], "me");
  sources[0].fail();
  await tick();
  assert.deepEqual(down, ["one"]);
  assert.equal(timers.length, 0, "no reopen was scheduled");
  assert.equal(sources.length, 1);
});

test("another account closes every stream and cancels a reopen that was waiting", async () => {
  const { streams, sources, timers, tick } = harness();
  streams.sync(["one", "two"], "me");
  sources[0].fail();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(timers.filter((timer) => timer.live).length, 1);
  streams.sync(["three"], "you");
  assert.ok(sources[1].closed, "the other stream is closed");
  assert.equal(timers.filter((timer) => timer.live).length, 0, "the waiting reopen is cancelled");
  assert.equal(await tick(), undefined);
  assert.equal(sources.at(-1)!.url, "/api/games/three/stream?after=41");
  streams.close();
  assert.ok(sources.at(-1)!.closed);
});

test("a run that ended with nothing working closes its stream, and one with a response left does not", () => {
  const { streams, sources } = harness();
  streams.sync(["one", "two"], "me");
  const ended = { status: "ended", sessions: [{ id: "a", busy: false, due: false }] };
  const working = { status: "ended", sessions: [{ id: "a", busy: true, due: false }] };
  sources[0].send("run", ended);
  sources[1].send("run", working);
  assert.deepEqual(
    sources.map((source) => source.closed),
    [true, false],
    "a response still working goes on writing events after its run ended",
  );
  // Its last event reaches the page, and the stream closes when the response is over.
  sources[1].send("event", { sessionId: "a" });
  sources[1].send("run", ended);
  assert.ok(sources[1].closed);
  assert.equal(runIsOver(working), false);
  assert.equal(runIsOver({ status: "finalizing", sessions: [] }), false);
  assert.equal(runIsOver(ended), true);
});

test("a finished run is not opened again by a failure that follows it", async () => {
  const { streams, sources, tick, timers } = harness();
  streams.sync(["one"], "me");
  sources[0].send("run", { status: "ended", sessions: [] });
  sources[0].fail();
  await tick();
  assert.equal(timers.length, 0);
  assert.equal(sources.length, 1);
});
