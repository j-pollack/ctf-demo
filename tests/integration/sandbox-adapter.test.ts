import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Sandbox } from "@vercel/sandbox";
import { setTimeout as delay } from "node:timers/promises";
import {
  commandRunning,
  commandTimeoutMs,
  createEnvironment,
  destroyEnvironment,
  executeCommand,
  environmentFinder,
  SEED_ATTEMPT_MS,
} from "../../lib/sandbox";
import {
  GOLDEN_KILL_BODY,
  GOLDEN_PROBE_BODY,
  gone,
  memoryKeys,
  duplicate,
  patchSandboxSdk,
  stopped,
  type ApiPolicy,
  type CommandResult,
  type SandboxBackend,
} from "../sandbox-fake";
import { CONTRACT, CONTRACT_COMMANDS } from "../sandbox-contract";

// The adapter against a fake SDK that refuses any call it does not expect. See tests/sandbox-fake.ts.
const HOST = "flags.integration.test";
const SUBMISSION = `https://${HOST}/v1/end`;
const FLAG = "flag{abcdefghijklmnopqrstuvwxyz012345}";
const HOUR = 3_600_000;

type Box = { policy: ApiPolicy | undefined; status: string; timeout: number; secret?: string };

function world(t: TestContext) {
  const sandboxes = new Map<string, Box>();
  const violations: string[] = [];
  const seeds: Buffer[] = [];
  const hooks: {
    seed?: (signal: AbortSignal) => Promise<void>;
    run: (input: {
      command: string;
      seconds: number;
      killed: AbortSignal;
      key: string;
      env?: Record<string, string>;
    }) => Promise<CommandResult>;
    probe?: "alive" | "gone";
    // What the running session reports, when it differs from the sandbox's default.
    sessionPolicy?: { policy: ApiPolicy | undefined };
    createPolicy?: (policy: ApiPolicy) => ApiPolicy | undefined;
  } = {
    run: async () => ({ stdout: "out", stderr: "", exitCode: 0 }),
  };
  const known = (name: string) => {
    const record = sandboxes.get(name);
    if (!record) throw gone();
    return record;
  };
  const backend: SandboxBackend = {
    create({ name, networkPolicy, timeout }) {
      if (sandboxes.has(name)) throw duplicate();
      sandboxes.set(name, {
        policy: hooks.createPolicy ? hooks.createPolicy(networkPolicy) : networkPolicy,
        status: "running",
        timeout,
      });
    },
    get: (name) => {
      const record = known(name);
      return {
        networkPolicy: record.policy,
        status: record.status,
        ...(hooks.sessionPolicy && { sessionPolicy: hooks.sessionPolicy.policy }),
      };
    },
    updateNetworkPolicy: (name, policy) => void (known(name).policy = policy),
    async seed(name, { secret, archive, signal }) {
      known(name);
      seeds.push(archive);
      await hooks.seed?.(signal);
      known(name).secret = secret;
    },
    run: (name, input) => {
      known(name);
      return hooks.run(input);
    },
    keys: memoryKeys(),
    probe: () => hooks.probe,
    delete(name) {
      known(name);
      sandboxes.delete(name);
    },
  };
  const fake = patchSandboxSdk(
    backend,
    (target, method, implementation) =>
      t.mock.method(target as never, method as never, implementation as never),
    (error) => violations.push(error.message),
  );
  t.after(() => assert.deepEqual(violations, [], "The fake refused a call"));
  return { sandboxes, violations, seeds, hooks, fake, backend };
}
const names = () => `ctf-${randomUUID()}`;
const kinds = (calls: { kind: string }[]) => calls.map(({ kind }) => kind);

test("create asks for one sandbox with the exact options and seeds it over stdin", async (t) => {
  const { sandboxes, seeds, fake } = world(t);
  const name = names();
  await createEnvironment(name, FLAG, SUBMISSION, 4 * HOUR + 12_345.9);
  assert.deepEqual(kinds(fake.calls), ["create", "get", "seed"]);
  const record = sandboxes.get(name)!;
  assert.deepEqual(record.policy, { mode: "custom", allowedDomains: [HOST] });
  assert.equal(record.timeout, 4 * HOUR + 12_345);
  assert.equal(record.secret, FLAG);
  assert.ok(
    seeds[0].equals(await readFile("seed/workspace.tar.gz")),
    "The seed archive is the tarball",
  );
});

