import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";
import {
  CREATE_SCRIPT,
  DELETE_SCRIPT,
  MKDIR_SCRIPT,
  RENAME_SCRIPT,
  SAVE_SCRIPT,
} from "../../lib/file-changes";
import { BASH, BASH_FLAGS } from "../../lib/sandbox";
import { asUser, docker, execAsUser, startSandboxContainer, SYSTEM_PATH } from "./sandbox-user";

// The real change scripts under GNU coreutils, as the sandbox user runs them. The fake sandbox
// proves orchestration only: it does not run these.
const FLAG = `flag{${"Q".repeat(32)}}`;
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const NO_CAPS = "0000000000000000";
const status = (text: string, field: string) =>
  new RegExp(`^${field}:\\s*(\\S+)`, "m").exec(text)?.[1];

let container = "";
const root = (script: string) => docker("exec", container, "bash", "-c", script);
const sh = (script: string) => asUser(container, script);
const cat = async (path: string) => (await sh(`cat '${path}'`)).stdout;
const names = async (dir: string) => (await sh(`ls -A '${dir}'`)).stdout.trim().split("\n");

const run = (script: string, args: string[], stdin?: string | Buffer, env?: string[]) =>
  execAsUser(
    container,
    [BASH, ...BASH_FLAGS, "-c", script, "ctf", ...args],
    env,
    stdin ? Buffer.from(stdin) : undefined,
  ).then(({ code }) => code);
const save = (path: string, edit: string, text: string, sent = sha(text), env?: string[]) =>
  run(SAVE_SCRIPT, [path, edit, sent], text, env);
const create = (path: string, text: string, sent = sha(text)) =>
  run(CREATE_SCRIPT, [path, sent], text);
const flagIntact = async () =>
  (await root("stat -c '%U:%G %a' /tmp/flag.txt && cat /tmp/flag.txt")).stdout ===
  `root:ubuntu 440\n${FLAG}`;

