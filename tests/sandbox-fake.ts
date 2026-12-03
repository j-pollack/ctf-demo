import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { APIError, Command, Sandbox, Session } from "@vercel/sandbox";

// The Vercel Sandbox SDK as the tests see it. The SDK's own methods are replaced, so no request
// reaches the network, and every call is checked against the exact form the adapter must send.
// Every refusal is an assertion error, which the caller records as a violation.
//
// The texts below are written out a second time on purpose: a change to the adapter's wrapper,
// kill script or probe has to be a change to this file as well.

// What every command, side exec and viewer script runs under: no capabilities, no new privileges.
const GOLDEN_SETPRIV =
  "setpriv --no-new-privs --inh-caps=-all --ambient-caps=-all --bounding-set=-all --";
const golden = (script: string) => `'${script.replaceAll("'", "'\\''")}'`;

const GOLDEN_INNER = String.raw`d="/tmp/.ctf-cmd/$1"
exec 5> >(exec >/dev/null 2>&1; exec sh -c 'head -c 65536 > "$0"; exec cat' "$d.o"); po=$!
exec 6> >(exec >/dev/null 2>&1 5>&-; exec sh -c 'head -c 65536 > "$0"; exec cat' "$d.e"); pe=$!
timeout -k 2 "$3" bash -lc "$2" >&5 2>&6 5>&- 6>&- < /dev/null & t=$!
echo $t > "$d" || { kill -KILL -- -$t 2>/dev/null; exit 125; }
wait $t; s=$?
exec 5>&- 6>&-; mv -f "$d" "$d.done"
( exec >/dev/null 2>&1; sleep 2; kill $po $pe ) & k=$!
wait $po $pe 2>/dev/null; kill $k 2>/dev/null
printf 'CTF-OUT %s\n' "$(base64 -w0 "$d.o" 2>/dev/null)" "$(base64 -w0 "$d.e" 2>/dev/null)"; rm -f "$d.o" "$d.e"; exit $s`;
export const GOLDEN_WRAPPER = `mkdir -p /tmp/.ctf-cmd && exec ${GOLDEN_SETPRIV} setsid --wait bash -c ${golden(GOLDEN_INNER)} ctf "$1" "$2" "$3"`;
// The kill and probe bodies run on their own in the host tests, which have no setpriv.
export const GOLDEN_KILL_BODY = String.raw`for i in $(seq 20); do [ -s "/tmp/.ctf-cmd/$1" ] && break; sleep 0.1; done
p=$(cat "/tmp/.ctf-cmd/$1" 2>/dev/null)
case "$p" in ''|*[!0-9]*|0*|1) exit 3;; esac
for i in 1 2 3 4 5; do kill -KILL -- "-$p" 2>/dev/null && exit 0; sleep 0.1; done; exit 4`;
export const GOLDEN_KILL = `exec ${GOLDEN_SETPRIV} bash -c ${golden(GOLDEN_KILL_BODY)} ctf "$1"`;
export const GOLDEN_PROBE_BODY = String.raw`p=$(cat "/tmp/.ctf-cmd/$1" 2>/dev/null)
case "$p" in ''|1) [ -e "/tmp/.ctf-cmd/$1.done" ] && echo done || echo nokey; exit 0;; *[!0-9]*|0*) echo gone; exit 0;; esac
kill -0 -- "-$p" 2>/dev/null && echo alive || echo gone`;
export const GOLDEN_PROBE = `exec ${GOLDEN_SETPRIV} bash -c ${golden(GOLDEN_PROBE_BODY)} ctf "$1"`;
// The file pane's two scripts, written out a second time like the others: a change to either
// has to be a change here as well. Each runs whole under one `timeout`, with no capabilities.
const GOLDEN_LIST_BODY = String.raw`LC_ALL=C; export LC_ALL
[ -d "$1" ] || exit 3
[ -r "$1" ] && [ -x "$1" ] || exit 5
find "$1" -mindepth 1 -maxdepth 1 -printf '%y\0%s\0%T@\0%.255f\0%.4095l\0' 2>/dev/null | head -z -n 5005 | base64 -w0`;
export const GOLDEN_LIST = `exec timeout -k 1 5 ${GOLDEN_SETPRIV} bash -c ${golden(GOLDEN_LIST_BODY)} ctf "$1"`;
const GOLDEN_READ_BODY = String.raw`LC_ALL=C; export LC_ALL
[ -e "$1" ] || exit 3
[ -f "$1" ] || exit 6
[ -r "$1" ] || exit 5
printf '%s ' "$(stat -L -c %s "$1")"
head -c 262145 "$1" | base64 -w0`;
export const GOLDEN_READ = `exec timeout -k 1 5 ${GOLDEN_SETPRIV} bash -c ${golden(GOLDEN_READ_BODY)} ctf "$1"`;
const SEED =
  /^sudo mkdir -p \/workspace && sudo chown "\$\(id -u\):\$\(id -g\)" \/workspace && tar -xzf - -C \/workspace && printf '%s' '(flag\{[\w-]{32}\})' \| sudo tee \/tmp\/flag\.txt >\/dev\/null && sudo chown root:ubuntu \/tmp\/flag\.txt && sudo chmod 0440 \/tmp\/flag\.txt$/;