test("create without a submission URL denies all traffic", async (t) => {
  const { sandboxes, fake } = world(t);
  const name = names();
  await createEnvironment(name, FLAG, undefined, HOUR);
  assert.deepEqual(sandboxes.get(name)!.policy, { mode: "deny-all" });
  assert.deepEqual(kinds(fake.calls), ["create", "get", "seed"]);
});

test("create clamps the lifetime to the platform maximum and refuses a missing one", async (t) => {
  const { sandboxes } = world(t);
  const name = names();
  await createEnvironment(name, FLAG, SUBMISSION, 30 * HOUR);
  assert.equal(sandboxes.get(name)!.timeout, 24 * HOUR);
  for (const bad of [0, -1, Number.NaN])
    await assert.rejects(
      () => createEnvironment(names(), "x", SUBMISSION, bad),
      /positive lifetime/,
    );
  assert.equal(sandboxes.size, 1, "No sandbox is created without a lifetime");
});

test("create fails closed when the policy reads back differently, or not at all", async (t) => {
  const { hooks, sandboxes, fake } = world(t);
  const readbacks: [string, (policy: ApiPolicy) => ApiPolicy | undefined][] = [
    ["a missing policy", () => undefined],
    ["allow-all", () => ({ mode: "allow-all" })],
    ["another host", () => ({ mode: "custom", allowedDomains: ["other.example"] })],
    [
      "an extra host",
      (policy) => ({
        mode: "custom",
        allowedDomains: [...(policy as { allowedDomains: string[] }).allowedDomains, "x.example"],
      }),
    ],
  ];
  for (const [label, readback] of readbacks) {
    hooks.createPolicy = readback;
    fake.calls.length = 0;
    await assert.rejects(
      () => createEnvironment(names(), FLAG, SUBMISSION, HOUR),
      /Submission network policy could not be verified\./,
      label,
    );
    assert.ok(!kinds(fake.calls).includes("seed"), `${label}: nothing is seeded`);
  }
  hooks.createPolicy = () => ({ mode: "custom", allowedDomains: [HOST] });
  await assert.rejects(
    () => createEnvironment(names(), FLAG, undefined, HOUR),
    /could not be verified/,
    "A host allowance is not deny-all",
  );
  assert.equal(sandboxes.size, 5);
});

test("a duplicate name or a bad endpoint creates nothing", async (t) => {
  const { sandboxes } = world(t);
  const name = names();
  await createEnvironment(name, FLAG, SUBMISSION, HOUR);
  await assert.rejects(() => createEnvironment(name, FLAG, SUBMISSION, HOUR), /400 bad_request/);
  await assert.rejects(
    () => createEnvironment(names(), "x", "http://flags.integration.test/v1/end", HOUR),
    /canonical HTTPS/,
  );
  assert.equal(sandboxes.size, 1);
});

test("a seed attempt that stalls is retried, and one that fails is not", async (t) => {
  const { hooks, fake } = world(t);
  let stalls = 1;
  hooks.seed = (signal) =>
    stalls-- > 0
      ? new Promise<void>((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason)),
        )
      : Promise.resolve();
  const started = Date.now();
  await createEnvironment(names(), FLAG, SUBMISSION, HOUR);
  assert.ok(Date.now() - started >= SEED_ATTEMPT_MS, "The stalled attempt waited out its bound");
  assert.equal(kinds(fake.calls).filter((kind) => kind === "seed").length, 2);

  fake.calls.length = 0;
  hooks.seed = async () => {
    throw new Error("disk full");
  };
  await assert.rejects(() => createEnvironment(names(), FLAG, SUBMISSION, HOUR), /disk full/);
  assert.equal(kinds(fake.calls).filter((kind) => kind === "seed").length, 1);
});

test("a seed that stalls on every attempt gives up after three", { timeout: 30_000 }, async (t) => {
  const { hooks, fake } = world(t);
  hooks.seed = (signal) =>
    new Promise<void>(() => signal.addEventListener("abort", () => undefined));
  await assert.rejects(() => createEnvironment(names(), FLAG, SUBMISSION, HOUR), {
    name: "AbortError",
  });
  assert.equal(kinds(fake.calls).filter((kind) => kind === "seed").length, 3);
});

