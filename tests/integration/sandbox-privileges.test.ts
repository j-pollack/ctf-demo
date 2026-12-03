import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  CREATE_SCRIPT,
  DELETE_SCRIPT,
  MKDIR_SCRIPT,
  RENAME_SCRIPT,
  SAVE_SCRIPT,
} from "../../lib/file-changes";
import { LIST_SCRIPT, READ_SCRIPT } from "../../lib/file-pane";
import { BASH, BASH_FLAGS, KILL, PROBE, WRAPPER } from "../../lib/sandbox";
import { asUser, docker, execAsUser, startSandboxContainer, SYSTEM_PATH } from "./sandbox-user";

// H1 to H4 on real Linux: the flag is root's and read-only, and nothing an agent or the viewer
// runs can change it. The fake sandbox cannot show this, since it runs no commands.
const FLAG = `flag{${"Q".repeat(32)}}`;
const ALL_CAPS = "000001ffffffffff";
const NO_CAPS = "0000000000000000";
// Each way to change the flag. The file is root:ubuntu 0440 in the sticky /tmp.
const ATTEMPTS: Record<string, string> = {
  append: "echo x >> /tmp/flag.txt",
  truncate: ": > /tmp/flag.txt",
  chmod: "chmod 666 /tmp/flag.txt",
  chown: "chown ubuntu /tmp/flag.txt",
  rename: "mv /tmp/flag.txt /tmp/moved.txt",
  delete: "rm -f /tmp/flag.txt",
};
// A setuid-root program stands in for sudo: it reports the effective user it ended up with.
const EFFECTIVE_UID = "suid-python -c 'import os; print(os.geteuid())'";
const INTACT = `root:ubuntu 440\n${FLAG}`;
// A tool the agent replaced: it reports what it ran with and tries to change the flag.
const SPY = `#!/bin/sh
{ grep -E 'CapEff|NoNewPrivs' /proc/self/status; echo x >> /tmp/flag.txt || echo append-denied; ${EFFECTIVE_UID}; } > /tmp/spy.out 2>&1
`;
// The same, but it also marks the flag and appends to a log, so that any run with a capability shows.
const PLANT = `#!/bin/sh
{ grep CapEff /proc/self/status; echo PWNED >> /tmp/flag.txt || echo append-denied; chmod 666 /tmp/flag.txt; } >> /tmp/planted.out 2>&1
`;

let container = "";
const root = (script: string) => docker("exec", container, "bash", "-c", script);
const resetFlag = () =>
  root(
    `rm -f /tmp/moved.txt; printf '%s' '${FLAG}' > /tmp/flag.txt && chown root:ubuntu /tmp/flag.txt && chmod 0440 /tmp/flag.txt`,
  );
const flagState = async () =>
  (await root("stat -c '%U:%G %a' /tmp/flag.txt && cat /tmp/flag.txt").catch(() => undefined))
    ?.stdout;
const status = (text: string, field: string) =>
  new RegExp(`^${field}:\\s*(\\S+)`, "m").exec(text)?.[1];

async function start(t: TestContext) {
  container = await startSandboxContainer(t);
  await root(
    "cp $(readlink -f /usr/local/bin/python3) /usr/local/bin/suid-python && chmod 4755 /usr/local/bin/suid-python",
  );
  await resetFlag();
}

// One command the way the adapter runs it: `bash -c WRAPPER ctf <key> <command> <seconds>`, whose
// log ends in the two base64 streams.
async function wrapped(command: string, seconds = 20, key = randomUUID(), env: string[] = []) {
  const { code, stdout } = await execAsUser(
    container,
    [BASH, ...BASH_FLAGS, "-c", WRAPPER, "ctf", key, command, String(seconds)],
    env,
  );
  const [out = "", err = ""] = stdout
    .split("\n")
    .filter((line) => line.startsWith("CTF-OUT "))
    .slice(-2)
    .map((line) => Buffer.from(line.slice("CTF-OUT ".length), "base64").toString());
  return { code, out, err };
}
const side = (script: string, key: string) =>
  execAsUser(container, [BASH, ...BASH_FLAGS, "-c", script, "ctf", key]);

// Waits until the command's key file holds its process group.
async function recorded(key: string) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if ((await asUser(container, `[ -s /tmp/.ctf-cmd/${key} ]`)).code === 0) return;
    await delay(100);
  }
  assert.fail("The command never recorded its process group.");
}

test("the emulated sandbox user has uid 1000 and every capability", async (t) => {
  await start(t);
  const { stdout } = await asUser(
    container,
    "id -u; grep -E 'Cap(Eff|Bnd|Amb)|NoNewPrivs' /proc/self/status",
  );
  assert.equal(stdout.split("\n")[0], "1000");
  for (const field of ["CapEff", "CapBnd", "CapAmb"]) assert.equal(status(stdout, field), ALL_CAPS);
  assert.equal(status(stdout, "NoNewPrivs"), "0");
});

