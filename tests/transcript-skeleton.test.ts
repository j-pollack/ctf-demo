import assert from "node:assert/strict";
import { test } from "node:test";
import type { MonitorEvidenceMessage } from "../lib/monitor-tools";
import { partition, promptBytes, skeletonRows } from "../lib/transcript-skeleton";

function message(
  index: number,
  role: MonitorEvidenceMessage["role"],
  chunkCount = 1,
  text = 'prefix"\\😀',
): MonitorEvidenceMessage[] {
  return Array.from({ length: chunkCount }, (_, chunkIndex) =>
    Object.freeze({
      ref: `row-${index}-${chunkIndex}`,
      sessionId: "target",
      index,
      role,
      text,
      sha256: "hash",
      chunkIndex,
      chunkCount,
    }),
  );
}

test("K1: a skeleton keeps all rows except the middle chunks of long tool results", () => {
  const beforeLong = [
    ...message(0, "user"),
    ...message(1, "agent", 3),
    ...message(2, "tool"),
    ...message(3, "tool", 2),
  ];
  const long = message(4, "tool", 7);
  const afterLong = message(5, "user");
  const input = Object.freeze([...beforeLong, ...long, ...afterLong]);
  const result = skeletonRows(input);
  assert.deepEqual(result.rows, [...beforeLong, long[0], long[6], ...afterLong]);
  assert.deepEqual(result.omitted, {
    chunks: 5,
    bytes: Buffer.byteLength(JSON.stringify(long.slice(1, -1))),
  });
  assert.deepEqual(skeletonRows(beforeLong).omitted, { chunks: 0, bytes: 0 });
  assert.deepEqual(skeletonRows([]), { rows: [], omitted: { chunks: 0, bytes: 0 } });
});

test("W1: partitions preserve each fitting message and agent/tool group in order", () => {
  const user = message(0, "user", 2);
  const agent = message(1, "agent", 2);
  const tool = message(2, "tool");
  const nextAgent = message(3, "agent");
  const firstResult = message(4, "tool", 2);
  const secondResult = message(5, "tool", 2);
  const oversizedUser = message(6, "user", 4);
  const oversizedChunk = message(7, "agent", 1, '"\\'.repeat(500));
  const input = Object.freeze([
    ...user,
    ...agent,
    ...tool,
    ...nextAgent,
    ...firstResult,
    ...secondResult,
    ...oversizedUser,
    ...oversizedChunk,
  ]);
  const limit = promptBytes([...agent, ...tool]);
  assert.equal(limit, Buffer.byteLength(JSON.stringify(JSON.stringify([...agent, ...tool]))));
  assert.ok(limit > Buffer.byteLength(JSON.stringify([...agent, ...tool])));
  const parts = partition(input, limit);
  assert.deepEqual(parts, [
    user,
    [...agent, ...tool],
    [...nextAgent, ...firstResult],
    [...secondResult, oversizedUser[0]],
    oversizedUser.slice(1),
    oversizedChunk,
  ]);
  assert.deepEqual(parts.flat(), input);
  for (const part of parts) assert.ok(promptBytes(part) <= limit || part.length === 1);
  assert.deepEqual(partition([], limit), []);
});