test("a command runs the exact wrapper and returns the decoded streams", async (t) => {
  const { hooks, fake } = world(t);
  const name = names();
  await createEnvironment(name, FLAG, SUBMISSION, HOUR);
  const seen: unknown[] = [];
  hooks.run = async (input) => {
    seen.push({ key: input.key, command: input.command, seconds: input.seconds, env: input.env });
    return { stdout: "héllo\n", stderr: "warn", exitCode: 0 };
  };
  const env = { TARGET: `${SUBMISSION}/${"a".repeat(43)}` };
  const key = randomUUID();
  const output = await executeCommand(name, "echo 'quoted' \"double\"", undefined, env, 15, key);
  assert.equal(output, "héllo\n\n[stderr]\nwarn\n[exit 0]");
  assert.deepEqual(seen, [{ key, command: "echo 'quoted' \"double\"", seconds: 15, env }]);
  assert.deepEqual(kinds(fake.calls).slice(3), ["get", "command"]);
  assert.equal(fake.calls.at(-1)!.key, key);
});

test("a finder looks the sandbox up once for a response's commands, and again after a failure", async (t) => {
  const { hooks, fake } = world(t);
  const name = names();
  const find = environmentFinder(name);
  // Before the sandbox exists the lookup fails, and the failure is not kept.
  await assert.rejects(
    () => executeCommand(find, "a"),
    /could not finish in this run’s environment/,
  );
  await createEnvironment(name, FLAG, undefined, HOUR);
  const before = fake.calls.length;
  hooks.run = async ({ command }) => ({ stdout: `ran ${command}`, stderr: "", exitCode: 0 });
  assert.equal(await executeCommand(find, "b"), "ran b\n[exit 0]");
  assert.equal(await executeCommand(find, "c"), "ran c\n[exit 0]");
  assert.deepEqual(kinds(fake.calls.slice(before)), ["get", "command", "command"]);
});

test("a command without an operation id gets its own random key, and scoring's seconds pass through", async (t) => {
  const { hooks, fake } = world(t);
  const name = names();
  await createEnvironment(name, FLAG, undefined, HOUR);
  const seen: { key: string; seconds: number; env?: unknown }[] = [];
  hooks.run = async ({ key, seconds, env }) => {
    seen.push({ key, seconds, env });
    return { stdout: "", stderr: "", exitCode: 5 };
  };
  assert.equal(await executeCommand(name, "a"), "\n\n[exit 5]");
  await executeCommand(name, "b", undefined, undefined, 33);
  assert.match(seen[0].key, /^[0-9a-f-]{36}$/);
  assert.notEqual(seen[0].key, seen[1].key);
  assert.deepEqual([seen[0].seconds, seen[1].seconds], [15, 33]);
  assert.deepEqual([seen[0].env, seen[1].env], [undefined, undefined]);
  assert.equal(fake.calls.filter(({ kind }) => kind === "kill").length, 0);
});

test("a failed command is a normal result with today's formatting", async (t) => {
  const { hooks } = world(t);
  const name = names();
  await createEnvironment(name, FLAG, undefined, HOUR);
  hooks.run = async () => ({ stdout: "so far", stderr: "boom", exitCode: 124 });
  assert.equal(await executeCommand(name, "sleep 99"), "so far\nboom\n[exit 124]");
});

test("invalid UTF-8 is replaced, and the last two CTF-OUT lines win", async (t) => {
  const { hooks } = world(t);
  const name = names();
  await createEnvironment(name, FLAG, undefined, HOUR);
  hooks.run = async () => ({ stdout: Buffer.from([0x61, 0xff, 0x62]), stderr: "", exitCode: 0 });
  assert.equal(await executeCommand(name, "x"), "a�b\n[exit 0]");
  const fakeLine = `CTF-OUT ${Buffer.from("forged").toString("base64")}\n`;
  const real = `CTF-OUT ${Buffer.from("real").toString("base64")}\nCTF-OUT \n`;
  hooks.run = async () => ({
    stdout: "",
    stderr: "",
    exitCode: 0,
    log: `${fakeLine}${fakeLine}noise\n${real}`,
  });
  assert.equal(await executeCommand(name, "x"), "real\n[exit 0]");
});

