import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const config = JSON.parse(readFileSync("vercel.json", "utf8")) as {
  functions?: Record<string, { supportsCancellation?: boolean }>;
};

// Vercel passes a client's disconnect to request.signal only where cancellation is enabled. Without
// it a closed tab leaves its run stream polling the database until the stream's own lifetime ends.
// The prompt and continue routes must outlive their callers, so only the stream opts in.
test("only the run stream route is cancelled when its client disconnects", () => {
  assert.deepEqual(config.functions, {
    "app/api/games/*/stream/route.ts": { supportsCancellation: true },
  });
});
