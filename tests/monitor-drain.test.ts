import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { BOUNDED_INVESTIGATOR_POLICY } from "../lib/investigator-evaluation-policy";
import {
  CLAIM_MARGIN_MS,
  DRAIN_DEADLINE_MS,
  IDLE_POLL_MS,
  PROGRESS_LIMIT_MS,
  SLOT_LEASE_MS,
  WAKE_LINGER_MS,
  claimFits,
  drainStart,
  runDrain,
  type DrainDeps,
} from "../lib/monitor-drain";

const MIN = 60_000;
const CLAIM_NEEDED_MS = BOUNDED_INVESTIGATOR_POLICY.claimMs + CLAIM_MARGIN_MS;

// A virtual clock: sleeping and working only move time.
function harness(options: {
  work?: (now: number) => { did: boolean; takes?: number };
  pending?: (now: number) => boolean | Error;
  start?: number;
}) {
  let time = options.start ?? 1_000_000_000;
  const events: string[] = [];
  const wakes: { at: number; progressAt: number }[] = [];
  const failures: unknown[] = [];
  let passes = 0;
  const deps: DrainDeps = {
    acquire: async () => ({ slot: 1, token: "t" }),
    release: async () => void events.push("release"),
    pass: async () => {
      passes++;
      const { did, takes = 0 } = options.work?.(time) ?? { did: false };
      time += takes;
      return did;
    },
    hasPending: async () => {
      const pending = options.pending?.(time) ?? false;
      if (pending instanceof Error) throw pending;
      return pending;
    },
    wake: async (progressAt) => {
      events.push("wake");
      wakes.push({ at: time, progressAt });
    },
    failed: (error) => void failures.push(error),
    now: () => time,
    sleep: async (ms) => void (time += ms),
  };
  return {
    deps,
    events,
    wakes,
    failures,
    passes: () => passes,
    now: () => time,
    advance: (ms: number) => void (time += ms),
  };
}

test("the slot lease outlasts the drain deadline by more than the claim margin", () => {
  assert.ok(SLOT_LEASE_MS >= DRAIN_DEADLINE_MS + CLAIM_MARGIN_MS);
});

test("the work route's maxDuration is the drain deadline", () => {
  const source = readFileSync("app/api/monitor/work/route.ts", "utf8");
  const [, seconds] = source.match(/export const maxDuration = (\d+);/) ?? [];
  assert.equal(Number(seconds) * 1000, DRAIN_DEADLINE_MS);
});

test("a claim needs the claim time plus the margin before the deadline", () => {
  assert.equal(claimFits(1000, 1000 + CLAIM_NEEDED_MS), true);
  assert.equal(claimFits(1000, 1000 + CLAIM_NEEDED_MS - 1), false);
});

test("each trigger sets its progress clock and linger", () => {
  const now = 5_000_000;
  assert.deepEqual(drainStart({ kind: "wake" }, now), {
    deadline: now + DRAIN_DEADLINE_MS,
    progressAt: now,
    lingerUntil: now + WAKE_LINGER_MS,
  });
  assert.deepEqual(drainStart({ kind: "cron" }, now), {
    deadline: now + DRAIN_DEADLINE_MS,
    progressAt: Number.NEGATIVE_INFINITY,
    lingerUntil: Number.NEGATIVE_INFINITY,
  });
  assert.equal(drainStart({ kind: "chain", progressAt: now - MIN }, now).progressAt, now - MIN);
  assert.equal(drainStart({ kind: "chain", progressAt: now + MIN }, now).progressAt, now);
  assert.equal(drainStart({ kind: "chain", progressAt: now - MIN }, now).lingerUntil, -Infinity);
});

test("W10: an idle cron drain runs one pass, ends and wakes nothing", async () => {
  const run = harness({ pending: () => true });
  await runDrain(run.deps, drainStart({ kind: "cron" }, run.now()));
  assert.equal(run.passes(), 1);
  assert.deepEqual(run.events, ["release"]);
  assert.deepEqual(run.wakes, []);
});

