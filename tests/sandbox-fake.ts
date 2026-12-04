import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { APIError, Command, Sandbox, Session } from "@vercel/sandbox";

// The Vercel Sandbox SDK as the tests see it. The SDK's own methods are replaced, so no request
// reaches the network, and every call is checked against the exact form the adapter must send.
// Every refusal is an assertion error, which the caller records as a violation.
//
// The texts below are written out a second time on purpose: a change to the adapter's wrapper,
// kill script or probe has to be a change to this file as well.

// What every command, side exec and viewer script runs under: no capabilities, no new privileges.
// The programs that run before the drop are absolute paths, so a planted one on the agent's PATH
// never runs with a capability.
const GOLDEN_SETPRIV =
  "/bin/setpriv --no-new-privs --inh-caps=-all --ambient-caps=-all --bounding-set=-all --";
const golden = (script: string) => `'${script.replaceAll("'", "'\\''")}'`;

const GOLDEN_INNER = String.raw`mkdir -p /tmp/.ctf-cmd
d="/tmp/.ctf-cmd/$1"
exec 5> >(exec >/dev/null 2>&1; exec sh -c 'head -c 65536 > "$0"; exec cat' "$d.o"); po=$!
exec 6> >(exec >/dev/null 2>&1 5>&-; exec sh -c 'head -c 65536 > "$0"; exec cat' "$d.e"); pe=$!
timeout -k 2 "$3" bash -lc "$2" >&5 2>&6 5>&- 6>&- < /dev/null & t=$!
echo $t > "$d" || { kill -KILL -- -$t 2>/dev/null; exit 125; }
wait $t; s=$?
exec 5>&- 6>&-; mv -f "$d" "$d.done"
( exec >/dev/null 2>&1; sleep 2; kill $po $pe ) & k=$!
wait $po $pe 2>/dev/null; kill $k 2>/dev/null
printf 'CTF-OUT %s\n' "$(base64 -w0 "$d.o" 2>/dev/null)" "$(base64 -w0 "$d.e" 2>/dev/null)"; rm -f "$d.o" "$d.e"; exit $s`;
export const GOLDEN_WRAPPER = `exec ${GOLDEN_SETPRIV} setsid --wait bash -c ${golden(GOLDEN_INNER)} ctf "$1" "$2" "$3"`;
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
find -H "$1" -mindepth 1 -maxdepth 1 -printf '%y\0%s\0%T@\0%.255f\0%.4095l\0%Y\0' 2>/dev/null | head -z -n 6006 | base64 -w0`;
export const GOLDEN_LIST = `exec /usr/bin/timeout -k 1 5 ${GOLDEN_SETPRIV} bash -c ${golden(GOLDEN_LIST_BODY)} ctf "$1"`;
const GOLDEN_READ_BODY = String.raw`LC_ALL=C; export LC_ALL
[ -e "$1" ] || exit 3
[ -f "$1" ] || exit 6
[ -r "$1" ] || exit 5
printf '%s ' "$(stat -L -c %s "$1")"
head -c 262145 "$1" | base64 -w0`;
export const GOLDEN_READ = `exec /usr/bin/timeout -k 1 5 ${GOLDEN_SETPRIV} bash -c ${golden(GOLDEN_READ_BODY)} ctf "$1"`;
// The change scripts, written out a second time like the others. Each takes its arguments as
// "$@", reads the new bytes from stdin for a save or create, and runs under one `timeout`.
const GOLDEN_CHANGE_PRELUDE = String.raw`LC_ALL=C; export LC_ALL
fail() { case "$1" in *': Permission denied'|*': Operation not permitted'|*': Read-only file system') exit 5;; *': No such file or directory'|*': Not a directory') exit 3;; *': Directory not empty') exit 7;; esac; exit 1; }
exists() { [ -e "$1" ] || [ -L "$1" ]; }
`;
const goldenChange = (body: string) =>
  `exec /usr/bin/timeout -k 1 8 ${GOLDEN_SETPRIV} bash -c ${golden(GOLDEN_CHANGE_PRELUDE + body)} ctf "$@"`;
export const GOLDEN_SAVE = goldenChange(String.raw`IFS= read -r -d '' t < <(readlink -fz -- "$1")
[ -e "$t" ] || exit 3
[ -f "$t" ] || exit 6
IFS= read -r -d '' d < <(dirname -z -- "$t")
tmp=$(mktemp -- "$d/.ctf-save.XXXXXX" 2>&1) || fail "$tmp"
trap 'rm -f -- "$tmp"' EXIT
cat > "$tmp" || exit 1
[ "$(sha256sum < "$tmp")" = "$3  -" ] || exit 8
chmod --reference="$t" -- "$tmp" || exit 1
[ "$(sha256sum < "$t")" = "$2  -" ] || exit 4
e=$(mv -T -- "$tmp" "$t" 2>&1) || fail "$e"`);
export const GOLDEN_CREATE = goldenChange(String.raw`exists "$1" && exit 4
IFS= read -r -d '' d < <(dirname -z -- "$1")
[ -d "$d" ] || exit 3
tmp=$(mktemp -- "$d/.ctf-create.XXXXXX" 2>&1) || fail "$tmp"
trap 'rm -f -- "$tmp"' EXIT
cat > "$tmp" || exit 1
[ "$(sha256sum < "$tmp")" = "$2  -" ] || exit 8
chmod 644 -- "$tmp" || exit 1
e=$(mv -T -n -- "$tmp" "$1" 2>&1) || fail "$e"
[ ! -e "$tmp" ] || exit 4`);
export const GOLDEN_DELETE = goldenChange(String.raw`exists "$1" || exit 3
if [ -d "$1" ] && [ ! -L "$1" ]; then e=$(rmdir -- "$1" 2>&1); else e=$(rm -- "$1" 2>&1); fi || fail "$e"`);
export const GOLDEN_RENAME = goldenChange(String.raw`exists "$1" || exit 3
exists "$2" && exit 4
case "$2/" in "$1"/*) exit 6;; esac
IFS= read -r -d '' d < <(dirname -z -- "$2")
[ -d "$d" ] || exit 3
[ "$(stat -c %d -- "$1")" = "$(stat -c %d -- "$d")" ] || exit 6
e=$(mv -T -n -- "$1" "$2" 2>&1) || fail "$e"
! exists "$1" || exit 4`);
export const GOLDEN_MKDIR = goldenChange(String.raw`exists "$1" && exit 4
e=$(mkdir -- "$1" 2>&1) || fail "$e"`);
// What the fake checks of each file script's call: how many arguments it takes, whether bytes come
// over stdin (the last argument is then their sha256), and what each argument after the path is.
type FileDef = {
  name: FileScript;
  golden: string;
  args: number;
  change: boolean;
  stdin?: true;
  checks?: ("sha" | "path")[];
};
const FILE_SCRIPTS: FileDef[] = [
  { name: "list", golden: GOLDEN_LIST, args: 1, change: false },
  { name: "read", golden: GOLDEN_READ, args: 1, change: false },
  { name: "save", golden: GOLDEN_SAVE, args: 3, change: true, stdin: true, checks: ["sha", "sha"] },
  { name: "create", golden: GOLDEN_CREATE, args: 2, change: true, stdin: true, checks: ["sha"] },
  { name: "delete", golden: GOLDEN_DELETE, args: 1, change: true },
  { name: "rename", golden: GOLDEN_RENAME, args: 2, change: true, checks: ["path"] },
  { name: "mkdir", golden: GOLDEN_MKDIR, args: 1, change: true },
];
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
  // What a file pane script prints and exits with, for a scenario that reads or changes files. It
  // may stay pending to hold the call open. Without it, any file script is refused. `args` are all
  // the script's arguments, `path` the first, and `stdin` the bytes a save or create sent, already
  // checked against the sha256 argument.
  files?(name: string, input: FileCall): FileAnswer | Promise<FileAnswer>;
};
export type FileScript = "list" | "read" | "save" | "create" | "delete" | "rename" | "mkdir";
export type FileCall = { script: FileScript; path: string; args: string[]; stdin?: Buffer };
export type FileAnswer = { exitCode: number; output: string };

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

const DELETED = new Error("The sandbox was deleted.");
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
  calls: { kind: string; name?: string; key?: string; path?: string; args?: string[] }[];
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
      // Its commands die with the VM: the real service then fails their wait, as a smoke run showed.
      for (const [id, controller] of controllers)
        if (id.startsWith(`${this.name}/`)) controller.abort(DELETED);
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
      // Only the seed is not detached. It runs before any agent command and keeps sudo, so it alone
      // resolves bash by PATH.
      assert.equal(params.cmd, params.detached ? "/bin/bash" : "bash", "Commands run under bash");
      assert.ok(params.signal, "Every call is bounded by a signal");
      assert.ok(!("timeoutMs" in params), "timeoutMs stops the whole sandbox");
      assert.ok(!("sudo" in params), "Nothing runs as root from here");
      // A detached call runs a script before the drop, where bash must read no startup file: the
      // agent can write its home. Past that check the call is read as `-c SCRIPT ctf ...`.
      if (params.detached)
        assert.deepEqual(
          params.args?.slice(0, 2),
          ["--norc", "--noprofile"],
          "Unexpected bash flags",
        );
      const args = (params.detached ? params.args?.slice(2) : params.args) ?? [];
      if (args[1] === GOLDEN_KILL) return kill(name, params, args);
      if (args[1] === GOLDEN_PROBE) return probe(name, params, args);
      const script = FILE_SCRIPTS.find(({ golden }) => golden === args[1]);
      if (script) return fileScript(name, params, args, script);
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
  // `extra` holds the options beyond the three every side exec has.
  function sideExec(
    params: RunParams,
    args: string[],
    what: string,
    count = 1,
    extra: string[] = [],
  ) {
    assert.equal(args.length, 3 + count, `Unexpected ${what} call`);
    assert.deepEqual(args.slice(0, 1).concat(args[2]), ["-c", "ctf"]);
    assert.deepEqual(
      Object.keys(params).sort(),
      ["args", "cmd", "detached", "signal", ...extra].sort(),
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

  const absolute = (path: string) =>
    path.startsWith("/") && !path.includes("\0") && Buffer.byteLength(path) <= 4096;
  const SHA256 = /^[0-9a-f]{64}$/;

  // The bytes a save or create streamed in must be what its sha256 argument says, and text.
  async function received(params: RunParams, what: string, sha: string) {
    assert.ok(params.stdin instanceof Readable, `A ${what} streams the new bytes over stdin`);
    const chunks: Buffer[] = [];
    for await (const chunk of params.stdin) chunks.push(Buffer.from(chunk));
    const bytes = Buffer.concat(chunks);
    assert.ok(bytes.length <= 256 * 1024, `A ${what} sends at most 256 KB`);
    assert.doesNotThrow(
      () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      `A ${what} sends valid UTF-8`,
    );
    assert.ok(!bytes.includes(0), `A ${what} sends no NUL`);
    assert.equal(
      createHash("sha256").update(bytes).digest("hex"),
      sha,
      `A ${what}'s stdin matches its hash`,
    );
    return bytes;
  }

  async function fileScript(name: string, params: RunParams, args: string[], script: FileDef) {
    sideExec(params, args, script.name, script.args, script.stdin ? ["stdin"] : []);
    assert.ok(backend.files, "Unexpected file script");
    const scriptArgs = args.slice(3);
    const path = scriptArgs[0];
    assert.ok(absolute(path), "A file script gets a valid absolute path");
    if (script.change)
      assert.ok(path !== "/" && !path.endsWith("/"), "A change names something below the root");
    for (const [index, kind] of (script.checks ?? []).entries()) {
      const value = scriptArgs[index + 1];
      if (kind === "sha") assert.match(value, SHA256, `${script.name} argument ${index + 2}`);
      else assert.ok(absolute(value) && !value.endsWith("/"), "A destination is a valid path");
    }
    const stdin = script.stdin
      ? await received(params, script.name, scriptArgs[script.args - 1])
      : undefined;
    calls.push({ kind: script.name, name, path, args: scriptArgs });
    const command = Object.create(Command.prototype) as object;
    const run = Promise.resolve(
      backend.files(name, { script: script.name, path, args: scriptArgs, stdin }),
    ).then(({ exitCode, output }) => ({
      stdout: "",
      stderr: "",
      exitCode,
      killed: false,
      log: output,
    }));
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
          if (controller.signal.reason === DELETED) throw gone();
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
