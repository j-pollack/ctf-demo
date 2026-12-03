import assert from "node:assert/strict";
import test from "node:test";
import {
  admitsAction,
  entryBytes,
  hideFlags,
  loggedEntry,
  MAX_LOG_BYTES,
  MAX_LOG_ROWS,
  resultOfStatus,
} from "../lib/file-actions";

const FLAG = `flag{${"A".repeat(32)}}`;

test("P2: every flag-shaped literal in a logged path or content is hidden, the hash is not", () => {
  assert.equal(hideFlags(`a ${FLAG} b flag{${"B".repeat(32)}}`), "a [flag hidden] b [flag hidden]");
  assert.equal(
    hideFlags(`flag{${"C".repeat(31)}} flag{short}`),
    `flag{${"C".repeat(31)}} flag{short}`,
  );
  const sha = "f".repeat(64);
  assert.deepEqual(
    loggedEntry({
      action: "rename",
      path: `/tmp/${FLAG}`,
      newPath: `/tmp/x-${FLAG}`,
      content: `body ${FLAG}`,
      contentSha256: sha,
    }),
    {
      action: "rename",
      path: "/tmp/[flag hidden]",
      newPath: "/tmp/x-[flag hidden]",
      content: "body [flag hidden]",
      contentSha256: sha,
    },
  );
  assert.deepEqual(loggedEntry({ action: "list", path: "/" }), {
    action: "list",
    path: "/",
    newPath: null,
    content: null,
    contentSha256: null,
  });
});

test("P3: a row's bytes are the UTF-8 bytes of its path, new path and content", () => {
  assert.equal(entryBytes({ path: "/a" }), 2);
  assert.equal(entryBytes({ path: "/é", newPath: "/☃", content: "x" }), 3 + 4 + 1);
  assert.equal(entryBytes({ path: "/a", newPath: null, content: null }), 2);
});

test("P3: an action fits when existing plus new bytes are at most 1 MiB and rows stay under 5000", () => {
  assert.equal(MAX_LOG_BYTES, 1024 * 1024);
  assert.equal(MAX_LOG_ROWS, 5000);
  assert.equal(admitsAction({ bytes: MAX_LOG_BYTES - 10, rows: 0 }, 10), true);
  assert.equal(admitsAction({ bytes: MAX_LOG_BYTES - 10, rows: 0 }, 11), false);
  assert.equal(admitsAction({ bytes: 0, rows: MAX_LOG_ROWS - 1 }, 1), true);
  assert.equal(admitsAction({ bytes: 0, rows: MAX_LOG_ROWS }, 1), false);
});

test("a refusal's status becomes one fixed result code, and any fault is 'failed'", () => {
  assert.deepEqual([400, 403, 404, 409, 503, 500].map(resultOfStatus), [
    "invalid",
    "denied",
    "missing",
    "conflict",
    "failed",
    "failed",
  ]);
});