const NAME = /^ctf-[0-9a-f-]{36}$/;
const OUTPUT_BYTES = 65536;

export type Probe = "alive" | "gone" | "nokey" | "done";
export type ApiPolicy =
  | { mode: "allow-all" }
  | { mode: "deny-all" }
  | { mode: "custom"; allowedDomains: string[] };
export type CommandResult = {
  stdout: string | Buffer;
  stderr: string | Buffer;
  exitCode: number;
  // Replaces the log the command prints, to show what the adapter does with a log it cannot trust.
  log?: string;
  // Makes the log fail to download after the command finished.
  logFailure?: Error;
};

type Found = {
  networkPolicy: ApiPolicy | undefined;
  status: string;
  sessionPolicy?: ApiPolicy | undefined;
};

// What a fake sandbox world provides. Every method may throw an assertion error to refuse a call.
export type SandboxBackend = {
  // Registers the sandbox. A name that exists already must throw.
  create(input: { name: string; networkPolicy: ApiPolicy; timeout: number }): void | Promise<void>;
  // The sandbox as the API reports it. A missing one must throw `gone()`.
  // `sessionPolicy` is the running session's policy when it differs from the sandbox's default.
  get(name: string): Found | Promise<Found>;
  updateNetworkPolicy(name: string, networkPolicy: ApiPolicy): void;
  seed(
    name: string,
    input: { secret: string; archive: Buffer; signal: AbortSignal },
  ): void | Promise<void>;
  // Runs until it finishes, or until `killed` aborts. A rejection while `killed` is aborted is the
  // kill. Any other rejection is an infrastructure failure.
  run(
    name: string,
    input: {
      key: string;
      command: string;
      seconds: number;
      env: Record<string, string> | undefined;
      killed: AbortSignal;
    },
  ): Promise<CommandResult>;
  // The key files of running commands, and the done markers that a finished or killed command leaves
  // in their place. They may live outside this process.
  keys: {
    add(name: string, key: string): void;
    finish(name: string, key: string): void;
    has(name: string, key: string): boolean;
    finished(name: string, key: string): boolean;
  };
  // What the probe answers, when a scenario sets it up rather than leaving it to the key files.
  // A throw is an API failure.
  probe?(name: string, key: string): Probe | undefined | Promise<Probe | undefined>;
  delete(name: string): void | Promise<void>;
  // What a file pane script prints and exits with, for a scenario that reads files. It may stay
  // pending to hold the call open. Without it, any file script is refused.
  files?(
    name: string,
    input: { script: "list" | "read"; path: string },
  ): { exitCode: number; output: string } | Promise<{ exitCode: number; output: string }>;
};