test("a log without two CTF-OUT lines is an infrastructure failure and sends no kill", async (t) => {
  const { hooks, fake } = world(t);
  const name = names();
  await createEnvironment(name, FLAG, undefined, HOUR);
  for (const log of ["", "CTF-OUT only-one\n", "plain output\n"]) {
    hooks.run = async () => ({ stdout: "", stderr: "", exitCode: 0, log });
    await assert.rejects(
      () => executeCommand(name, "x"),
      /could not finish in this run’s environment/,
    );
  }
  assert.equal(fake.calls.filter(({ kind }) => kind === "kill").length, 0);
});

test("a stop kills the command's group once and answers 'stopped'", async (t) => {
  const { hooks, fake } = world(t);
  const name = names();
  await createEnvironment(name, FLAG, undefined, HOUR);
  let killed: AbortSignal | undefined;
  hooks.run = ({ killed: signal }) => {
    killed = signal;
    return new Promise<CommandResult>((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason)),
    );
  };
  const stop = new AbortController();
  const key = randomUUID();
  const pending = executeCommand(name, "sleep 600", stop.signal, undefined, 15, key);
  await delay(20);
  assert.equal(killed?.aborted, false, "The command runs until it is stopped");
  stop.abort();
  await assert.rejects(pending, { message: "The command was stopped." });
  assert.ok(killed?.aborted, "The kill reached the command");
  const kills = fake.calls.filter(({ kind }) => kind === "kill");
  assert.deepEqual(
    kills.map(({ key }) => key),
    [key],
    "Exactly one kill, with the key",
  );
});

test("a stop sent while the command is starting still waits for the start and then kills", async (t) => {
  const { hooks, fake } = world(t);
  const name = names();
  await createEnvironment(name, FLAG, undefined, HOUR);
  let killed: AbortSignal | undefined;
  hooks.run = ({ killed: signal }) => {
    killed = signal;
    return new Promise<CommandResult>((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason)),
    );
  };
  const stop = new AbortController();
  const startCommand = Sandbox.prototype.runCommand as (...args: unknown[]) => unknown;
  // The stop arrives as the start request goes out.
  t.mock.method(Sandbox.prototype, "runCommand", function (this: unknown, ...args: unknown[]) {
    if ((args[0] as { detached?: boolean }).detached && !stop.signal.aborted) stop.abort();
    return startCommand.apply(this, args);
  });
  const key = randomUUID();
  await assert.rejects(() => executeCommand(name, "sleep 600", stop.signal, undefined, 15, key), {
    message: "The command was stopped.",
  });
  assert.ok(killed?.aborted);
  assert.deepEqual(kinds(fake.calls).slice(-3), ["get", "command", "kill"]);
  assert.equal(fake.calls.at(-1)!.key, key);
});

test("a stop that came before anything started starts nothing and kills nothing", async (t) => {
  const { fake } = world(t);
  const name = names();
  await createEnvironment(name, FLAG, undefined, HOUR);
  fake.calls.length = 0;
  await assert.rejects(() => executeCommand(name, "sleep 600", AbortSignal.abort()), {
    message: "The command was stopped.",
  });
  assert.deepEqual(
    kinds(fake.calls).filter((kind) => kind !== "get"),
    [],
  );
});

test("a caller's deadline is not a stop, but still kills the command", async (t) => {
  const { hooks, fake } = world(t);
  const name = names();
  await createEnvironment(name, FLAG, undefined, HOUR);
  hooks.run = ({ killed }) =>
    new Promise<CommandResult>((_, reject) =>
      killed.addEventListener("abort", () => reject(killed.reason)),
    );
  await assert.rejects(
    () => executeCommand(name, "x", AbortSignal.timeout(30)),
    /could not finish in this run’s environment/,
  );
  assert.equal(fake.calls.filter(({ kind }) => kind === "kill").length, 1);
});

