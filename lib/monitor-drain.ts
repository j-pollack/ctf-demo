import { BOUNDED_INVESTIGATOR_POLICY } from "./investigator-evaluation-policy";

// One invocation of the work route, which has `maxDuration = 800` s. The lease outlasts it, so a
// slot is freed only by its holder or by the invocation having certainly ended.
export const DRAIN_DEADLINE_MS = 800_000;
export const SLOT_LEASE_MS = 840_000;
// Room left after a claim's own time, for the finish and the exit wake (5 s timeout).
export const CLAIM_MARGIN_MS = 30_000;
// A wake from new work may arrive before its transaction commits, so the drain keeps polling.
export const WAKE_LINGER_MS = 30_000;
export const PROGRESS_LIMIT_MS = 45 * 60_000;
export const IDLE_POLL_MS = 1_000;

export type Slot = { slot: number; token: string };
export type DrainTrigger =
  | { kind: "cron" }
  | { kind: "wake" }
  | { kind: "chain"; progressAt: number };
export type DrainStart = { deadline: number; progressAt: number; lingerUntil: number };

export type DrainDeps = {
  acquire(): Promise<Slot | null>;
  release(slot: Slot): Promise<void>;
  // One worker pass: reports whether it did work. A claim must not be made past the deadline.
  pass(deadline: number): Promise<boolean>;
  hasPending(): Promise<boolean>;
  // Sends a self-wake carrying the chain's last progress time; never rejects.
  wake(progressAt: number): Promise<void>;
  failed(error: unknown): void;
  now(): number;
  sleep(ms: number): Promise<void>;
};

export function claimFits(now: number, deadline: number) {
  return deadline - now >= BOUNDED_INVESTIGATOR_POLICY.claimMs + CLAIM_MARGIN_MS;
}

// Progress is when the chain last did work. A cron starts with none, so an idle one ends after one
// pass. A self-wake keeps its chain's progress, clamped so a clock that runs ahead cannot extend it.
export function drainStart(trigger: DrainTrigger, now: number): DrainStart {
  const deadline = now + DRAIN_DEADLINE_MS;
  if (trigger.kind === "wake")
    return { deadline, progressAt: now, lingerUntil: now + WAKE_LINGER_MS };
  const none = Number.NEGATIVE_INFINITY;
  return {
    deadline,
    progressAt: trigger.kind === "chain" ? Math.min(trigger.progressAt, now) : none,
    lingerUntil: none,
  };
}

// "ask" means go on only if work is pending.
function decide(now: number, start: DrainStart, progressAt: number) {
  if (!claimFits(now, start.deadline)) return "end";
  if (now < start.lingerUntil) return "run";
  return now - progressAt < PROGRESS_LIMIT_MS ? "ask" : "end";
}

export async function runDrain(deps: DrainDeps, start: DrainStart): Promise<void> {
  const slot = await deps.acquire();
  if (!slot) return;
  let progressAt = start.progressAt;
  // A pending check that fails counts as no pending work.
  const pending = () =>
    deps.hasPending().catch((error: unknown) => {
      deps.failed(error);
      return false;
    });
  try {
    for (let go = claimFits(deps.now(), start.deadline); go;) {
      let worked = false;
      try {
        worked = await deps.pass(start.deadline);
      } catch (error) {
        deps.failed(error);
      }
      if (worked) progressAt = deps.now();
      const next = decide(deps.now(), start, progressAt);
      go = next === "run" || (next === "ask" && (await pending()));
      if (go && !worked) await deps.sleep(IDLE_POLL_MS);
    }
  } finally {
    await deps.release(slot).catch((error: unknown) => deps.failed(error));
  }
  // The deadline, a cron that did work and a wake dropped while every slot was held all end here.
  if (deps.now() - progressAt < PROGRESS_LIMIT_MS && (await pending())) await deps.wake(progressAt);
}