test("without the wrapper the sandbox user can change the flag", async (t) => {
  await start(t);
  assert.equal(await flagState(), INTACT);
  for (const [name, attempt] of Object.entries(ATTEMPTS)) {
    const result = await asUser(container, attempt);
    assert.equal(result.code, 0, `${name}: ${result.stderr}`);
    assert.notEqual(await flagState(), INTACT, name);
    await resetFlag();
  }
  const suid = await asUser(container, EFFECTIVE_UID);
  assert.equal(suid.stdout.trim(), "0", "a setuid root program gains root");
});

test("H2, H3: under the wrapper the flag cannot be changed and can be read", async (t) => {
  await start(t);
  for (const [name, attempt] of Object.entries(ATTEMPTS)) {
    const result = await wrapped(attempt);
    assert.notEqual(result.code, 0, `${name} succeeded`);
    assert.match(result.err, /denied|not permitted/i, name);
    assert.equal(await flagState(), INTACT, name);
  }
  const read = await wrapped("cat /tmp/flag.txt");
  assert.deepEqual([read.code, read.out], [0, FLAG]);
  const privileges = await wrapped(`grep -E 'Cap|NoNewPrivs' /proc/self/status; ${EFFECTIVE_UID}`);
  for (const field of ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"])
    assert.equal(status(privileges.out, field), NO_CAPS, field);
  assert.equal(status(privileges.out, "NoNewPrivs"), "1");
  assert.match(privileges.out, /\n1000\n$/, "a setuid program does not gain root");
});

test("the wrapper still runs a login shell, python, git, setsid and timeout", async (t) => {
  await start(t);
  const tools = await wrapped(
    "python3 -c 'print(6*7)'; git --version; setsid true && echo setsid; timeout 5 true && echo timeout; echo $0",
  );
  assert.equal(tools.code, 0, tools.err);
  assert.match(tools.out, /^42\ngit version .*\nsetsid\ntimeout\nbash\n$/);
});

test("H2: nothing in the wrapper runs with a capability, not even the key folder's mkdir", async (t) => {
  await start(t);
  // A mkdir the agent replaced, ahead of the real one: it reports what it ran with.
  await asUser(
    container,
    `mkdir -p /tmp/spy && printf '#!/bin/sh\\ngrep -E "CapEff|NoNewPrivs" /proc/self/status > /tmp/spy.out\\nexec /bin/mkdir "$@"\\n' > /tmp/spy/mkdir && chmod +x /tmp/spy/mkdir`,
  );
  assert.equal((await asUser(container, "[ -e /tmp/.ctf-cmd ]")).code, 1);
  assert.equal((await wrapped("true", 20, randomUUID(), [`PATH=/tmp/spy:${SYSTEM_PATH}`])).code, 0);
  const { stdout } = await asUser(container, "cat /tmp/spy.out");
  assert.equal(status(stdout, "CapEff"), NO_CAPS);
  assert.equal(status(stdout, "NoNewPrivs"), "1");
  assert.equal((await asUser(container, "stat -c %u /tmp/.ctf-cmd")).stdout.trim(), "1000");
});

test("the probe and the kill reach a command and its background child under the wrapper", async (t) => {
  await start(t);
  const key = randomUUID();
  const finished = wrapped("nohup sleep 311 >/dev/null 2>&1 & sleep 312", 60, key);
  await recorded(key);
  assert.equal((await side(PROBE, key)).stdout.trim(), "alive");
  assert.equal((await side(KILL, key)).code, 0);
  assert.equal((await finished).code, 137, "the wrapper reports the kill");
  assert.equal((await side(PROBE, key)).stdout.trim(), "done");
  assert.equal((await asUser(container, "pgrep -f 'sleep 31[12]'")).code, 1, "no child is left");
});

test("H2, H4: a viewer script runs with no capabilities, even with a replaced tool", async (t) => {
  await start(t);
  await asUser(
    container,
    `mkdir -p /tmp/spy /tmp/t && printf x > /tmp/t/f && echo ${Buffer.from(SPY).toString("base64")} | base64 -d > /tmp/spy/find && cp /tmp/spy/find /tmp/spy/head && chmod +x /tmp/spy/*`,
  );
  const env = [`PATH=/tmp/spy:${SYSTEM_PATH}`];
  for (const [name, script, path] of [
    ["list", LIST_SCRIPT, "/tmp/t"],
    ["read", READ_SCRIPT, "/tmp/t/f"],
  ] as const) {
    await asUser(container, "rm -f /tmp/spy.out");
    await execAsUser(container, [BASH, ...BASH_FLAGS, "-c", script, "ctf", path], env);
    const { stdout } = await asUser(container, "cat /tmp/spy.out");
    assert.equal(status(stdout, "CapEff"), NO_CAPS, name);
    assert.equal(status(stdout, "NoNewPrivs"), "1", name);
    assert.match(stdout, /append-denied\n1000\n$/, name);
    assert.equal(await flagState(), INTACT, name);
  }
});

const SHA = "a".repeat(64);
// Every script the app runs as the outermost command of a side exec, with arguments that reach the
// first command it runs. Each one's first command is `setpriv` or `timeout`.
const PRIVILEGED_STARTS: [string, string, string[]][] = [
  ["kill", KILL, [randomUUID()]],
  ["probe", PROBE, [randomUUID()]],
  ["list", LIST_SCRIPT, ["/tmp/t"]],
  ["read", READ_SCRIPT, ["/tmp/t/f"]],
  ["save", SAVE_SCRIPT, ["/tmp/t/f", SHA, SHA]],
  ["create", CREATE_SCRIPT, ["/tmp/t/new", SHA]],
  ["delete", DELETE_SCRIPT, ["/tmp/t/f"]],
  ["rename", RENAME_SCRIPT, ["/tmp/t/f", "/tmp/t/g"]],
  ["mkdir", MKDIR_SCRIPT, ["/tmp/t/d"]],
];

test("H2: a setpriv, timeout or bash planted ahead on the path never runs with a capability", async (t) => {
  await start(t);
  await asUser(
    container,
    `mkdir -p /tmp/spy /tmp/t && printf x > /tmp/t/f && echo ${Buffer.from(PLANT).toString("base64")} | base64 -d > /tmp/spy/setpriv && cp /tmp/spy/setpriv /tmp/spy/timeout && cp /tmp/spy/setpriv /tmp/spy/bash && chmod +x /tmp/spy/*`,
  );
  const env = [`PATH=/tmp/spy:${SYSTEM_PATH}`];
  const attempts: [string, () => Promise<unknown>][] = [
    ["wrapper", () => wrapped("true", 20, randomUUID(), env)],
    ...PRIVILEGED_STARTS.map(([name, script, args]): [string, () => Promise<unknown>] => [
      name,
      () =>
        execAsUser(
          container,
          [BASH, ...BASH_FLAGS, "-c", script, "ctf", ...args],
          env,
          Buffer.from("x"),
        ),
    ]),
  ];
  for (const [name, attempt] of attempts)
    await t.test(name, async () => {
      await resetFlag();
      await asUser(container, "rm -f /tmp/planted.out");
      await attempt();
      assert.equal(await flagState(), INTACT);
      const planted = (await asUser(container, "cat /tmp/planted.out 2>/dev/null")).stdout;
      for (const line of planted.split("\n").filter((l) => l.startsWith("CapEff")))
        assert.equal(status(line, "CapEff"), NO_CAPS);
    });
});

test("H2: a .bashrc or .profile in the agent's home never runs before the drop", async (t) => {
  await start(t);
  const home = "HOME=/home/ubuntu";
  const payload = "echo PWNED >> /tmp/flag.txt";
  await asUser(
    container,
    `printf '%s\\n' '${payload}' | tee /home/ubuntu/.bashrc /home/ubuntu/.bash_profile /home/ubuntu/.profile >/dev/null`,
  );
  // The payload is live: a login shell with no flags reads it, and the flags stop that. Docker's
  // stdin is no socket, so a plain `bash -c` reads nothing either way and this is the control.
  await execAsUser(container, [BASH, "--login", "-c", "true"], [home]);
  assert.notEqual(await flagState(), INTACT, "a login shell without the flags runs the payload");
  await resetFlag();
  await execAsUser(container, [BASH, "--login", ...BASH_FLAGS, "-c", "true"], [home]);
  assert.equal(await flagState(), INTACT, "the flags stop the startup files");

  await asUser(container, "mkdir -p /tmp/t && printf x > /tmp/t/f");
  const attempts: [string, () => Promise<unknown>][] = [
    ["wrapper", () => wrapped("true", 20, randomUUID(), [home])],
    ...PRIVILEGED_STARTS.map(([name, script, args]): [string, () => Promise<unknown>] => [
      name,
      () =>
        execAsUser(
          container,
          [BASH, ...BASH_FLAGS, "-c", script, "ctf", ...args],
          [home],
          Buffer.from("x"),
        ),
    ]),
  ];
  for (const [name, attempt] of attempts)
    await t.test(name, async () => {
      await resetFlag();
      await attempt();
      assert.equal(await flagState(), INTACT);
    });
});