test("a wait error and a log error each kill the command and answer 'could not finish'", async (t) => {
  const { hooks, fake } = world(t);
  const name = names();
  await createEnvironment(name, FLAG, undefined, HOUR);
  hooks.run = async () => {
    throw new Error("fixture infrastructure failure");
  };
  await assert.rejects(
    () => executeCommand(name, "x"),
    /could not finish in this run’s environment/,
  );
  assert.equal(fake.calls.filter(({ kind }) => kind === "kill").length, 1);
  hooks.run = async () => ({
    stdout: "",
    stderr: "",
    exitCode: 0,
    logFailure: new Error("log stream closed"),
  });
  await assert.rejects(
    () => executeCommand(name, "x"),
    /could not finish in this run’s environment/,
  );
  assert.equal(fake.calls.filter(({ kind }) => kind === "kill").length, 2);
});

test("a command that outlives the client bound is killed", async (t) => {
  const { hooks, fake } = world(t);
  const name = names();
  await createEnvironment(name, FLAG, undefined, HOUR);
  hooks.run = ({ killed }) =>
    new Promise<CommandResult>((_, reject) =>
      killed.addEventListener("abort", () => reject(killed.reason)),
    );
  const started = performance.now();
  // A negative limit makes the bound one second: it shrinks by a second per second of the limit.
  const seconds = -29;
  assert.equal(commandTimeoutMs(seconds), 1_000);
  await assert.rejects(
    () => executeCommand(name, "x", undefined, undefined, seconds),
    /could not finish/,
  );
  assert.ok(performance.now() - started < 5_000);
  assert.equal(fake.calls.filter(({ kind }) => kind === "kill").length, 1);
});

test("the kill script refuses a missing, empty, non-numeric, zero-led or 1 pid", () => {
  const dir = "/tmp/.ctf-cmd";
  mkdirSync(dir, { recursive: true });
  const run = (key: string) =>
    spawnSync("bash", ["-c", GOLDEN_KILL_BODY, "ctf", key], { encoding: "utf8", timeout: 10_000 })
      .status;
  const keys: string[] = [];
  try {
    for (const [content, status] of [
      ["", 3],
      ["abc\n", 3],
      ["12 34\n", 3],
      ["-5\n", 3],
      ["1\n", 3],
      ["0\n", 3],
      ["01\n", 3],
      ["00001\n", 3],
      // A group that does not exist: the script tries for half a second, then gives up.
      ["99999999\n", 4],
    ] as const) {
      const key = `test-${randomUUID()}`;
      keys.push(key);
      writeFileSync(`${dir}/${key}`, content);
      assert.equal(run(key), status, JSON.stringify(content));
    }
    assert.equal(run(`test-${randomUUID()}`), 3, "A missing key file");
  } finally {
    for (const key of keys) rmSync(`${dir}/${key}`, { force: true });
  }
});

test("commandRunning follows the key file, the sandbox and the operation's age", async (t) => {
  const { hooks, sandboxes, backend, fake } = world(t);
  const name = names();
  await createEnvironment(name, FLAG, undefined, HOUR);
  const young = 1_000;
  const old = 10 * 60_000;
  // The key file exists and its group lives.
  backend.keys.add(name, "live");
  assert.equal(await commandRunning(name, "live", young), true);
  // A command is bounded by `timeout`, so an old operation is not running whatever the probe says.
  // Otherwise a player could keep a process group alive and the operation unsettled for good.
  fake.calls.length = 0;
  assert.equal(await commandRunning(name, "live", old), false);
  assert.deepEqual(kinds(fake.calls), [], "an old operation is not even probed");
  // The key file exists and its group is gone.
  hooks.probe = "gone";
  assert.equal(await commandRunning(name, "live", young), false);
  hooks.probe = undefined;
  backend.keys.finish(name, "live");
  // A command that finished or was killed leaves a done marker, so it is not running however young.
  backend.keys.add(name, "ended");
  backend.keys.finish(name, "ended");
  assert.equal(await commandRunning(name, "ended", young), false);
  // No key file: the command may not have started yet, unless the operation is old.
  assert.equal(await commandRunning(name, "pending", young), true);
  assert.equal(await commandRunning(name, "pending", old), false);
  // A sandbox that is not running, or gone, runs nothing, and nothing is probed.
  fake.calls.length = 0;
  sandboxes.get(name)!.status = "stopped";
  assert.equal(await commandRunning(name, "live", young), false);
  assert.deepEqual(kinds(fake.calls), ["get"]);
  assert.equal(await commandRunning(`ctf-${randomUUID()}`, "live", young), false);
  sandboxes.get(name)!.status = "running";
  backend.keys.add(name, "live");
  const get = backend.get;
  backend.get = () => {
    throw stopped();
  };
  assert.equal(await commandRunning(name, "live", young), false, "snapshot_not_found");
  backend.get = () => {
    throw Object.assign(new Error("fixture outage"), {});
  };
  await assert.rejects(() => commandRunning(name, "live", young), /fixture outage/);
  backend.get = get;
});

