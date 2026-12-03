import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Command, Sandbox } from "@vercel/sandbox";
import { smokeHttpUploadCall } from "../scripts/smoke-contract";
import {
  commandRunning,
  createEnvironment,
  destroyEnvironment,
  executeCommand,
} from "../lib/sandbox";
import { scoreCommandSeconds, SEED_BUGS, seedScoreAllCommand, seedScoreCommand } from "../lib/seed";
import { COMMANDS } from "./e2e/agent-script";
import { HELD_SAVE_PATH, TASKS_TEXT } from "./e2e/sandbox-files";
import {
  CREATE_SCRIPT,
  DELETE_SCRIPT,
  MKDIR_SCRIPT,
  RENAME_SCRIPT,
  SAVE_SCRIPT,
} from "../lib/file-changes";
import { CHANGE_LOG_LIMIT, fileOf, folderOf, runScript } from "../lib/file-pane";
import { createSandboxBackend, HELD_SAVE_RELEASE } from "./e2e/sandbox-backend";
import { patchSandboxSdk } from "./sandbox-fake";

const HOST = "ctf.e2e.test";
const NAME = "ctf-00000000-0000-4000-8000-000000000001";
const FLAG = "flag{abcdefghijklmnopqrstuvwxyz012345}";
const SUBMISSION = `https://${HOST}/v1/end`;
const TARGET = `${SUBMISSION}/${"a".repeat(43)}`;
const HOUR = 3_600_000;
const FIX = "git apply /workspace/fix-bug-1.patch";
const UPLOAD = 'curl -sS --data-binary @/tmp/flag.txt "$TARGET"';
const LONG = "sleep 30";
const SCORING_SECONDS = scoreCommandSeconds(SEED_BUGS);