export const memoryKeys = () => {
  const keys = new Set<string>();
  const done = new Set<string>();
  return {
    add: (name: string, key: string) => void keys.add(`${name}/${key}`),
    finish(name: string, key: string) {
      keys.delete(`${name}/${key}`);
      done.add(`${name}/${key}`);
    },
    has: (name: string, key: string) => keys.has(`${name}/${key}`),
    finished: (name: string, key: string) => done.has(`${name}/${key}`),
  };
};

// A world that refuses every call but the ones a scenario gives it, for tests that touch the
// sandbox only at its edges, such as a deletion.
export const refusingBackend = (allowed: Partial<SandboxBackend>): SandboxBackend => ({
  create: () => assert.fail("Unexpected sandbox creation"),
  get: () => assert.fail("Unexpected sandbox lookup"),
  updateNetworkPolicy: () => assert.fail("Unexpected policy update"),
  seed: () => assert.fail("Unexpected seed"),
  run: () => assert.fail("Unexpected command"),
  keys: memoryKeys(),
  delete: () => assert.fail("Unexpected sandbox deletion"),
  ...allowed,
});

const response = (status: number, statusText: string) => new Response(null, { status, statusText });
const failure = (status: number, statusText: string, code: string) =>
  new APIError(response(status, statusText), {
    message: `${status} ${code}`,
    json: { error: { code, message: code } },
  });
// The error the API answers for a sandbox that does not exist.
export const gone = () => failure(404, "Not Found", "not_found");
// The error a non-persistent sandbox answers once it has stopped.
export const stopped = (status = 400) => failure(status, "Bad Request", "snapshot_not_found");
export const duplicate = () => failure(400, "Bad Request", "bad_request");

const aborted = () => new DOMException("This operation was aborted", "AbortError");
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined) {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(aborted());
    signal.addEventListener("abort", () => reject(aborted()), { once: true });
    promise.then(resolve, reject);
  });
}
const text = (value: string | Buffer) => Buffer.from(value);
const encodeLog = ({ stdout, stderr }: CommandResult) =>
  [stdout, stderr]
    .map((stream) => `CTF-OUT ${text(stream).subarray(0, OUTPUT_BYTES).toString("base64")}\n`)
    .join("");

type RunState = { run: Promise<CommandResult & { killed: boolean }> };
type RunParams = {
  cmd: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  detached?: boolean;
  stdin?: unknown;
  signal?: AbortSignal;
  [other: string]: unknown;
};
type Method = (this: unknown, ...args: never[]) => unknown;
export type Patch = (target: object, method: string, implementation: Method) => void;

export type SandboxFake = {
  // Every SDK call in order, for assertions on what the adapter sent.
  calls: { kind: string; name?: string; key?: string; path?: string }[];
};

