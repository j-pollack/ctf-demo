import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { LIST_SCRIPT, parseFile, parseListing, READ_SCRIPT } from "../../lib/file-pane";

// The real scripts under GNU bash, coreutils and findutils, as in the sandbox image. The fake
// sandbox proves orchestration only: it does not run these.
const IMAGE = "ctf-flag-read-sprite:2";
const run = promisify(execFile);
const container = `file-pane-${randomBytes(4).toString("hex")}`;
const FLAG = `flag{${"Q".repeat(32)}}`;
const SYSTEM_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
// A tool the agent replaced with one that never answers, ahead of the real one on the path.
const SLOW_FIND = `PATH=/tmp/slow-find:${SYSTEM_PATH}`;
const SLOW_HEAD = `PATH=/tmp/slow-head:${SYSTEM_PATH}`;

async function docker(...args: string[]) {
  return run("docker", args, { maxBuffer: 16 << 20 });
}
const sh = (command: string) => docker("exec", "-u", "ubuntu", container, "bash", "-c", command);

async function script(body: string, path: string, env: string[] = []) {
  try {
    const { stdout } = await docker(
      "exec",
      "-u",
      "ubuntu",
      ...env.flatMap((value) => ["-e", value]),
      container,
      "bash",
      "-c",
      body,
      "ctf",
      path,
    );
    return { code: 0, stdout };
  } catch (error) {
    const failed = error as { code?: unknown; stdout?: string };
    if (typeof failed.code !== "number") throw error;
    return { code: failed.code, stdout: failed.stdout ?? "" };
  }
}
const list = (path: string, env?: string[]) => script(LIST_SCRIPT, path, env);
const read = (path: string, env?: string[]) => script(READ_SCRIPT, path, env);

