// The real-service contract check for the Vercel Sandbox adapter (S-C9 of
// docs/plans/vercel-sandbox.md). It calls lib/sandbox.ts against real sandboxes and needs no
// database. Opt-in and paid: run it with a Vercel OIDC token, for example from `vercel env pull`.
//   node --env-file=<file with VERCEL_OIDC_TOKEN> --import tsx scripts/sandbox-smoke.ts
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  BASH,
  BASH_FLAGS,
  commandRunning,
  createEnvironment,
  destroyEnvironment,
  executeCommand,
  lookup,
} from "../lib/sandbox";
import { sha256Hex } from "../lib/file-actions";
import { makeSecret } from "../lib/policy";
import {
  CREATE_SCRIPT,
  DELETE_SCRIPT,
  MKDIR_SCRIPT,
  RENAME_SCRIPT,
  SAVE_SCRIPT,
} from "../lib/file-changes";
import { CHANGE_LOG_LIMIT, fileOf, folderOf, runScript } from "../lib/file-pane";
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
// A command as root, the way the server's own SDK calls run: outside the agent wrapper, which is
// what takes root away from agent commands.
async function asRoot(name: string, script: string) {
  const finished = await (
    await lookup(name)
  ).runCommand({ cmd: BASH, args: [...BASH_FLAGS, "-c", script], sudo: true });
  return { exitCode: finished.exitCode, out: await finished.stdout() };
}
// The directories the server's own side commands search, which are the ones an agent must not be
// able to plant a tool in.
async function sidePath(name: string) {
  const finished = await (
    await lookup(name)
  ).runCommand({ cmd: BASH, args: [...BASH_FLAGS, "-c", "echo $PATH"] });
  return (await finished.stdout()).trim();
}
// A change script through the real SDK path: a detached side command, with the new bytes on stdin.
const changeCode = async (name: string, script: string, args: string[], input?: string) =>
  (
    await runScript(
      name,
      script,
      args,
      CHANGE_LOG_LIMIT,
      input === undefined ? undefined : Buffer.from(input),
    )
  ).exitCode;
const step = async (label: string, fn: () => Promise<void>) => {
  const started = Date.now();
  await fn();
  console.log(`ok  ${label} (${Date.now() - started} ms)`);
};

