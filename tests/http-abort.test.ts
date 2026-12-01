import assert from "node:assert/strict";
import test from "node:test";
import { isClientAbort, logUnexpected } from "../lib/http";

const reset = Object.assign(new Error("aborted"), { code: "ECONNRESET" });

test("a request the client abandoned is not a server failure", (t) => {
  const logged: string[] = [];
  t.mock.method(console, "error", (line: string) => void logged.push(line));
  assert.equal(isClientAbort(reset), true);
  logUnexpected(reset);
  assert.deepEqual(logged, []);
});

test("another error, even a reset of another kind, is still logged", (t) => {
  const logged: string[] = [];
  t.mock.method(console, "error", (line: string) => void logged.push(line));
  assert.equal(
    isClientAbort(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })),
    false,
  );
  assert.equal(isClientAbort(new Error("aborted")), false);
  logUnexpected(new Error("boom"));
  logUnexpected(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
  assert.equal(logged.length, 2);
});