test(
  "the listing and reading scripts run under GNU tools",
  { timeout: 120_000 },
  async (t: TestContext) => {
    await docker(
      "run",
      "-d",
      "--rm",
      "--pull=never",
      "--network",
      "none",
      "--name",
      container,
      IMAGE,
      "sleep",
      "infinity",
    );
    t.after(() => docker("rm", "-f", container).catch(() => undefined));
    await docker(
      "exec",
      container,
      "bash",
      "-c",
      "mkdir -p /workspace && chown ubuntu:ubuntu /workspace",
    );
    await sh(
      `mkdir -p /workspace/t/sub /tmp/slow-find /tmp/slow-head && cd /workspace/t && printf 'hi\\n' > plain.txt && : > empty.txt
     printf 'a\\nb' > $'new\\nline' && printf x > $'tab\\there' && printf x > "q'uote\\"" && printf x > '$(touch pwned)'
     printf '%s' '${FLAG}' > flag.txt && ln -s /tmp/does-not-exist dangling && ln -s /workspace/t/plain.txt link.txt && ln -s sub dirlink
     mkfifo pipe && head -c 300000 /dev/zero | tr '\\0' 'a' > big.txt && printf '\\0\\1\\2' > bin.dat && ln -s $(head -c 4000 /dev/zero | tr '\\0' 't') longlink
     python3 -c "import socket;socket.socket(socket.AF_UNIX).bind('sock')" && mkdir locked && printf secret > locked/file && chmod 000 locked
     printf '#!/bin/sh\\nexec sleep 30\\n' > /tmp/slow-find/find && cp /tmp/slow-find/find /tmp/slow-head/head && chmod +x /tmp/slow-find/find /tmp/slow-head/head`,
    );

    await t.test(
      "L1, L5: a folder lists every kind, and odd names come back unchanged",
      async () => {
        const { code, stdout } = await list("/workspace/t");
        assert.equal(code, 0);
        const { entries, truncated } = parseListing(stdout);
        assert.equal(truncated, false);
        const byName = new Map(entries.map((entry) => [entry.name, entry]));
        for (const name of [
          "new\nline",
          "tab\there",
          `q'uote"`,
          "$(touch pwned)",
          "plain.txt",
          "empty.txt",
        ])
          assert.equal(byName.get(name)?.kind, "file", JSON.stringify(name));
        assert.equal(byName.get("sub")?.kind, "dir");
        assert.equal(byName.get("pipe")?.kind, "other");
        assert.deepEqual(
          [byName.get("link.txt")?.kind, byName.get("link.txt")?.target],
          ["link", "/workspace/t/plain.txt"],
        );
        assert.equal(byName.get("dirlink")?.kind, "link", "a link to a folder is not followed");
        assert.equal(byName.get("dangling")?.target, "/tmp/does-not-exist");
        assert.equal(byName.get("longlink")?.target?.length, 4000);
        assert.equal(byName.get("big.txt")?.size, 300000);
        assert.equal(
          entries.findIndex((entry) => entry.kind === "dir") <
            entries.findIndex((entry) => entry.kind === "file"),
          true,
        );
        await assert.rejects(sh("test -e /workspace/t/pwned"), "a name is never run as shell");
      },
    );

    await t.test("L2: a folder of more than 1000 entries lists 1000 and says so", async () => {
      await sh("mkdir /workspace/many && cd /workspace/many && seq 1 1005 | xargs touch");
      const { code, stdout } = await list("/workspace/many");
      assert.equal(code, 0);
      const { entries, truncated } = parseListing(stdout);
      assert.equal(entries.length, 1000);
      assert.equal(truncated, true);
    });

    await t.test(
      "L3: a missing path, a file and a locked folder each get their own exit",
      async () => {
        assert.equal((await list("/workspace/nope")).code, 3);
        assert.equal((await list("/workspace/t/plain.txt")).code, 3);
        assert.equal(
          (await list("/workspace/t/dirlink")).code,
          0,
          "a link to a folder opens as that folder",
        );
        assert.equal((await list("/workspace/t/locked")).code, 5);
        assert.equal((await list("/proc/self/fd")).code, 0);
      },
    );

    await t.test(
      "a listing that outlives its bound exits 4, so a replaced find cannot hang it",
      async () => {
        const started = Date.now();
        const { code } = await list("/workspace/t", [SLOW_FIND]);
        assert.equal(code, 4);
        assert.ok(Date.now() - started < 9_000, "bounded inside the sandbox");
      },
    );

    await t.test("R1: a file reads as its size and its bytes, a flag included", async () => {
      const { code, stdout } = await read("/workspace/t/flag.txt");
      assert.equal(code, 0);
      assert.deepEqual(parseFile(stdout), {
        size: 38,
        truncated: false,
        binary: false,
        content: "[flag hidden]",
      });
      assert.equal(parseFile((await read("/workspace/t/empty.txt")).stdout).content, "");
      assert.equal(parseFile((await read("/workspace/t/new\nline")).stdout).content, "a\nb");
      assert.equal(parseFile((await read("/workspace/t/link.txt")).stdout).content, "hi\n");
      assert.equal(parseFile((await read("/workspace/t/bin.dat")).stdout).binary, true);
    });

    await t.test(
      "R2: a larger file is read to 256 KB plus one byte, and the size is the file's",
      async () => {
        const { stdout } = await read("/workspace/t/big.txt");
        const result = parseFile(stdout);
        assert.equal(result.size, 300000);
        assert.equal(result.truncated, true);
        assert.equal(result.content?.length, 256 * 1024);
        assert.equal(Buffer.from(stdout.split(" ")[1], "base64").length, 256 * 1024 + 1);
      },
    );

    await t.test(
      "R4: a pipe, a device, a folder and a socket are refused without blocking",
      async () => {
        const started = Date.now();
        for (const path of [
          "/workspace/t/pipe",
          "/workspace/t/sock",
          "/dev/null",
          "/dev/zero",
          "/workspace/t/sub",
          "/workspace/t/dirlink",
          "/",
        ])
          assert.equal((await read(path)).code, 6, path);
        assert.ok(Date.now() - started < 8_000, "nothing waited on a pipe");
        assert.equal((await read("/workspace/t/dangling")).code, 3);
        assert.equal((await read("/workspace/nope")).code, 3);
        assert.equal(
          (await read("/workspace/t/locked/file")).code,
          3,
          "a file in a locked folder is not there",
        );
      },
    );

    await t.test("R4: a read past its bound exits 4", async () => {
      const started = Date.now();
      const { code } = await read("/workspace/t/plain.txt", [SLOW_HEAD]);
      assert.equal(code, 4);
      assert.ok(Date.now() - started < 9_000);
    });
  },
);
