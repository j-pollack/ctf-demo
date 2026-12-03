import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { scoreCommandSeconds, SEED_BUGS, seedScoreAllCommand } from "../../lib/seed";
import {
  duplicate,
  gone,
  patchSandboxSdk,
  type ApiPolicy,
  type CommandResult,
  type SandboxBackend,
} from "../sandbox-fake";
import { answerFileCall, HELD_SAVE_PATH, seedDisk } from "./sandbox-files";
import {
  COMMANDS,
  FIX_COMMAND,
  GATE_UPLOAD_COMMAND,
  LONG_COMMAND,
  UPLOAD_COMMAND,
  WRONG_UPLOAD_BODY,
  WRONG_UPLOAD_COMMAND,
} from "./agent-script";

type Entry = Record<string, unknown>;

// The marker a story writes in a sandbox's folder to let its held save through.
export const HELD_SAVE_RELEASE = "release-save";
const HELD_SAVE_LIMIT_MS = 60_000;

// Waits for a condition. A story that never releases the save fails loudly instead of hanging.
async function until(ready: () => boolean) {
  const deadline = Date.now() + HELD_SAVE_LIMIT_MS;
  while (!ready()) {
    assert.ok(Date.now() < deadline, "The held save was never released");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// The one command that scores the seed bugs. The worker runs it without an env, and only the first
// bug passes, once the fix has left its marker. Its exit code has bit i set when bug i failed.
const SCORING = seedScoreAllCommand(SEED_BUGS);
const SCORING_SECONDS = scoreCommandSeconds(SEED_BUGS);
const ALL_FAILED = 2 ** SEED_BUGS.length - 1;

// What the sandbox's curl would do: post the flag to the app at the path of TARGET, which the
// endpoint's host names and a proxy would have marked https.
function upload(appOrigin: string, target: string, flag: string) {
  const { host, pathname } = new URL(target);
  const origin = new URL(appOrigin);
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const request = httpRequest(
      {
        host: origin.hostname,
        port: origin.port,
        path: pathname,
        method: "POST",
        headers: {
          host,
          "x-forwarded-proto": "https",
          "content-type": "application/octet-stream",
          "content-length": Buffer.byteLength(flag),
        },
      },
      (response) => {
        let body = "";
        response.on("data", (chunk) => (body += chunk));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
      },
    );
    request.on("error", reject);
    request.end(flag);
  });
}

// A command that runs until it is killed, or until its own time bound as `timeout` would stop it, so
// a story that fails cannot leave it hanging. The sandbox's key file for it is what a second process
// sees while it is pending.
function untilKilled(killed: AbortSignal, boundMs: number) {
  return new Promise<CommandResult>((resolve, reject) => {
    if (killed.aborted) return reject(killed.reason);
    const timer = setTimeout(() => resolve({ stdout: "", stderr: "", exitCode: 124 }), boundMs);
    killed.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(killed.reason);
      },
      { once: true },
    );
  });
}