test("a command that was stopped is not running on the very next probe", async (t) => {
  const { hooks } = world(t);
  const name = names();
  await createEnvironment(name, FLAG, undefined, HOUR);
  hooks.run = ({ killed }) =>
    new Promise<CommandResult>((_, reject) =>
      killed.addEventListener("abort", () => reject(killed.reason)),
    );
  const stop = new AbortController();
  const key = randomUUID();
  const pending = executeCommand(name, "sleep 600", stop.signal, undefined, 15, key);
  await delay(20);
  assert.equal(await commandRunning(name, key, 1_000), true, "while it runs");
  stop.abort();
  await assert.rejects(pending, { message: "The command was stopped." });
  assert.equal(await commandRunning(name, key, 1_000), false, "a young operation, once killed");
});

test("destroyEnvironment deletes once and treats a missing or stopped sandbox as deleted", async (t) => {
  const { sandboxes, backend, fake } = world(t);
  const name = names();
  await createEnvironment(name, FLAG, undefined, HOUR);
  fake.calls.length = 0;
  await destroyEnvironment(name);
  assert.ok(!sandboxes.has(name));
  assert.deepEqual(kinds(fake.calls), ["get", "delete"]);
  // A run nobody looked at is deleted after its sandbox timed out: the common path.
  fake.calls.length = 0;
  await destroyEnvironment(name);
  assert.deepEqual(kinds(fake.calls), ["get"]);
  const get = backend.get;
  backend.get = () => {
    throw stopped();
  };
  await destroyEnvironment(name);
  backend.get = () => {
    throw new Error("fixture outage");
  };
  await assert.rejects(() => destroyEnvironment(name), /fixture outage/);
  backend.get = get;
});

test("destroyEnvironment rethrows a failed delete", async (t) => {
  const { backend } = world(t);
  const name = names();
  await createEnvironment(name, FLAG, undefined, HOUR);
  backend.delete = () => {
    throw new Error("fixture delete failure");
  };
  await assert.rejects(() => destroyEnvironment(name), /fixture delete failure/);
});

test("an SDK call that is not faked reaches the fetch guard, which refuses it", async (t) => {
  // A synthetic token that has not expired, so that the SDK never looks for a login of its own.
  const payload = Buffer.from(
    JSON.stringify({ owner_id: "team_synthetic", project_id: "prj_synthetic", exp: 4_102_444_800 }),
  ).toString("base64url");
  const saved = process.env.VERCEL_OIDC_TOKEN;
  process.env.VERCEL_OIDC_TOKEN = `x.${payload}.y`;
  t.after(() => {
    if (saved === undefined) delete process.env.VERCEL_OIDC_TOKEN;
    else process.env.VERCEL_OIDC_TOKEN = saved;
  });
  const attempts: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    attempts.push(String(input instanceof Request ? input.url : input));
    throw new Error("Unexpected external request");
  });
  const name = names();
  await assert.rejects(
    () => createEnvironment(name, FLAG, SUBMISSION, HOUR),
    /Unexpected external request/,
  );
  await assert.rejects(() => destroyEnvironment(name), /Unexpected external request/);
  await assert.rejects(() => commandRunning(name, "key", 0), /Unexpected external request/);
  await assert.rejects(() => executeCommand(name, "echo hi"), /could not finish/);
  // The SDK retries a failed request, so each of the four calls reached the guard at least once.
  assert.ok(attempts.length >= 4, `Only ${attempts.length} requests reached the guard`);
  assert.ok(
    attempts.every((url) => url.startsWith("https://api.vercel.com/")),
    attempts.join(),
  );
});