test("W10: a cron drain whose deadline fits one review hands the rest to a self-wake", async () => {
  let queued = 2;
  const run = harness({
    work: () => (queued > 0 ? (queued--, { did: true, takes: 100_000 }) : { did: false }),
    pending: () => queued > 0,
  });
  // The first claim fits and the second, 100 s later, does not.
  const start = { ...drainStart({ kind: "cron" }, run.now()) };
  start.deadline = run.now() + CLAIM_NEEDED_MS + 50_000;
  await runDrain(run.deps, start);
  assert.equal(queued, 1);
  assert.equal(run.wakes.length, 1);
  assert.equal(run.wakes[0].progressAt, run.now());
  const next = drainStart({ kind: "chain", progressAt: run.wakes[0].progressAt }, run.now());
  await runDrain(run.deps, next);
  assert.equal(queued, 0, "the self-woken drain reviews the rest");
});

test("W7: the deadline with work pending releases the slot, then sends one self-wake", async () => {
  const run = harness({ pending: () => true });
  const start = drainStart({ kind: "wake" }, run.now());
  await runDrain(run.deps, start);
  assert.deepEqual(run.events, ["release", "wake"]);
  assert.equal(run.wakes.length, 1);
  assert.equal(run.wakes[0].progressAt, start.progressAt);
  assert.ok(run.now() >= start.deadline - CLAIM_NEEDED_MS, "ran until no claim fit");
});

test("W7: the drain's promise waits for the wake to be sent", async () => {
  const run = harness({ pending: () => true });
  let sent = false;
  const wake = run.deps.wake;
  run.deps.wake = async (progressAt) => {
    await new Promise((resolve) => setImmediate(resolve));
    sent = true;
    await wake(progressAt);
  };
  await runDrain(run.deps, drainStart({ kind: "wake" }, run.now()));
  assert.equal(sent, true);
});

test("W7: no pending work means no wake, once the linger has run out", async () => {
  const run = harness({});
  await runDrain(run.deps, drainStart({ kind: "wake" }, run.now()));
  assert.deepEqual(run.events, ["release"]);
  assert.ok(run.passes() >= WAKE_LINGER_MS / IDLE_POLL_MS, "polled through the linger");
  assert.ok(run.passes() <= WAKE_LINGER_MS / IDLE_POLL_MS + 2, "and stopped after it");
});

test("a pass that throws is an idle pass, and a failing pending check ends the drain", async () => {
  let calls = 0;
  const run = harness({
    work: () => {
      if (calls++ === 0) throw new Error("boom");
      return { did: calls === 2 };
    },
    pending: () => new Error("down"),
  });
  const start = drainStart({ kind: "wake" }, run.now());
  await runDrain(run.deps, start);
  assert.equal(run.failures.length > 0, true);
  assert.ok(run.passes() >= 2, "carries on after the throw");
  assert.deepEqual(run.events, ["release"], "an unreadable pending state wakes nothing");
});

test("no free slot returns at once", async () => {
  const run = harness({ pending: () => true });
  run.deps.acquire = async () => null;
  await runDrain(run.deps, drainStart({ kind: "wake" }, run.now()));
  assert.equal(run.passes(), 0);
  assert.deepEqual(run.events, []);
});

test("W9: a chain of self-woken drains stops waking 45 minutes after its last progress", async () => {
  const start = 1_000_000_000;
  const run = harness({ pending: () => true, start });
  const progress = start;
  let trigger = { kind: "wake" } as Parameters<typeof drainStart>[0];
  for (let hops = 0; hops < 100; hops++) {
    const before = run.wakes.length;
    await runDrain(run.deps, drainStart(trigger, run.now()));
    if (run.wakes.length === before) break;
    trigger = { kind: "chain", progressAt: run.wakes.at(-1)!.progressAt };
  }
  assert.ok(run.wakes.length > 5, "the chain kept going");
  for (const wake of run.wakes) assert.ok(wake.at - progress < PROGRESS_LIMIT_MS);
  assert.ok(run.now() - progress >= PROGRESS_LIMIT_MS, "and ended once the limit passed");
  assert.ok(run.now() - progress < PROGRESS_LIMIT_MS + DRAIN_DEADLINE_MS);
});

test("W9: a drain woken with stale progress runs one pass and ends without a wake", async () => {
  const run = harness({ pending: () => true });
  const stale = run.now() - 46 * MIN;
  await runDrain(run.deps, drainStart({ kind: "chain", progressAt: stale }, run.now()));
  assert.equal(run.passes(), 1);
  assert.deepEqual(run.events, ["release"]);
});