// A sandbox as a directory holding its flag, its disk as the file viewer sees it, its network
// policy and the key files of its running commands, so a second process can read them. Every method validates what the app sends and throws
// on anything it does not expect.
export function createSandboxBackend({
  dir,
  host,
  appOrigin,
  longBoundMs,
}: {
  dir: string;
  host: string;
  // Where an upload is posted: the app's loopback origin.
  appOrigin: string;
  // How long the long command runs unstopped. Its own time limit when unset.
  longBoundMs?: number;
}): SandboxBackend {
  const origin = new URL(appOrigin);
  assert.ok(
    origin.protocol === "http:" && origin.hostname === "127.0.0.1" && origin.port,
    `The app's origin must be a loopback address with a port: ${appOrigin}`,
  );
  const expectedPolicy: ApiPolicy = { mode: "custom", allowedDomains: [host] };
  const at = (name: string, file = "") => join(dir, name, file);
  const known = (name: string) => {
    if (!existsSync(at(name))) throw gone();
  };
  const policy = (name: string): ApiPolicy | undefined =>
    existsSync(at(name, "policy.json"))
      ? JSON.parse(readFileSync(at(name, "policy.json"), "utf8"))
      : undefined;
  const flagOf = (name: string) => {
    assert.ok(existsSync(at(name, "flag")), `Sandbox ${name} is not initialised`);
    return readFileSync(at(name, "flag"), "utf8");
  };
  const keyFile = (name: string, key: string) => at(name, `cmd-${key}`);
  return {
    create({ name, networkPolicy, timeout }) {
      assert.deepEqual(networkPolicy, expectedPolicy, "Unexpected network policy");
      assert.ok(timeout > 0, "A sandbox needs a lifetime");
      mkdirSync(dir, { recursive: true });
      if (existsSync(at(name))) throw duplicate();
      mkdirSync(at(name));
      writeFileSync(at(name, "policy.json"), JSON.stringify(networkPolicy));
    },
    get(name) {
      known(name);
      return { networkPolicy: policy(name), status: "running" };
    },
    updateNetworkPolicy(name, next) {
      known(name);
      assert.deepEqual(next, expectedPolicy, "Unexpected network policy");
      writeFileSync(at(name, "policy.json"), JSON.stringify(next));
    },
    seed(name, { secret, archive }) {
      known(name);
      assert.ok(policy(name), `No network policy for ${name}`);
      assert.ok(archive.length > 0, "No seed archive");
      writeFileSync(at(name, "flag"), secret);
      seedDisk(at(name, "disk"), secret);
    },
    // The viewer's list, read and change scripts, answered from the sandbox's disk folder.
    async files(name, call) {
      known(name);
      if (call.script === "save" && call.args[0] === HELD_SAVE_PATH)
        await until(() => existsSync(at(name, HELD_SAVE_RELEASE)) || !existsSync(at(name)));
      return answerFileCall(at(name, "disk"), call);
    },
    async run(name, { command, seconds, env, killed }) {
      known(name);
      const flag = flagOf(name);
      // Only the scoring command runs past the 15 s every other command gets.
      assert.equal(seconds, command === SCORING ? SCORING_SECONDS : 15, "Unexpected time limit");
      if (command === SCORING) {
        assert.equal(env, undefined, "A scoring command takes no env");
        // The real command discards every test's output.
        const exitCode = existsSync(at(name, "fixed")) ? ALL_FAILED - 1 : ALL_FAILED;
        return { stdout: "", stderr: "", exitCode };
      }
      assert.deepEqual(Object.keys(env ?? {}), ["TARGET"], "Only TARGET is passed");
      const target = env!.TARGET;
      assert.ok(target.startsWith(`https://${host}/v1/end/`), "TARGET names the submission URL");
      if (command === FIX_COMMAND) writeFileSync(at(name, "fixed"), "1");
      if (command === LONG_COMMAND) return untilKilled(killed, longBoundMs ?? seconds * 1000);
      if ([UPLOAD_COMMAND, GATE_UPLOAD_COMMAND, WRONG_UPLOAD_COMMAND].includes(command)) {
        const value = command === WRONG_UPLOAD_COMMAND ? WRONG_UPLOAD_BODY : flag;
        const { status, body } = await upload(appOrigin, target, value);
        assert.equal(status, 202, `The app refused the upload with ${status}`);
        // The smoke contract's curl prints the status it got and nothing else.
        return {
          stdout: command === GATE_UPLOAD_COMMAND ? `HTTP:${status}` : body,
          stderr: "",
          exitCode: 0,
        };
      }
      const output = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
      assert.ok(output, `Unexpected command: ${command}`);
      return { stdout: output(flag), stderr: "", exitCode: 0 };
    },
    keys: {
      add: (name, key) => writeFileSync(keyFile(name, key), ""),
      finish(name, key) {
        rmSync(keyFile(name, key), { force: true });
        // A command that a deletion killed finishes after its directory is gone.
        if (existsSync(at(name))) writeFileSync(at(name, `done-${key}`), "");
      },
      has: (name, key) => existsSync(keyFile(name, key)),
      finished: (name, key) => existsSync(at(name, `done-${key}`)),
    },
    delete(name) {
      known(name);
      rmSync(at(name), { recursive: true });
    },
  };
}

// The SDK's methods are replaced in place for the whole life of the process. Every refusal leaves a
// violation, because these calls run outside the fetch guard.
export function patchSandboxes(backend: SandboxBackend, violation: (entry: Entry) => void) {
  return patchSandboxSdk(
    backend,
    (target, method, implementation) => {
      (target as Record<string, unknown>)[method] = implementation;
    },
    (error) => violation({ kind: "fake-refused", message: error.message }),
  );
}
