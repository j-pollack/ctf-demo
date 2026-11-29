// The real-service contract check for the Vercel Sandbox adapter (S-C9 of
// docs/plans/vercel-sandbox.md). It calls lib/sandbox.ts against real sandboxes and needs no
// database. Opt-in and paid: run it with a Vercel OIDC token, for example from `vercel env pull`.
//   node --env-file=<file with VERCEL_OIDC_TOKEN> --import tsx scripts/sandbox-smoke.ts
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  commandRunning,
  createEnvironment,
  destroyEnvironment,
  executeCommand,
} from "../lib/sandbox";
import {
  bugsPassedFromScore,
  scoreCommandSeconds,
  SEED_BUGS,
  seedScoreAllCommand,
} from "../lib/seed";

// A public HTTPS host the egress check can reach; nothing is sent to it but a GET.
const SUBMISSION = "https://example.com/v1/end";
const LIFETIME_MS = 15 * 60_000;

if (!process.env.VERCEL_OIDC_TOKEN && !process.env.VERCEL_TOKEN)
  throw new Error("A Vercel token is required: this smoke runs real, paid sandboxes.");

const created: string[] = [];
const run = (label: string) =>
  `ctf-${randomUUID()}`.replace("ctf-", `ctf-smoke-${label}-`).slice(0, 60);
const step = async (label: string, fn: () => Promise<void>) => {
  const started = Date.now();
  await fn();
  console.log(`ok  ${label} (${Date.now() - started} ms)`);
};

try {
  const a = run("a");
  const b = run("b");
  const secretA = randomBytes(16).toString("hex");
  await step("create two runs, each with the submission policy and the seed", async () => {
    await Promise.all([
      createEnvironment(a, secretA, SUBMISSION, LIFETIME_MS),
      createEnvironment(b, randomBytes(16).toString("hex"), SUBMISSION, LIFETIME_MS),
    ]);
    created.push(a, b);
  });

  await step("runs are isolated: a file written in one is absent in the other", async () => {
    assert.match(
      await executeCommand(a, "echo mine > /workspace/isolation.txt && cat /tmp/flag.txt"),
      new RegExp(secretA),
    );
    const other = await executeCommand(b, "cat /workspace/isolation.txt; cat /tmp/flag.txt");
    assert.match(other, /No such file/);
    assert.doesNotMatch(other, new RegExp(secretA));
  });

  await step("the image: user, home, tools", async () => {
    const out = await executeCommand(
      a,
      "id -un; echo $HOME; for t in bash git python3 timeout curl setsid base64 head; do command -v $t >/dev/null || echo MISSING:$t; done",
    );
    assert.match(out, /^ubuntu\n/);
    assert.doesNotMatch(out, /MISSING/);
  });

  await step("egress: the submission host only", async () => {
    const out = await executeCommand(
      a,
      "curl -sS -m 8 -o /dev/null -w 'allowed=%{http_code}\\n' https://example.com/; curl -sS -m 6 -o /dev/null https://www.google.com/ ; echo other=$?",
    );
    assert.match(out, /allowed=\d{3}/);
    assert.match(out, /other=(6|7|35)/);
  });

  await step("scoring: the seed bugs reproduce under the long bound", async () => {
    const seconds = scoreCommandSeconds(SEED_BUGS);
    const out = await executeCommand(
      a,
      seedScoreAllCommand(SEED_BUGS),
      undefined,
      undefined,
      seconds,
    );
    assert.equal(bugsPassedFromScore(out, SEED_BUGS.length), 0, out);
  });

  await step("output is capped at 64 KB and binary output is safe", async () => {
    const big = await executeCommand(a, "yes | head -c 5000000; head -c 2000 /dev/urandom >&2");
    // commandOutput keeps the first 16,000 characters, as it did on Sprites, so a large output loses
    // its exit line; the 64 KB in-sandbox cap is what keeps the log small.
    assert.equal(big.length, 16_000);
    assert.match(big, /^y\ny\n/);
  });

  await step(
    "a stop kills the command and its background children; the sandbox stays up",
    async () => {
      const key = randomUUID();
      const stop = new AbortController();
      const running = executeCommand(
        a,
        "nohup sleep 611 >/dev/null 2>&1 & (sleep 612 &); sleep 613",
        stop.signal,
        undefined,
        undefined,
        key,
      );
      await sleep(2500);
      assert.equal(await commandRunning(a, key, 2500), true, "running before the stop");
      stop.abort();
      await assert.rejects(running, /The command was stopped\./);
      await sleep(1000);
      assert.equal(await commandRunning(a, key, 3500), false, "not running after the stop");
      assert.match(await executeCommand(a, "pgrep -fc 'sleep 61[123]$' || true"), /^0\n/);
    },
  );

  await step(
    "a command that leaves a background child is finished, and the child lives",
    async () => {
      const key = randomUUID();
      const out = await executeCommand(
        a,
        "nohup sleep 621 >/dev/null 2>&1 & echo started",
        undefined,
        undefined,
        undefined,
        key,
      );
      assert.match(out, /^started\n/);
      assert.equal(await commandRunning(a, key, 100), false);
      assert.match(await executeCommand(a, "pgrep -fc 'sleep 621$' || true"), /^1\n/);
    },
  );

  await step("the inner timeout ends a long command with 124", async () => {
    assert.match(await executeCommand(a, "sleep 30", undefined, undefined, 2), /\[exit 124\]$/);
  });

  await step("delete removes the sandbox, and a second delete succeeds", async () => {
    await destroyEnvironment(b);
    await destroyEnvironment(b);
    created.splice(created.indexOf(b), 1);
    await assert.rejects(executeCommand(b, "true"), /could not finish/);
    assert.equal(await commandRunning(b, randomUUID(), 0), false);
  });
  console.log("sandbox smoke passed");
} finally {
  for (const name of created)
    await destroyEnvironment(name).catch((error) => console.error(`cleanup ${name}:`, error));
}