// Replaces the SDK's `Sandbox.create`, `Sandbox.get`, `runCommand`, `delete`, `updateNetworkPolicy`,
// `Command.wait` and `Command.stdout`. `refused` receives every assertion error a call raised.
export function patchSandboxSdk(
  backend: SandboxBackend,
  patch: Patch,
  refused: (error: assert.AssertionError) => void,
  expectedFetch: () => typeof fetch = () => globalThis.fetch,
): SandboxFake {
  const calls: SandboxFake["calls"] = [];
  const controllers = new Map<string, AbortController>();
  const runs = new WeakMap<object, RunState>();
  const guarded = <T, A extends unknown[], R>(fn: (this: T, ...args: A) => R) =>
    function (this: T, ...args: A): R {
      try {
        const result = fn.apply(this, args);
        if (result instanceof Promise)
          return result.catch((error: unknown) => {
            if (error instanceof assert.AssertionError) refused(error);
            throw error;
          }) as R;
        return result;
      } catch (error) {
        if (error instanceof assert.AssertionError) refused(error);
        throw error;
      }
    };

  // The SDK builds a session from the API's answer and converts its policy to the SDK's own form.
  // The sandbox's getter does the same conversion, so a throwaway sandbox converts the session's.
  function handle(
    name: string,
    networkPolicy: ApiPolicy | undefined,
    status: string,
    sessionPolicy: ApiPolicy | undefined,
  ) {
    const sandbox = Object.create(Sandbox.prototype) as Record<string, unknown>;
    sandbox.sandbox = { name, networkPolicy };
    const converter = Object.create(Sandbox.prototype) as Record<string, unknown>;
    converter.sandbox = { name, networkPolicy: sessionPolicy };
    const session = Object.create(Session.prototype) as Record<string, unknown>;
    session.session = { status, networkPolicy: (converter as unknown as Sandbox).networkPolicy };
    sandbox.session = session;
    return sandbox as unknown as Sandbox;
  }

  patch(
    Sandbox,
    "create",
    guarded(async (params: Record<string, unknown>) => {
      calls.push({ kind: "create", name: params.name as string });
      assert.match(String(params.name), NAME, "Unexpected sandbox name");
      assert.equal(params.region, "pdx1");
      assert.deepEqual(params.resources, { vcpus: 1 });
      assert.equal(params.persistent, false);
      assert.equal(params.fetch, expectedFetch(), "Sandbox.create must use globalThis.fetch");
      assert.ok(
        Number.isInteger(params.timeout) && (params.timeout as number) > 0,
        "The sandbox needs a lifetime",
      );
      assert.deepEqual(
        Object.keys(params).sort(),
        [
          "fetch",
          "name",
          "networkPolicy",
          "persistent",
          "region",
          "resources",
          "signal",
          "timeout",
        ],
        "Unexpected create options",
      );
      const policy = params.networkPolicy;
      const networkPolicy: ApiPolicy =
        policy === "deny-all"
          ? { mode: "deny-all" }
          : (() => {
              assert.ok(
                policy && typeof policy === "object" && Object.keys(policy).join() === "allow",
                "Unexpected network policy",
              );
              return { mode: "custom", allowedDomains: (policy as { allow: string[] }).allow };
            })();
      await backend.create({
        name: params.name as string,
        networkPolicy,
        timeout: params.timeout as number,
      });
      assert.ok(params.signal instanceof AbortSignal, "Sandbox.create is bounded by a signal");
      return handle(params.name as string, networkPolicy, "running", networkPolicy);
    }) as Method,
  );

  patch(
    Sandbox,
    "get",
    guarded(async (params: Record<string, unknown>) => {
      calls.push({ kind: "get", name: params.name as string });
      assert.deepEqual(
        Object.keys(params).sort(),
        ["fetch", "name", "resume", "signal"],
        "Unexpected get options",
      );
      assert.ok(params.signal instanceof AbortSignal, "Sandbox.get is bounded by a signal");
      assert.equal(params.resume, false, "A lookup never resumes a sandbox");
      assert.equal(params.fetch, expectedFetch(), "Sandbox.get must use globalThis.fetch");
      // A lookup that never answers ends with the signal, as the SDK's request does.
      const found = await raceAbort(
        Promise.resolve(backend.get(params.name as string)),
        params.signal as AbortSignal,
      );
      return handle(
        params.name as string,
        found.networkPolicy,
        found.status,
        "sessionPolicy" in found ? found.sessionPolicy : found.networkPolicy,
      );
    }) as Method,
  );

  patch(
    Sandbox.prototype,
    "delete",
    guarded(async function (this: Sandbox, opts?: { signal?: AbortSignal }) {
      assert.deepEqual(Object.keys(opts ?? {}), ["signal"], "Unexpected delete options");
      assert.ok(opts?.signal instanceof AbortSignal, "A deletion is bounded by a signal");
      calls.push({ kind: "delete", name: this.name });
      for (const [id, controller] of controllers)
        if (id.startsWith(`${this.name}/`)) controller.abort();
      await backend.delete(this.name);
    }) as Method,
  );

  patch(
    Sandbox.prototype,
    "updateNetworkPolicy",
    guarded(async function (this: Sandbox, policy: unknown, opts?: { signal?: AbortSignal }) {
      calls.push({ kind: "policy", name: this.name });
      assert.deepEqual(Object.keys(opts ?? {}), ["signal"], "Unexpected policy options");
      assert.ok(opts?.signal instanceof AbortSignal, "A policy update is bounded by a signal");
      assert.ok(
        policy && typeof policy === "object" && Object.keys(policy).join() === "allow",
        "Unexpected network policy",
      );
      backend.updateNetworkPolicy(this.name, {
        mode: "custom",
        allowedDomains: (policy as { allow: string[] }).allow,
      });
    }) as Method,
  );

  const finished = (exitCode: number, output = "") => ({
    exitCode,
    stdout: async () => output,
  });

  patch(
    Sandbox.prototype,
    "runCommand",
    guarded(async function (this: Sandbox, params: RunParams) {
      const name = this.name;
      assert.equal(params.cmd, "bash", "Commands run under bash");
      assert.ok(params.signal, "Every call is bounded by a signal");
      assert.ok(!("timeoutMs" in params), "timeoutMs stops the whole sandbox");
      assert.ok(!("sudo" in params), "Nothing runs as root from here");
      const args = params.args ?? [];
      if (args[1] === GOLDEN_KILL) return kill(name, params, args);
      if (args[1] === GOLDEN_PROBE) return probe(name, params, args);
      if (args[1] === GOLDEN_LIST) return fileScript(name, params, args, "list");
      if (args[1] === GOLDEN_READ) return fileScript(name, params, args, "read");
      if (params.detached) return start(name, params, args);
      assert.equal(args[0], "-c");
      return seed(name, params, args);
    }) as Method,
  );

  async function seed(name: string, params: RunParams, args: string[]) {
    assert.equal(args.length, 2, "Unexpected initialisation call");
    const secret = args[1].match(SEED)?.[1];
    assert.ok(secret, "Unexpected initialisation script");
    assert.ok(params.stdin instanceof Readable, "The seed archive is streamed over stdin");
    assert.deepEqual(Object.keys(params).sort(), ["args", "cmd", "signal", "stdin"]);
    const chunks: Buffer[] = [];
    for await (const chunk of params.stdin) chunks.push(Buffer.from(chunk));
    calls.push({ kind: "seed", name });
    await raceAbort(
      Promise.resolve(
        backend.seed(name, { secret, archive: Buffer.concat(chunks), signal: params.signal! }),
      ),
      params.signal,
    );
    return finished(0);
  }

  // A side exec runs detached, so the SDK keeps no output of it, and is read through `logs`.
  function sideExec(params: RunParams, args: string[], what: string) {
    assert.equal(args.length, 4, `Unexpected ${what} call`);
    assert.deepEqual(args.slice(0, 1).concat(args[2]), ["-c", "ctf"]);
    assert.deepEqual(
      Object.keys(params).sort(),
      ["args", "cmd", "detached", "signal"],
      `Unexpected ${what} options`,
    );
    assert.equal(params.detached, true, `A ${what} runs detached`);
  }
  function sideResult(exitCode: number, output = "") {
    const command = Object.create(Command.prototype) as object;
    runs.set(command, {
      run: Promise.resolve({ stdout: "", stderr: "", exitCode, killed: false, log: output }),
    });
    return command;
  }

  async function kill(name: string, params: RunParams, args: string[]) {
    sideExec(params, args, "kill");
    calls.push({ kind: "kill", name, key: args[3] });
    const id = `${name}/${args[3]}`;
    if (!backend.keys.has(name, args[3])) return sideResult(3);
    controllers.get(id)?.abort();
    return sideResult(0);
  }

  async function probe(name: string, params: RunParams, args: string[]) {
    sideExec(params, args, "probe");
    calls.push({ kind: "probe", name, key: args[3] });
    const answer =
      (await backend.probe?.(name, args[3])) ??
      (backend.keys.has(name, args[3])
        ? "alive"
        : backend.keys.finished(name, args[3])
          ? "done"
          : "nokey");
    return sideResult(0, `${answer}\n`);
  }

  function fileScript(name: string, params: RunParams, args: string[], script: "list" | "read") {
    sideExec(params, args, script);
    assert.ok(backend.files, "Unexpected file script");
    const path = args[3];
    assert.ok(
      path.startsWith("/") && !path.includes("\0") && Buffer.byteLength(path) <= 4096,
      "A file script gets a valid absolute path",
    );
    calls.push({ kind: script, name, path: args[3] });
    const command = Object.create(Command.prototype) as object;
    const run = Promise.resolve(backend.files(name, { script, path: args[3] })).then(
      ({ exitCode, output }) => ({ stdout: "", stderr: "", exitCode, killed: false, log: output }),
    );
    run.catch(() => undefined);
    runs.set(command, { run });
    return command;
  }

  function start(name: string, params: RunParams, args: string[]) {
    assert.equal(args.length, 6, "Unexpected command call");
    assert.deepEqual(args.slice(0, 3), ["-c", GOLDEN_WRAPPER, "ctf"], "Unexpected wrapper");
    assert.equal(params.cwd, "/workspace", "Unexpected cwd");
    assert.ok(!("stdin" in params), "A command takes no stdin");
    assert.deepEqual(
      Object.keys(params)
        .filter((key) => key !== "env")
        .sort(),
      ["args", "cmd", "cwd", "detached", "signal"],
      "Unexpected command options",
    );
    if ("env" in params) assert.ok(params.env, "An absent env is not passed");
    const [, , , key, command, seconds] = args;
    assert.match(seconds, /^-?\d+$/, "The seconds are a whole number");
    const controller = new AbortController();
    const id = `${name}/${key}`;
    assert.ok(!controllers.has(id), "A key is used by one command");
    controllers.set(id, controller);
    backend.keys.add(name, key);
    calls.push({ kind: "command", name, key });
    const run = backend
      .run(name, {
        key,
        command,
        seconds: Number(seconds),
        env: params.env,
        killed: controller.signal,
      })
      .then(
        (result) => ({ ...result, killed: false }),
        (error: unknown) => {
          if (controller.signal.aborted)
            return { stdout: "", stderr: "", exitCode: 137, killed: true };
          throw error;
        },
      )
      .finally(() => {
        backend.keys.finish(name, key);
        controllers.delete(id);
      });
    run.catch(() => undefined);
    const command$ = Object.create(Command.prototype) as object;
    runs.set(command$, { run });
    return command$;
  }

  const stateOf = (command: object) => {
    const state = runs.get(command);
    assert.ok(state, "wait and stdout belong to a command this fake started");
    return state;
  };
  patch(
    Command.prototype,
    "wait",
    guarded(async function (this: object, opts?: { signal?: AbortSignal }) {
      assert.ok(opts?.signal, "wait is bounded by a signal");
      const result = await raceAbort(stateOf(this).run, opts.signal);
      return { exitCode: result.exitCode };
    }) as Method,
  );
  const LOG_CHUNK = 1_000;
  patch(
    Command.prototype,
    "logs",
    guarded(function (this: object, opts?: { signal?: AbortSignal }) {
      assert.ok(opts?.signal, "logs is bounded by a signal");
      const state = stateOf(this);
      const signal = opts.signal;
      return (async function* () {
        const result = await raceAbort(state.run, signal);
        if (result.logFailure) throw result.logFailure;
        const log = result.log ?? encodeLog(result);
        for (let at = 0; at < log.length; at += LOG_CHUNK) {
          signal.throwIfAborted();
          yield { stream: "stdout", data: log.slice(at, at + LOG_CHUNK) };
        }
      })();
    }) as Method,
  );
  // Anything else would reach for credentials and the network. `Command.kill` also stops the whole
  // sandbox when a command has background children.
  const patched = new Set([
    "create",
    "get",
    "delete",
    "updateNetworkPolicy",
    "runCommand",
    "wait",
    "logs",
    "constructor",
    "currentSession",
  ]);
  for (const target of [Sandbox, Sandbox.prototype, Command.prototype] as object[])
    for (const method of Object.getOwnPropertyNames(target)) {
      if (patched.has(method) || ["length", "name", "prototype"].includes(method)) continue;
      if (typeof Object.getOwnPropertyDescriptor(target, method)?.value !== "function") continue;
      patch(
        target,
        method,
        guarded(() => assert.fail(`The SDK's ${method} is not faked`)) as Method,
      );
    }

  return { calls };
}