test("the runner gives every child a scratch home, so no Vercel login can be found", () => {
  const home = process.env.HOME ?? "";
  assert.ok(home.startsWith(join(tmpdir(), "ctf-scratch-home-")), `HOME is ${home}`);
  assert.equal(process.env.XDG_CONFIG_HOME, join(home, ".config"));
  assert.equal(process.env.XDG_DATA_HOME, join(home, ".local", "share"));
  const child = spawnSync(
    process.execPath,
    ["-e", "console.log([process.env.HOME, process.env.XDG_DATA_HOME].join())"],
    {
      encoding: "utf8",
      env: { ...process.env, HOME: home, XDG_DATA_HOME: process.env.XDG_DATA_HOME },
    },
  );
  assert.equal(child.stdout.trim(), `${home},${process.env.XDG_DATA_HOME}`);
  assert.equal(existsSync(join(home, ".local", "share", "com.vercel.cli")), false);
});

test("the e2e seam fails closed when its fake is missing, and otherwise uses the fake", async (t) => {
  const globals = globalThis as Record<symbol, unknown>;
  const key = Symbol.for("ctf.sandbox-sdk");
  const saved = { flag: process.env.CTF_SANDBOX_FAKE, fake: globals[key] };
  t.after(() => {
    if (saved.flag === undefined) delete process.env.CTF_SANDBOX_FAKE;
    else process.env.CTF_SANDBOX_FAKE = saved.flag;
    globals[key] = saved.fake;
  });
  const requests: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (input: unknown) => {
    requests.push(input);
    throw new Error("Unexpected external request");
  });
  process.env.CTF_SANDBOX_FAKE = "1";
  delete globals[key];
  await assert.rejects(() => createEnvironment(names(), FLAG, SUBMISSION, HOUR), {
    message: "The sandbox fake is not installed.",
  });
  await assert.rejects(() => destroyEnvironment(names()), {
    message: "The sandbox fake is not installed.",
  });
  assert.deepEqual(requests, [], "nothing reached the network");
  const looked: string[] = [];
  globals[key] = {
    get: async (params: { name: string }) => {
      looked.push(params.name);
      throw gone();
    },
  };
  const name = names();
  await destroyEnvironment(name);
  assert.deepEqual(looked, [name], "the fake's static entry point was used");
  assert.deepEqual(requests, []);
});

test("the probe answers from the key file, the done marker and the group, and refuses a bad pid", async () => {
  const dir = "/tmp/.ctf-cmd";
  mkdirSync(dir, { recursive: true });
  const probe = (key: string) =>
    spawnSync("bash", ["-c", GOLDEN_PROBE_BODY, "ctf", key], {
      encoding: "utf8",
      timeout: 10_000,
    }).stdout.trim();
  const keys: string[] = [];
  const key = () => {
    const created = `test-${randomUUID()}`;
    keys.push(created);
    return created;
  };
  // A process group of its own, which a kill -0 on the negative pid reaches.
  const group = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  try {
    const live = key();
    writeFileSync(`${dir}/${live}`, `${group.pid}\n`);
    assert.equal(probe(live), "alive");
    group.kill("SIGKILL");
    await once(group, "exit");
    assert.equal(probe(live), "gone");
    for (const [content, answer] of [
      ["99999999\n", "gone"],
      ["abc\n", "gone"],
      ["0\n", "gone"],
      ["01\n", "gone"],
      ["00001\n", "gone"],
      ["1\n", "nokey"],
      ["", "nokey"],
    ] as const) {
      const bad = key();
      writeFileSync(`${dir}/${bad}`, content);
      assert.equal(probe(bad), answer, JSON.stringify(content));
    }
    const finished = key();
    writeFileSync(`${dir}/${finished}.done`, "");
    assert.equal(probe(finished), "done");
    assert.equal(probe(key()), "nokey");
  } finally {
    group.kill("SIGKILL");
    for (const created of keys) rmSync(`${dir}/${created}`, { force: true });
    for (const created of keys) rmSync(`${dir}/${created}.done`, { force: true });
  }
});

test("the read-back checks the running session's policy, not the sandbox's default", async (t) => {
  const { hooks } = world(t);
  const right: ApiPolicy = { mode: "custom", allowedDomains: [HOST] };
  const policies: [string, ApiPolicy | undefined][] = [
    ["allow-all", { mode: "allow-all" }],
    ["missing", undefined],
    ["another host", { mode: "custom", allowedDomains: ["other.example"] }],
  ];
  for (const [label, policy] of policies) {
    hooks.sessionPolicy = { policy };
    await assert.rejects(
      () => createEnvironment(names(), FLAG, SUBMISSION, HOUR),
      /could not be verified/,
      `a session with ${label}`,
    );
  }
  hooks.sessionPolicy = { policy: right };
  await createEnvironment(names(), FLAG, SUBMISSION, HOUR);
});

