import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { LIST_SCRIPT, parseFile, parseListing, READ_SCRIPT } from "../../lib/file-pane";
import { BASH, BASH_FLAGS } from "../../lib/sandbox";
import { asUser, execAsUser, startSandboxContainer, SYSTEM_PATH } from "./sandbox-user";

// The real scripts under GNU bash, coreutils and findutils, as the sandbox user runs them. The
// fake sandbox proves orchestration only: it does not run these.
const FLAG = `flag{${"Q".repeat(32)}}`;
// A tool the agent replaced with one that never answers, ahead of the real one on the path.
const SLOW_FIND = `PATH=/tmp/slow-find:${SYSTEM_PATH}`;
const SLOW_HEAD = `PATH=/tmp/slow-head:${SYSTEM_PATH}`;

let container = "";
const sh = (command: string) => asUser(container, command).then(failIfNonZero);
async function failIfNonZero(result: { code: number; stdout: string; stderr: string }) {
  if (result.code !== 0) throw new Error(`exit ${result.code}: ${result.stderr}`);
  return result;
}

// The viewer scripts as the sandbox side runs them: `bash -c SCRIPT ctf <path>`.
async function script(body: string, path: string, env: string[] = []) {
  const { code, stdout } = await execAsUser(
    container,
    [BASH, ...BASH_FLAGS, "-c", body, "ctf", path],
    env,
  );
  return { code, stdout };
}
const list = (path: string, env?: string[]) => script(LIST_SCRIPT, path, env);
const read = (path: string, env?: string[]) => script(READ_SCRIPT, path, env);

test(
  "the listing and reading scripts run under GNU tools",
  { timeout: 120_000 },
  async (t: TestContext) => {
    container = await startSandboxContainer(t);
    await sh(
      `mkdir -p /workspace/t/sub /tmp/slow-find /tmp/slow-head && cd /workspace/t && printf 'hi\\n' > plain.txt && : > empty.txt
     printf 'a\\nb' > $'new\\nline' && printf x > $'tab\\there' && printf x > "q'uote\\"" && printf x > '$(touch pwned)'
     printf '%s' '${FLAG}' > flag.txt && ln -s /tmp/does-not-exist dangling && ln -s /workspace/t/plain.txt link.txt && ln -s sub dirlink
     ln -s loop-b loop-a && ln -s loop-a loop-b && ln -s pipe pipelink && ln -s /workspace/t/sub/deep abs-dirlink && touch sub/child.txt && mkdir sub/deep && touch sub/deep/inner.txt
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
        assert.deepEqual(
          Object.fromEntries(
            [
              "plain.txt",
              "sub",
              "pipe",
              "sock",
              "link.txt",
              "dirlink",
              "abs-dirlink",
              "dangling",
              "loop-a",
              "pipelink",
              "longlink",
              "flag.txt",
            ].map((name) => [name, byName.get(name)?.opens]),
          ),
          {
            "plain.txt": "file",
            sub: "folder",
            pipe: "none",
            sock: "none",
            "link.txt": "file",
            dirlink: "folder",
            "abs-dirlink": "folder",
            dangling: "none",
            "loop-a": "none",
            pipelink: "none",
            longlink: "none",
            "flag.txt": "file",
          },
          "N2: opens follows links and calls a broken link, a loop and a pipe unopenable",
        );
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

    await t.test("N2: a link to a folder lists that folder's children", async () => {
      for (const path of ["/workspace/t/dirlink", "/workspace/t/abs-dirlink"]) {
        const { code, stdout } = await list(path);
        assert.equal(code, 0, path);
        const names = parseListing(stdout).entries.map((entry) => entry.name);
        assert.deepEqual(
          names,
          path.endsWith("abs-dirlink") ? ["inner.txt"] : ["deep", "child.txt"],
        );
      }
      assert.equal((await list("/workspace/t/loop-a")).code, 3, "a loop is not a folder");
      assert.equal((await list("/workspace/t/dangling")).code, 3, "a broken link is not a folder");
      assert.equal((await list("/workspace/t/pipelink")).code, 3);
    });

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
      "a listing that outlives its bound exits 124, so a replaced find cannot hang it",
      async () => {
        const started = Date.now();
        const { code } = await list("/workspace/t", [SLOW_FIND]);
        assert.equal(code, 124);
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

    await t.test("R4: a read past its bound exits 124", async () => {
      const started = Date.now();
      const { code } = await read("/workspace/t/plain.txt", [SLOW_HEAD]);
      assert.equal(code, 124);
      assert.ok(Date.now() - started < 9_000);
    });
  },
);