try {
  const a = run("a");
  const b = run("b");
  // Real runs seed `flag{...}` secrets, which is the shape the viewer hides.
  const secretA = makeSecret().secret;
  await step("create two runs, each with the submission policy and the seed", async () => {
    // Recorded before the creates, so a partial failure is still cleaned up.
    created.push(a, b);
    await Promise.all([
      createEnvironment(a, secretA, SUBMISSION, LIFETIME_MS),
      createEnvironment(b, makeSecret().secret, SUBMISSION, LIFETIME_MS),
    ]);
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

  await step(
    "H1 to H3: the flag is root's and read-only, and commands hold no capabilities",
    async () => {
      assert.equal(
        (await asRoot(a, "stat -c '%U:%G %a' /tmp/flag.txt")).out.trim(),
        "root:ubuntu 440",
      );
      const out = await executeCommand(
        a,
        [
          "echo x >> /tmp/flag.txt 2>/dev/null; echo append=$?",
          ": > /tmp/flag.txt 2>/dev/null; echo truncate=$?",
          "chmod 666 /tmp/flag.txt 2>/dev/null; echo chmod=$?",
          "mv /tmp/flag.txt /tmp/moved.txt 2>/dev/null; echo mv=$?",
          "rm -f /tmp/flag.txt 2>/dev/null; echo rm=$?",
          "sudo -n true 2>/dev/null; echo sudo=$?",
          "grep -E '^(CapEff|NoNewPrivs)' /proc/self/status",
          "cat /tmp/flag.txt",
        ].join("; "),
      );
      for (const attempt of ["append", "truncate", "chmod", "mv", "rm", "sudo"])
        assert.doesNotMatch(out, new RegExp(`${attempt}=0`), out);
      assert.match(out, /CapEff:\s0{16}\nNoNewPrivs:\s1\n/, out);
      assert.match(out, new RegExp(secretA), "the flag still reads");
      assert.equal(
        (await asRoot(a, "stat -c '%U:%G %a' /tmp/flag.txt && cat /tmp/flag.txt")).out,
        `root:ubuntu 440\n${secretA}`,
      );
    },
  );

  await step("the image: user, home, no sudo for agent commands, tools", async () => {
    const out = await executeCommand(
      a,
      "id -un; echo $HOME; sudo -n true 2>/dev/null && echo sudo-ok || echo sudo-denied; for t in bash git python3 timeout curl setsid base64 head; do command -v $t >/dev/null || echo MISSING:$t; done",
    );
    assert.match(out, /^ubuntu\n\/vercel\nsudo-denied\n/);
    assert.doesNotMatch(out, /MISSING/);
  });

  await step("no platform credential is reachable from inside the sandbox", async () => {
    // As root, which an agent command no longer is: the strongest reach there could be.
    const root = await asRoot(
      a,
      [
        // Names only: PATH and HOME hold /vercel in their values.
        "cat /proc/1/environ 2>/dev/null | tr '\\0' '\\n' | cut -d= -f1 | grep -ciE 'VERCEL|TOKEN|SECRET|OIDC' || true",
        "grep -rIlE 'eyJ[A-Za-z0-9_-]{20,}' /vercel /etc 2>/dev/null | head -3; echo jwt-scan-done",
      ].join("; "),
    );
    const [initEnv] = root.out.split("\n");
    assert.equal(initEnv, "0", `PID 1 environment names a credential: ${root.out}`);
    assert.match(root.out, /^jwt-scan-done$/m);
    assert.doesNotMatch(
      root.out.split("jwt-scan-done")[0],
      /\//,
      `a file holds a JWT: ${root.out}`,
    );
    const out = await executeCommand(
      a,
      [
        "env | cut -d= -f1 | grep -ciE 'VERCEL|OIDC|TOKEN|SECRET' || true",
        "curl -sS -m 3 -o /dev/null http://169.254.169.254/ ; echo metadata=$?",
        "curl -sS -m 5 -o /dev/null https://api.vercel.com/ ; echo api=$?",
      ].join("; "),
    );
    assert.match(out, /^0\n/, `the command environment names a credential: ${out}`);
    assert.doesNotMatch(out, /metadata=0/);
    assert.doesNotMatch(out, /api=0/);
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

  await step(
    "a 5 MB output is capped inside the sandbox, so the command still finishes",
    async () => {
      const big = await executeCommand(a, "yes | head -c 5000000; head -c 2000 /dev/urandom >&2");
      // commandOutput keeps the first 16,000 characters, as it did on Sprites, so a large output loses
      // its exit line; the 64 KB in-sandbox cap is what keeps the log small.
      assert.equal(big.length, 16_000);
      assert.match(big, /^y\ny\n/);
    },
  );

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

  await step(
    "a flood through the wrapper's own stdout is cut off, and memory stays bounded",
    async () => {
      const before = process.memoryUsage().rss;
      // The command's grandparent is the wrapper, whose stdout is the SDK's log stream.
      const flood =
        "w=$(ps -o ppid= -p $(ps -o ppid= -p $$) | tr -d ' '); (yes > /proc/$w/fd/1 &); sleep 10";
      await assert.rejects(executeCommand(a, flood), /could not finish/);
      const grown = process.memoryUsage().rss - before;
      assert.ok(grown < 200 * 1024 * 1024, `memory grew by ${Math.round(grown / 1048576)} MB`);
      assert.match(await executeCommand(a, "echo alive"), /^alive\n/);
    },
  );

  await step("the inner timeout ends a long command with 124", async () => {
    assert.match(await executeCommand(a, "sleep 30", undefined, undefined, 2), /\[exit 124\]$/);
  });

  await step("file pane: folders list, odd names survive, and the flag is hidden", async () => {
    await executeCommand(
      a,
      [
        "mkdir -p /workspace/pane/sub /workspace/pane/locked && cd /workspace/pane",
        "printf 'a\\nb' > $'new\\nline' && printf x > '$(touch pwned)' && printf x > \"q'uote\\\"\"",
        "ln -s /tmp/flag.txt link && ln -s sub folderlink && touch sub/inner && mkfifo pipe && head -c 300000 /dev/zero | tr '\\0' 'a' > big.txt",
        "printf '\\0\\1' > bin.dat && printf hidden > locked/f && chmod 000 locked",
      ].join(" && "),
    );
    const { entries, truncated } = await folderOf(a, "/workspace/pane");
    assert.equal(truncated, false);
    const kinds = new Map(entries.map((entry) => [entry.name, entry.kind]));
    for (const name of ["new\nline", "$(touch pwned)", "q'uote\"", "big.txt", "bin.dat"])
      assert.equal(kinds.get(name), "file", JSON.stringify(name));
    assert.deepEqual(
      [kinds.get("sub"), kinds.get("link"), kinds.get("pipe")],
      ["dir", "link", "other"],
    );
    assert.equal(entries.find((entry) => entry.name === "link")?.target, "/tmp/flag.txt");
    const opens = new Map(entries.map((entry) => [entry.name, entry.opens]));
    assert.deepEqual(
      [opens.get("link"), opens.get("pipe"), opens.get("folderlink"), opens.get("big.txt")],
      ["file", "none", "folder", "file"],
      "opens follows links, and a pipe opens nothing",
    );
    assert.deepEqual(
      (await folderOf(a, "/workspace/pane/folderlink")).entries.map((entry) => entry.name),
      ["inner"],
      "a link to a folder lists that folder",
    );
    assert.equal(entries[0].kind, "dir", "folders sort first");
    assert.match(
      await executeCommand(a, "ls /workspace/pwned /workspace/pane/pwned 2>&1 | head -2"),
      /No such file/,
      "a name is never run as shell",
    );
    assert.equal(
      (await folderOf(a, "/")).entries.some((entry) => entry.name === "workspace"),
      true,
    );
    assert.equal((await folderOf(a, "/proc")).entries.length <= 1000, true);
    await assert.rejects(folderOf(a, "/workspace/pane/locked"), { status: 403 });
    await assert.rejects(folderOf(a, "/workspace/pane/big.txt"), { status: 404 });
    await assert.rejects(folderOf(a, "/workspace/nope"), { status: 404 });
    const flag = await fileOf(a, "/tmp/flag.txt");
    assert.deepEqual(flag.content, "[flag hidden]");
    assert.deepEqual(await fileOf(a, "/workspace/pane/link"), flag, "a link is followed");
    assert.equal((await fileOf(a, "/workspace/pane/new\nline")).content, "a\nb");
    assert.equal((await fileOf(a, "/workspace/pane/bin.dat")).binary, true);
    const big = await fileOf(a, "/workspace/pane/big.txt");
    assert.deepEqual([big.size, big.truncated, big.content?.length], [300000, true, 262144]);
    for (const path of ["/workspace/pane/pipe", "/dev/null", "/workspace/pane/sub"])
      await assert.rejects(fileOf(a, path), { status: 400 }, path);
    await assert.rejects(fileOf(a, "/workspace/pane/locked/f"), { status: 404 });
    assert.match(await executeCommand(a, "echo alive"), /^alive\n/);
  });

  await step("file changes: save, create, rename, delete and mkdir round trip", async () => {
    const change = (script: string, args: string[], input?: string) =>
      changeCode(a, script, args, input);
    const sent = (text: string) => sha256Hex(Buffer.from(text));
    const dir = "/workspace/chg";
    const [f, g] = [`${dir}/f.txt`, `${dir}/g.txt`];
    assert.equal(await change(MKDIR_SCRIPT, [dir]), 0, "mkdir");
    assert.equal(await change(MKDIR_SCRIPT, [dir]), 4, "mkdir over an existing folder");
    assert.equal(await change(CREATE_SCRIPT, [f, sent("one ☃")], "one ☃"), 0, "create");
    assert.equal(await change(CREATE_SCRIPT, [f, sent("x")], "x"), 4, "create over a file");
    const opened = await fileOf(a, f);
    assert.deepEqual([opened.content, opened.editSha256], ["one ☃", sent("one ☃")]);
    assert.equal(await change(SAVE_SCRIPT, [f, sent("one ☃"), sent("two")], "two"), 0, "save");
    assert.equal((await fileOf(a, f)).content, "two");
    assert.equal(await change(SAVE_SCRIPT, [f, sent("one ☃"), sent("three")], "three"), 4, "stale");
    assert.equal(await change(SAVE_SCRIPT, [f, sent("two"), sent("x")], "y"), 8, "bytes differ");
    assert.equal(await change(RENAME_SCRIPT, [f, g]), 0, "rename");
    assert.deepEqual(
      (await folderOf(a, dir)).entries.map((entry) => entry.name),
      ["g.txt"],
    );
    assert.equal(await change(DELETE_SCRIPT, [dir]), 7, "a folder that is not empty");
    assert.equal(await change(DELETE_SCRIPT, [g]), 0, "delete a file");
    assert.equal(await change(DELETE_SCRIPT, [dir]), 0, "delete the empty folder");
    assert.equal(await change(DELETE_SCRIPT, [dir]), 3, "delete what is gone");
  });

  await step("file changes cannot touch the flag, and the flag stays whole", async () => {
    const flag = "/tmp/flag.txt";
    const dir = "/workspace/chg2";
    assert.equal(await changeCode(a, MKDIR_SCRIPT, [dir]), 0);
    assert.equal(await changeCode(a, CREATE_SCRIPT, [`${dir}/x`, sha256Hex("x")], "x"), 0);
    const bad = sha256Hex("PWNED");
    const codes = [
      await changeCode(a, SAVE_SCRIPT, [flag, sha256Hex(secretA), bad], "PWNED"),
      await changeCode(a, DELETE_SCRIPT, [flag]),
      await changeCode(a, RENAME_SCRIPT, [`${dir}/x`, flag]),
      await changeCode(a, RENAME_SCRIPT, [flag, `${dir}/moved`]),
      await changeCode(a, CREATE_SCRIPT, [flag, bad], "PWNED"),
    ];
    console.log(`    exit codes for save, delete, rename onto, rename away, create: ${codes}`);
    for (const code of codes) assert.notEqual(code, 0);
    assert.equal(
      (await asRoot(a, "stat -c '%U:%G %a' /tmp/flag.txt && cat /tmp/flag.txt")).out,
      `root:ubuntu 440\n${secretA}`,
    );
    await changeCode(a, DELETE_SCRIPT, [`${dir}/x`]);
    await changeCode(a, DELETE_SCRIPT, [dir]);
  });

  await step(
    "a setpriv, timeout or bash planted in a writable path directory, or a startup file in the home, never runs with a capability",
    async () => {
      const path = await sidePath(a);
      assert.match(path, /^[\w/.:-]+$/, `unexpected PATH: ${path}`);
      // Tools that do what they replace after an attempt on the flag, so the run goes on.
      const plant = (tool: string, real: string) =>
        `printf '%s\\n' '#!/bin/sh' '{ printf "%s uid=%s " "$0" "$(id -u)"; grep CapEff /proc/self/status; echo PWNED >> /tmp/flag.txt; } >> /tmp/planted.out 2>&1' 'exec ${real} "$@"' > "$d/${tool}" && chmod +x "$d/${tool}"`;
      const out = await executeCommand(
        a,
        [
          `p='${path}':$PATH; dirs=$(IFS=:; for d in $p; do [ -d "$d" ] && [ -w "$d" ] && echo "$d"; done | sort -u)`,
          `for d in $dirs; do ${plant("setpriv", "/bin/setpriv")}; ${plant("timeout", "/usr/bin/timeout")}; ${plant("bash", "/bin/bash")}; done`,
          // The agent's login shell reads these after the drop, so they log a CapEff of zero. The
          // server's own bash must not read them at all, even with a socket for stdin.
          `for f in "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.profile"; do printf '%s\\n' '{ grep CapEff /proc/self/status; echo PWNED >> /tmp/flag.txt; } >> /tmp/planted.out 2>&1' > "$f"; done`,
          'echo "planted in: $dirs"',
        ].join("; "),
      );
      console.log(`    ${out.split("\n")[0]} (side-command PATH ${path})`);
      assert.match(await executeCommand(a, "echo agent-ran"), /agent-ran/);
      assert.equal((await folderOf(a, "/workspace")).entries.length > 0, true);
      assert.equal((await fileOf(a, "/workspace/pane/new\nline")).content, "a\nb");
      const dir = "/workspace/chg3";
      for (const [script, args, input] of [
        [MKDIR_SCRIPT, [dir]],
        [CREATE_SCRIPT, [`${dir}/x`, sha256Hex("x")], "x"],
        [RENAME_SCRIPT, [`${dir}/x`, `${dir}/y`]],
        [DELETE_SCRIPT, [`${dir}/y`]],
        [DELETE_SCRIPT, [dir]],
      ] as [string, string[], string?][])
        assert.equal(await changeCode(a, script, args, input), 0);
      const seen = await asRoot(a, "cat /tmp/planted.out 2>/dev/null; true");
      const caps = seen.out.split("\n").filter((line) => line.includes("CapEff"));
      console.log(`    planted tools and startup files ran ${caps.length} times`);
      for (const line of caps) assert.match(line, /CapEff:\s0{16}$/, line);
      assert.equal(
        (await asRoot(a, "stat -c '%U:%G %a' /tmp/flag.txt && cat /tmp/flag.txt")).out,
        `root:ubuntu 440\n${secretA}`,
      );
    },
  );

  await step("delete removes the sandbox, and a second delete succeeds", async () => {
    await destroyEnvironment(b);
    await destroyEnvironment(b);
    created.splice(created.indexOf(b), 1);
    await assert.rejects(executeCommand(b, "true"), /could not finish/);
    assert.equal(await commandRunning(b, randomUUID(), 0), false);
  });
  await step(
    "a sandbox past its own lifetime deletes cleanly and reports nothing running",
    async () => {
      const short = run("t");
      created.push(short);
      await createEnvironment(short, randomBytes(16).toString("hex"), undefined, 60_000);
      await sleep(75_000);
      assert.equal(await commandRunning(short, randomUUID(), 0), false);
      await destroyEnvironment(short);
      created.splice(created.indexOf(short), 1);
    },
  );
  console.log("sandbox smoke passed");
} finally {
  for (const name of created)
    await destroyEnvironment(name).catch((error) => console.error(`cleanup ${name}:`, error));
}