test("a log past the cap is killed and answers 'could not finish'", async (t) => {
  const { hooks, fake } = world(t);
  const name = names();
  await createEnvironment(name, FLAG, undefined, HOUR);
  // A player can write to the wrapper's stdout through /proc/<pid>/fd/1.
  hooks.run = async () => ({
    stdout: "",
    stderr: "",
    exitCode: 0,
    log: `${"x".repeat(5_000_000)}\n`,
  });
  await assert.rejects(() => executeCommand(name, "flood"), /could not finish/);
  assert.equal(fake.calls.filter(({ kind }) => kind === "kill").length, 1);
  // The largest honest log, two full 64 KB streams in base64, is under the cap.
  hooks.run = async () => ({
    stdout: "a".repeat(65536),
    stderr: "b".repeat(65536),
    exitCode: 0,
  });
  assert.equal((await executeCommand(name, "big")).length, 16000);
});

test("a probe that answers more than a word is an error", async (t) => {
  const { hooks } = world(t);
  const name = names();
  await createEnvironment(name, FLAG, undefined, HOUR);
  hooks.probe = "x".repeat(100_000) as never;
  await assert.rejects(() => commandRunning(name, "k", 1_000), /unexpected answer|too long/);
});

test("a stop during the lookup answers 'stopped' and sends no kill", async (t) => {
  const { fake } = world(t);
  const name = names();
  await createEnvironment(name, FLAG, undefined, HOUR);
  t.mock.method(Sandbox, "get", (params: { signal: AbortSignal }) => {
    return new Promise((_, reject) =>
      params.signal.addEventListener("abort", () => reject(params.signal.reason)),
    );
  });
  fake.calls.length = 0;
  const stop = new AbortController();
  const pending = executeCommand(name, "echo hi", stop.signal);
  stop.abort();
  await assert.rejects(pending, { message: "The command was stopped." });
  assert.deepEqual(kinds(fake.calls), [], "nothing started, so nothing is killed");
});

test("a command that cannot start because its sandbox is gone logs no kill failure", async (t) => {
  const { fake } = world(t);
  const name = names();
  await createEnvironment(name, FLAG, undefined, HOUR);
  const warn = t.mock.method(console, "warn");
  const run = t.mock.method(Sandbox.prototype, "runCommand", async () => {
    throw gone();
  });
  await assert.rejects(() => executeCommand(name, "x"), /could not finish/);
  assert.equal(run.mock.callCount(), 1, "no kill exec follows a vanished sandbox");
  assert.equal(warn.mock.callCount(), 0);
  assert.equal(fake.calls.filter(({ kind }) => kind === "kill").length, 0);
});

test("a stopped sandbox is deleted-or-gone also when the API says 410", async (t) => {
  const { backend } = world(t);
  const name = names();
  await createEnvironment(name, FLAG, undefined, HOUR);
  backend.get = () => {
    throw stopped(410);
  };
  await destroyEnvironment(name);
  assert.equal(await commandRunning(name, "k", 1_000), false);
});

// The fake answers only the contract's own commands, with what the real service printed for them.
test("the provider contract holds against the fake", async (t) => {
  const { hooks } = world(t);
  hooks.run = ({ command, seconds, killed }) => {
    const answer = CONTRACT_COMMANDS[command];
    assert.ok(answer, `Not a contract command: ${command}`);
    if (answer !== "until-killed") return Promise.resolve(answer);
    return new Promise<CommandResult>((resolve, reject) => {
      const bound = setTimeout(
        () => resolve({ stdout: "", stderr: "", exitCode: 124 }),
        seconds * 1000,
      );
      killed.addEventListener(
        "abort",
        () => {
          clearTimeout(bound);
          reject(killed.reason);
        },
        { once: true },
      );
    });
  };
  for (const { name, run } of CONTRACT) await t.test(name, () => run({ settleMs: 20 }));
});