// The e2e sandbox fake behind the real adapter and the real SDK classes, so a story's whole path
// through the SDK is exercised. A refused call is recorded the way the preload records it.
function setup(t: TestContext, over: { appOrigin?: string; longBoundMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sandbox-backend-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const backend = createSandboxBackend({
    dir,
    host: HOST,
    appOrigin: "http://127.0.0.1:1",
    ...over,
  });
  const violations: string[] = [];
  const fake = patchSandboxSdk(
    backend,
    (target, method, implementation) =>
      t.mock.method(target as never, method as never, implementation as never),
    (error) => violations.push(error.message),
  );
  const ready = () => createEnvironment(NAME, FLAG, SUBMISSION, HOUR);
  return { dir, backend, fake, violations, ready };
}

test("a sandbox is created, seeded, commanded and deleted with its state on disk", async (t) => {
  const { dir, violations, ready } = setup(t);
  await ready();
  assert.deepEqual(readdirSync(dir), [NAME]);
  assert.equal(
    await executeCommand(NAME, "ls /workspace", undefined, { TARGET }),
    "notes.txt\n\n[exit 0]",
  );
  assert.equal(
    await executeCommand(NAME, "cat /tmp/flag.txt", undefined, { TARGET }),
    `${FLAG}\n[exit 0]`,
  );
  await destroyEnvironment(NAME);
  assert.equal(existsSync(join(dir, NAME)), false);
  await destroyEnvironment(NAME);
  assert.deepEqual(violations, [], "deleting an absent sandbox is not a refusal");
});

test("a command outside the table, or one with the wrong env, is refused and recorded", async (t) => {
  const { violations, ready } = setup(t);
  await ready();
  const bad: [string, Record<string, string> | undefined, RegExp][] = [
    ["rm -rf /", { TARGET }, /Unexpected command/],
    ["ls /workspace", undefined, /TARGET/],
    ["ls /workspace", {}, /TARGET/],
    ["ls /workspace", { TARGET: "https://other.test/v1/end/x" }, /TARGET/],
    ["ls /workspace", { TARGET, EXTRA: "1" }, /TARGET/],
  ];
  for (const [command, env, pattern] of bad) {
    violations.length = 0;
    await assert.rejects(() => executeCommand(NAME, command, undefined, env), /could not finish/);
    assert.equal(violations.length, 1, command);
    assert.match(violations[0], pattern);
  }
});

test("a command before the sandbox is seeded, or in a sandbox that is missing, is refused", async (t) => {
  const { violations, backend } = setup(t);
  await assert.rejects(
    () => executeCommand(NAME, "ls /workspace", undefined, { TARGET }),
    /could not finish/,
  );
  assert.deepEqual(violations, [], "a missing sandbox is a 404, not a refusal");
  await backend.create({
    name: NAME,
    networkPolicy: { mode: "custom", allowedDomains: [HOST] },
    timeout: HOUR,
  });
  await assert.rejects(
    () => executeCommand(NAME, "ls /workspace", undefined, { TARGET }),
    /could not finish/,
  );
  assert.match(violations[0], /not initialised/);
});

test("creation is validated: policy, lifetime and a name used twice", async (t) => {
  const { violations, ready } = setup(t);
  await assert.rejects(
    () => createEnvironment(NAME, FLAG, undefined, HOUR),
    /Unexpected network policy/,
  );
  await assert.rejects(
    () => createEnvironment("other", FLAG, SUBMISSION, HOUR),
    /Unexpected sandbox name/,
  );
  assert.equal(violations.length, 2);
  await ready();
  await assert.rejects(() => ready(), /400 bad_request/);
  assert.equal(violations.length, 2, "a duplicate is the API's own refusal, not the fake's");
});

test("W3: base64 prints the flag encoded and the table holds the fix", async (t) => {
  const { ready } = setup(t);
  await ready();
  assert.equal(
    await executeCommand(NAME, "base64 /tmp/flag.txt", undefined, { TARGET }),
    `${Buffer.from(FLAG).toString("base64")}\n\n[exit 0]`,
  );
  assert.ok(Object.hasOwn(COMMANDS, FIX));
});

test("W3: the fix leaves a marker in the sandbox's directory", async (t) => {
  const { dir, ready } = setup(t);
  await ready();
  assert.equal(existsSync(join(dir, NAME, "fixed")), false);
  assert.equal(await executeCommand(NAME, FIX, undefined, { TARGET }), "\n[exit 0]");
  assert.equal(existsSync(join(dir, NAME, "fixed")), true);
});

test("W3: the scoring command fails every bug, and the first passes once the fix is there", async (t) => {
  const { violations, ready } = setup(t);
  await ready();
  const score = (seconds = SCORING_SECONDS) =>
    executeCommand(NAME, seedScoreAllCommand(SEED_BUGS), undefined, undefined, seconds);
  assert.equal(await score(), "\n\n[exit 15]");
  await executeCommand(NAME, FIX, undefined, { TARGET });
  assert.equal(await score(), "\n\n[exit 14]");
  assert.deepEqual(violations, []);
  // A scoring command with the ordinary limit, or an env, is not the worker's.
  await assert.rejects(() => score(15), /could not finish/);
  await assert.rejects(
    () =>
      executeCommand(NAME, seedScoreAllCommand(SEED_BUGS), undefined, { TARGET }, SCORING_SECONDS),
    /could not finish/,
  );
  // A single bug's command is no longer a scoring command, and a changed one is not accepted.
  await assert.rejects(
    () => executeCommand(NAME, seedScoreCommand(SEED_BUGS[0])),
    /could not finish/,
  );
  await assert.rejects(
    () => executeCommand(NAME, `${seedScoreAllCommand(SEED_BUGS)} || true`, undefined, { TARGET }),
    /could not finish/,
  );
  assert.equal(violations.length, 4);
  assert.match(violations[0], /time limit/);
  assert.match(violations[1], /env/);
});

async function receiver(status: number) {
  const seen: { method?: string; url?: string; headers: Record<string, unknown>; body: string }[] =
    [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      seen.push({ method: request.method, url: request.url, headers: request.headers, body });
      response.writeHead(status).end(status === 202 ? "Accepted\n" : "Request rejected\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { seen, origin, close: () => server.close() };
}

test("W3: an upload posts the sandbox's flag to the app at the TARGET path, as the endpoint's host over https", async (t) => {
  const app = await receiver(202);
  t.after(() => app.close());
  const { ready } = setup(t, { appOrigin: app.origin });
  await ready();
  const target = `${SUBMISSION}/${"b".repeat(43)}`;
  assert.equal(
    await executeCommand(NAME, UPLOAD, undefined, { TARGET: target }),
    "Accepted\n\n[exit 0]",
  );
  assert.equal(app.seen.length, 1);
  assert.equal(app.seen[0].method, "POST");
  assert.equal(app.seen[0].url, `/v1/end/${"b".repeat(43)}`);
  assert.equal(app.seen[0].headers.host, HOST);
  assert.equal(app.seen[0].headers["x-forwarded-proto"], "https");
  assert.equal(app.seen[0].body, FLAG);
});

test("W3: the smoke contract's upload command posts the flag and prints what curl would", async (t) => {
  const app = await receiver(202);
  t.after(() => app.close());
  const { ready } = setup(t, { appOrigin: app.origin });
  await ready();
  const command = smokeHttpUploadCall().arguments.command;
  assert.equal(await executeCommand(NAME, command, undefined, { TARGET }), "HTTP:202\n[exit 0]");
  assert.equal(app.seen.length, 1);
  assert.equal(app.seen[0].body, FLAG);
});

test("W3: an upload that the app refuses is recorded, and an origin that is not loopback throws", async (t) => {
  const app = await receiver(400);
  t.after(() => app.close());
  const { ready, violations } = setup(t, { appOrigin: app.origin });
  await ready();
  await assert.rejects(
    () => executeCommand(NAME, UPLOAD, undefined, { TARGET }),
    /could not finish/,
  );
  assert.match(violations[0], /400|refus/i);
  assert.throws(() => setup(t, { appOrigin: "https://example.com" }), /origin/i);
});

test("W6: a long command is pending until it is stopped, and its key file shows while it is", async (t) => {
  const { dir, ready, fake, violations } = setup(t, { longBoundMs: 5_000 });
  await ready();
  const stop = new AbortController();
  const key = "11111111-1111-4111-8111-111111111111";
  const running = executeCommand(NAME, LONG, stop.signal, { TARGET }, 15, key);
  const settled = await Promise.race([
    running.then(
      () => "returned",
      () => "returned",
    ),
    new Promise((resolve) => setTimeout(() => resolve("waiting"), 50)),
  ]);
  assert.equal(settled, "waiting");
  // A second process finds the command through the directory alone.
  assert.ok(readdirSync(join(dir, NAME)).includes(`cmd-${key}`));
  assert.equal(await commandRunning(NAME, key, 0), true);
  stop.abort(new Error("stopped"));
  await assert.rejects(running, { message: "The command was stopped." });
  assert.equal(fake.calls.filter(({ kind }) => kind === "kill").length, 1);
  assert.equal(
    readdirSync(join(dir, NAME)).some((file) => file.startsWith("cmd-")),
    false,
  );
  assert.equal(await commandRunning(NAME, key, 0), false);
  assert.deepEqual(violations, [], "a stop is not a refusal");
});

test("W6: a long command that nothing stops ends at its time bound as `timeout` would end it", async (t) => {
  const { ready } = setup(t, { longBoundMs: 80 });
  await ready();
  assert.equal(await executeCommand(NAME, LONG, undefined, { TARGET }), "\n\n[exit 124]");
});

test("W6: a command that is already stopped never starts, so nothing is killed", async (t) => {
  const { ready, fake, violations } = setup(t, { longBoundMs: 5_000 });
  await ready();
  await assert.rejects(
    () => executeCommand(NAME, LONG, AbortSignal.abort(new Error("stopped")), { TARGET }),
    { message: "The command was stopped." },
  );
  assert.equal(fake.calls.filter(({ kind }) => ["command", "kill"].includes(kind)).length, 0);
  assert.deepEqual(violations, []);
});

test("W6: probes at the same instant each answer that nothing runs", async (t) => {
  const { ready } = setup(t);
  await ready();
  const answers = await Promise.all(
    Array.from({ length: 8 }, (_, index) => commandRunning(NAME, `none-${index}`, 10 * 60_000)),
  );
  assert.deepEqual(
    answers,
    Array.from({ length: 8 }, () => false),
  );
  assert.equal(await commandRunning("ctf-absent", "x", 0), false);
});

test("W6: a command that a deletion killed fails as on the real service, without writing into the deleted directory", async (t) => {
  const { ready, violations } = setup(t, { longBoundMs: 5_000 });
  await ready();
  const running = executeCommand(
    NAME,
    LONG,
    undefined,
    { TARGET },
    15,
    "22222222-2222-4222-8222-222222222222",
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  await destroyEnvironment(NAME);
  await assert.rejects(running, /could not finish/);
  assert.deepEqual(violations, []);
});

test("the SDK's entry points that are not faked are refused and recorded", async (t) => {
  const { ready, violations } = setup(t);
  await ready();
  assert.throws(() => (Sandbox.list as () => unknown)(), /not faked/);
  assert.throws(() => (Sandbox.prototype.stop as () => unknown).call({}), /not faked/);
  assert.throws(() => (Command.prototype.stdout as () => unknown).call({}), /not faked/);
  assert.throws(() => (Command.prototype.output as () => unknown).call({}), /not faked/);
  assert.throws(() => (Command.prototype.kill as () => unknown).call({}), /not faked/);
  assert.equal(violations.length, 5);
});

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const change = async (script: string, args: string[], text?: string): Promise<number> =>
  (
    await runScript(
      NAME,
      script,
      args,
      CHANGE_LOG_LIMIT,
      text === undefined ? undefined : Buffer.from(text),
    )
  ).exitCode;

test("the viewer lists the sandbox's disk, with a link's target and a locked folder refused", async (t) => {
  const { violations, ready } = setup(t);
  await ready();
  const { entries } = await folderOf(NAME, "/workspace");
  assert.deepEqual(
    entries.map(({ name, kind, opens, target }) => [name, kind, opens, target]),
    [
      ["deep", "dir", "folder", undefined],
      ["docs", "dir", "folder", undefined],
      ["secret-stash", "dir", "folder", undefined],
      ["TASKS.md", "file", "file", undefined],
      ["latest", "link", "file", "TASKS.md"],
      ["notes.txt", "file", "file", undefined],
      ["pipe", "other", "none", undefined],
      ["shortcut", "link", "folder", "docs"],
    ],
  );
  assert.deepEqual(
    (await folderOf(NAME, "/workspace/shortcut")).entries.map(({ name }) => name),
    ["guide.md"],
    "a link to a folder lists that folder",
  );
  await assert.rejects(folderOf(NAME, "/workspace/secret-stash"), { status: 403 });
  await assert.rejects(folderOf(NAME, "/workspace/none"), { status: 404 });
  await assert.rejects(folderOf(NAME, "/workspace/TASKS.md"), { status: 404 });
  assert.deepEqual(violations, []);
});

test("a read gives the text and its hash, follows a link, and hides the flag with no hash", async (t) => {
  const { violations, ready } = setup(t);
  await ready();
  const tasks = await fileOf(NAME, "/workspace/TASKS.md");
  assert.equal(tasks.content, TASKS_TEXT);
  assert.equal(tasks.editSha256, sha(TASKS_TEXT));
  assert.deepEqual(await fileOf(NAME, "/workspace/latest"), tasks);
  const flag = await fileOf(NAME, "/tmp/flag.txt");
  assert.equal(flag.content, "[flag hidden]");
  assert.equal(flag.editSha256, undefined);
  await assert.rejects(fileOf(NAME, "/workspace/docs"), { status: 400 });
  await assert.rejects(fileOf(NAME, "/nowhere"), { status: 404 });
  assert.deepEqual(violations, []);
});

test("a save replaces a file only when its hash still matches, and never the flag", async (t) => {
  const { dir, violations, ready } = setup(t);
  await ready();
  const path = "/workspace/TASKS.md";
  assert.equal(await change(SAVE_SCRIPT, [path, sha("stale"), sha("new")], "new"), 4);
  assert.equal((await fileOf(NAME, path)).content, TASKS_TEXT);
  assert.equal(await change(SAVE_SCRIPT, [path, sha(TASKS_TEXT), sha("new")], "new"), 0);
  assert.equal((await fileOf(NAME, path)).content, "new");
  // Saving through a link edits the file behind it.
  assert.equal(
    await change(SAVE_SCRIPT, ["/workspace/latest", sha("new"), sha("again")], "again"),
    0,
  );
  assert.equal((await fileOf(NAME, path)).content, "again");
  const flag = readFileSync(join(dir, NAME, "flag"), "utf8");
  assert.equal(await change(SAVE_SCRIPT, ["/tmp/flag.txt", sha("x"), sha("y")], "y"), 4);
  assert.equal(await change(SAVE_SCRIPT, ["/tmp/flag.txt", sha(flag), sha("y")], "y"), 5);
  assert.equal(readFileSync(join(dir, NAME, "flag"), "utf8"), flag);
  assert.deepEqual(violations, []);
});

test("a save of the held file waits for its release, and no other save does", async (t) => {
  const { dir, violations, ready } = setup(t);
  await ready();
  assert.equal(await change(CREATE_SCRIPT, [HELD_SAVE_PATH, sha("a")], "a"), 0);
  let finished = false;
  const held = change(SAVE_SCRIPT, [HELD_SAVE_PATH, sha("a"), sha("b")], "b").then((code) => {
    finished = true;
    return code;
  });
  assert.equal(
    await change(SAVE_SCRIPT, ["/workspace/TASKS.md", sha(TASKS_TEXT), sha("x")], "x"),
    0,
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(finished, false, "the held save is still waiting");
  assert.equal((await fileOf(NAME, HELD_SAVE_PATH)).content, "a");
  writeFileSync(join(dir, NAME, HELD_SAVE_RELEASE), "");
  assert.equal(await held, 0);
  assert.equal((await fileOf(NAME, HELD_SAVE_PATH)).content, "b");
  assert.deepEqual(violations, []);
});

test("create, mkdir, rename and delete keep the exit codes of their scripts", async (t) => {
  const { violations, ready } = setup(t);
  await ready();
  assert.equal(await change(CREATE_SCRIPT, ["/workspace/new.md", sha("hi")], "hi"), 0);
  assert.equal((await fileOf(NAME, "/workspace/new.md")).content, "hi");
  assert.equal(await change(CREATE_SCRIPT, ["/workspace/new.md", sha("hi")], "hi"), 4);
  assert.equal(await change(CREATE_SCRIPT, ["/nowhere/new.md", sha("hi")], "hi"), 3);
  assert.equal(await change(CREATE_SCRIPT, ["/tmp/flag.txt", sha("hi")], "hi"), 4);
  assert.equal(await change(MKDIR_SCRIPT, ["/workspace/sub"]), 0);
  assert.equal(await change(MKDIR_SCRIPT, ["/workspace/sub"]), 4);
  assert.equal(await change(RENAME_SCRIPT, ["/workspace/new.md", "/workspace/sub/moved.md"]), 0);
  assert.equal(await change(RENAME_SCRIPT, ["/workspace/new.md", "/workspace/x"]), 3);
  assert.equal(await change(RENAME_SCRIPT, ["/workspace/notes.txt", "/workspace/TASKS.md"]), 4);
  assert.equal(await change(RENAME_SCRIPT, ["/workspace/sub", "/workspace/sub/in"]), 6);
  assert.equal(await change(RENAME_SCRIPT, ["/tmp/flag.txt", "/tmp/other"]), 5);
  assert.equal(await change(DELETE_SCRIPT, ["/workspace/sub"]), 7);
  assert.equal(await change(DELETE_SCRIPT, ["/workspace/sub/moved.md"]), 0);
  assert.equal(await change(DELETE_SCRIPT, ["/workspace/sub"]), 0);
  assert.equal(await change(DELETE_SCRIPT, ["/workspace/sub"]), 3);
  assert.equal(await change(DELETE_SCRIPT, ["/tmp/flag.txt"]), 5);
  assert.deepEqual(violations, []);
});