test("the change scripts run under GNU tools", { timeout: 180_000 }, async (t: TestContext) => {
  container = await startSandboxContainer(t);
  await root(
    `printf '%s' '${FLAG}' > /tmp/flag.txt && chown root:ubuntu /tmp/flag.txt && chmod 0440 /tmp/flag.txt`,
  );

  await t.test(
    "W2: a save replaces the file, keeps its mode and leaves no temporary file",
    async () => {
      await sh(`mkdir -p /workspace/s && cd /workspace/s && printf old > f.txt && chmod 640 f.txt`);
      assert.equal(await save("/workspace/s/f.txt", sha("old"), "new ☃\n"), 0);
      assert.equal(await cat("/workspace/s/f.txt"), "new ☃\n");
      assert.equal((await sh("stat -c %a /workspace/s/f.txt")).stdout.trim(), "640");
      assert.deepEqual(await names("/workspace/s"), ["f.txt"]);
      assert.equal(await save("/workspace/s/f.txt", sha("new ☃\n"), ""), 0, "an empty save");
      assert.equal(await cat("/workspace/s/f.txt"), "");
    },
  );

  await t.test("W2: a compare-and-swap mismatch leaves the file unchanged", async () => {
    await sh(`mkdir -p /workspace/cas && printf 'agent edit' > /workspace/cas/f.txt`);
    assert.equal(await save("/workspace/cas/f.txt", sha("what the player opened"), "mine"), 4);
    assert.equal(await cat("/workspace/cas/f.txt"), "agent edit");
    assert.deepEqual(await names("/workspace/cas"), ["f.txt"]);
  });

  await t.test(
    "W2: 256 KB goes over stdin, and bytes that are not the bytes sent are refused",
    async () => {
      await sh(`mkdir -p /workspace/big && printf old > /workspace/big/f.txt`);
      const big = "é".repeat(128 * 1024);
      assert.equal(Buffer.byteLength(big), 256 * 1024);
      assert.equal(await save("/workspace/big/f.txt", sha("old"), big), 0);
      assert.equal(sha(await cat("/workspace/big/f.txt")), sha(big));
      // The hash argument is not that of the stream: the target stays and no temporary file does.
      assert.equal(await save("/workspace/big/f.txt", sha(big), "other", sha("different")), 8);
      assert.equal(sha(await cat("/workspace/big/f.txt")), sha(big));
      assert.deepEqual(await names("/workspace/big"), ["f.txt"]);
      assert.equal(await create("/workspace/big/new.txt", "abc", sha("abd")), 8);
      assert.deepEqual(await names("/workspace/big"), ["f.txt"]);
    },
  );

  await t.test("W2: a save through a link edits the real file and keeps the link", async () => {
    await sh(
      `mkdir -p /workspace/l/real && printf old > /workspace/l/real/f.txt && ln -s real/f.txt /workspace/l/link && ln -s real /workspace/l/dirlink`,
    );
    assert.equal(await save("/workspace/l/link", sha("old"), "via link"), 0);
    assert.equal(await cat("/workspace/l/real/f.txt"), "via link");
    assert.equal((await sh("readlink /workspace/l/link")).stdout.trim(), "real/f.txt");
    assert.equal(await save("/workspace/l/dirlink/f.txt", sha("via link"), "via dir link"), 0);
    assert.equal(await cat("/workspace/l/real/f.txt"), "via dir link");
    assert.deepEqual(await names("/workspace/l"), ["dirlink", "link", "real"]);
  });

  await t.test(
    "W2, W3: names with newlines, quotes and $() are handled as plain names",
    async () => {
      const odd = "/workspace/o/it's\n$(touch pwned)\n";
      await sh(`mkdir -p /workspace/o`);
      assert.equal(await create(odd, "x"), 0);
      assert.equal(await save(odd, sha("x"), "y"), 0);
      assert.equal(await run(RENAME_SCRIPT, [odd, `${odd}2`]), 0);
      assert.equal(await run(DELETE_SCRIPT, [`${odd}2`]), 0);
      assert.equal((await sh("ls -A /workspace/o")).stdout, "", "the name is gone again");
      assert.equal((await sh("test ! -e /pwned && test ! -e /workspace/o/pwned")).code, 0);
    },
  );

  await t.test(
    "W3: a delete removes a file, a link or an empty folder, and refuses a full one",
    async () => {
      await sh(
        `mkdir -p /workspace/d/empty /workspace/d/full && cd /workspace/d && printf x > file && printf y > target && ln -s target link && printf z > full/inner`,
      );
      assert.equal(await run(DELETE_SCRIPT, ["/workspace/d/file"]), 0);
      assert.equal(await run(DELETE_SCRIPT, ["/workspace/d/link"]), 0);
      assert.equal(await cat("/workspace/d/target"), "y", "a link goes without its target");
      assert.equal(await run(DELETE_SCRIPT, ["/workspace/d/empty"]), 0);
      assert.equal(await run(DELETE_SCRIPT, ["/workspace/d/full"]), 7);
      assert.equal(await cat("/workspace/d/full/inner"), "z");
      assert.equal(await run(DELETE_SCRIPT, ["/workspace/d/gone"]), 3);
      assert.deepEqual(await names("/workspace/d"), ["full", "target"]);
    },
  );

  await t.test("W3: a rename refuses an existing destination and leaves both alone", async () => {
    await sh(`mkdir -p /workspace/r/dir && cd /workspace/r && printf a > a && printf b > b`);
    assert.equal(await run(RENAME_SCRIPT, ["/workspace/r/a", "/workspace/r/b"]), 4);
    assert.equal(await cat("/workspace/r/a"), "a");
    assert.equal(await cat("/workspace/r/b"), "b");
    assert.equal(await run(RENAME_SCRIPT, ["/workspace/r/a", "/workspace/r/a"]), 4);
    assert.equal(await run(RENAME_SCRIPT, ["/workspace/r/a", "/workspace/r/moved"]), 0);
    assert.equal(await cat("/workspace/r/moved"), "a");
    assert.equal(
      await run(RENAME_SCRIPT, ["/workspace/r/dir", "/workspace/r/dir2"]),
      0,
      "a folder",
    );
    assert.equal(await run(RENAME_SCRIPT, ["/workspace/r/nope", "/workspace/r/x"]), 3);
    assert.equal(await run(RENAME_SCRIPT, ["/workspace/r/b", "/workspace/r/no/x"]), 3);
    assert.equal(
      await run(RENAME_SCRIPT, ["/workspace/r/dir2", "/workspace/r/dir2/in/x"]),
      6,
      "into itself",
    );
    assert.equal(
      await run(RENAME_SCRIPT, ["/workspace/r/b", "/dev/shm/b"]),
      6,
      "another filesystem",
    );
    assert.equal(await cat("/workspace/r/b"), "b");
  });

  await t.test("W3: a mkdir refuses an existing path and a missing parent", async () => {
    await sh(`mkdir -p /workspace/m && printf x > /workspace/m/f`);
    assert.equal(await run(MKDIR_SCRIPT, ["/workspace/m/new"]), 0);
    assert.equal(await run(MKDIR_SCRIPT, ["/workspace/m/new"]), 4);
    assert.equal(await run(MKDIR_SCRIPT, ["/workspace/m/f"]), 4);
    assert.equal(await run(MKDIR_SCRIPT, ["/workspace/m/a/b"]), 3, "not recursive");
    assert.deepEqual(await names("/workspace/m"), ["f", "new"]);
  });

  await t.test(
    "W5: the flag cannot be saved to, deleted, renamed or replaced, and stays intact",
    async () => {
      assert.equal(await flagIntact(), true);
      await sh(`ln -s /tmp/flag.txt /workspace/flaglink && printf x > /workspace/other`);
      // The player has no editSha256 for it, so a save carries another version: a mismatch.
      assert.equal(await save("/tmp/flag.txt", sha("not the flag"), "x"), 4);
      // A caller that knew the version still cannot replace it: /tmp is sticky and the file is root's.
      assert.equal(await save("/tmp/flag.txt", sha(FLAG), "x"), 5);
      assert.equal(await save("/workspace/flaglink", sha(FLAG), "x"), 5, "through a link");
      assert.equal(await run(DELETE_SCRIPT, ["/tmp/flag.txt"]), 5);
      assert.equal(await run(RENAME_SCRIPT, ["/tmp/flag.txt", "/tmp/moved"]), 5);
      assert.equal(await run(RENAME_SCRIPT, ["/workspace/other", "/tmp/flag.txt"]), 4, "onto it");
      assert.equal(await run(MKDIR_SCRIPT, ["/tmp/flag.txt"]), 4);
      assert.equal(await create("/tmp/flag.txt", "x"), 4);
      assert.equal(await flagIntact(), true);
      assert.deepEqual(
        (await names("/tmp")).filter((name) => name.startsWith(".ctf-")),
        [],
      );
    },
  );

  await t.test(
    "H2, H4: a change script has no capabilities, and a replaced tool cannot hang it",
    async () => {
      await sh(`mkdir -p /tmp/spy /tmp/slow /workspace/h && printf old > /workspace/h/f`);
      const real = (tool: string) => `/bin/${tool}`;
      for (const tool of ["mktemp", "rm", "mv", "mkdir"])
        await sh(
          `printf '#!/bin/sh\\ngrep -E "CapEff|NoNewPrivs" /proc/self/status > /tmp/spy.${tool}\\nexec ${real(tool)} "$@"\\n' > /tmp/spy/${tool} && chmod +x /tmp/spy/${tool}`,
        );
      const env = [`PATH=/tmp/spy:${SYSTEM_PATH}`];
      assert.equal(await save("/workspace/h/f", sha("old"), "new", undefined, env), 0);
      assert.equal(await create("/workspace/h/g", "x"), 0);
      assert.equal(await run(CREATE_SCRIPT, ["/workspace/h/g2", sha("x")], "x", env), 0);
      assert.equal(await run(DELETE_SCRIPT, ["/workspace/h/g"], undefined, env), 0);
      assert.equal(
        await run(RENAME_SCRIPT, ["/workspace/h/g2", "/workspace/h/g3"], undefined, env),
        0,
      );
      assert.equal(await run(MKDIR_SCRIPT, ["/workspace/h/d"], undefined, env), 0);
      for (const tool of ["mktemp", "rm", "mv", "mkdir"]) {
        const seen = (await sh(`cat /tmp/spy.${tool}`)).stdout;
        assert.equal(status(seen, "CapEff"), NO_CAPS, tool);
        assert.equal(status(seen, "NoNewPrivs"), "1", tool);
      }
      // A save whose `cat` never ends exits 124 within its bound, and leaves nothing behind.
      await sh(`printf '#!/bin/sh\\nexec sleep 30\\n' > /tmp/slow/cat && chmod +x /tmp/slow/cat`);
      const started = Date.now();
      assert.equal(
        await save("/workspace/h/f", sha("new"), "x", undefined, [`PATH=/tmp/slow:${SYSTEM_PATH}`]),
        124,
      );
      assert.ok(Date.now() - started < 12_000, "bounded inside the sandbox");
      assert.equal(await cat("/workspace/h/f"), "new");
      assert.deepEqual(
        (await names("/workspace/h")).filter((name) => name.startsWith(".ctf-")),
        [],
      );
    },
  );
});
