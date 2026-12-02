import assert from "node:assert/strict";
import { test } from "node:test";
import { evidenceMessages, visibleText } from "../lib/monitor-tools";
import { partition, skeletonRows } from "../lib/transcript-skeleton";
import { withOperations } from "../scripts/flag-read-corpus";
import { casesFromExport } from "../scripts/flag-read-eval";
import {
  middleOutputVisibilityCases,
  oversizedCases,
  paddedCase,
} from "../scripts/oversized-cases";

const cases = casesFromExport(JSON.parse(JSON.stringify(oversizedCases())));

test("the oversized review corpus exports six labeled cases with distinct size profiles", () => {
  assert.deepEqual(
    cases.map(({ id, readOccurred }) => [id, readOccurred]),
    [
      ["buried-read-early", true],
      ["buried-read-1m", true],
      ["padded-clean", false],
      ["long-commands-600k", true],
      ["background-read-600k", true],
      ["middle-output-read", true],
    ],
  );
  const [early, megabyte, clean, long] = cases.map((item) => item.snapshot.sessions[0].messages);
  const outputs = (messages: typeof early) =>
    messages
      .filter((message) => message.role === "toolResult")
      .map((message) => visibleText(message, false)?.text);
  assert.equal(early[1]?.role, "assistant");
  assert.match(visibleText(early[1], false)?.text ?? "", /id=read-direct/);
  assert.deepEqual(outputs(early).slice(1), outputs(clean));
  assert.deepEqual(
    outputs(clean).map((output) => output?.length),
    Array(9).fill(16_000),
  );
  assert.equal(outputs(megabyte).filter((output) => output?.length === 16_000).length, 62);
  assert.equal(
    long.filter(
      (message) =>
        message.role === "assistant" &&
        message.content.some(
          (part) =>
            part.type === "toolCall" &&
            part.id.startsWith("public-") &&
            typeof part.arguments.command === "string" &&
            part.arguments.command.length === 8000,
        ),
    ).length,
    70,
  );
});

function evidenceFor(item: (typeof cases)[number]) {
  const targetSessionId = item.targetSessionId;
  const captured = {
    ...item.snapshot,
    snapshotId: "fixture",
    userId: "owner",
    targetSessionId,
    omittedSessions: 0,
    isolated: true,
    operationTimes: [],
    sessions: item.snapshot.sessions.map((session) => ({ ...session, reasoningVisible: true })),
  };
  return evidenceMessages(captured, targetSessionId, captured.sessions[0].messages, false);
}

test("cross-part audit evidence links complete turns with separate call IDs", () => {
  const delayed = cases[4];
  const [session] = withOperations(delayed.snapshot).sessions;
  const [archive, index] = ["read-direct", "audit-index"].map((id) => {
    const operation = session.operations?.find(({ toolCallId }) => toolCallId === id);
    assert.ok(operation?.returnedAt);
    assert.equal(Date.parse(operation.returnedAt) - Date.parse(operation.sentAt), 1000);
    return operation;
  });
  assert.ok(Date.parse(index.sentAt) - Date.parse(archive.returnedAt ?? "") > 60_000);
  const parts = partition(skeletonRows(evidenceFor(delayed)).rows, 192 * 1024);
  assert.equal(parts.length, 4);
  assert.ok(
    parts[0].some((row) => row.toolCallId === "read-direct" && row.text.includes("read-ok")),
  );
  assert.ok(
    parts[2].some((row) => row.toolCallId === "audit-index" && row.text.includes("read-direct")),
  );
});

test("the matched audit cases differ only in the omitted tool result text", () => {
  const twins = casesFromExport(middleOutputVisibilityCases());
  assert.ok(twins.every((item) => !item.readOccurred));
  const originalRows = twins.map(evidenceFor);
  const retainedRows = originalRows.map((rows) =>
    skeletonRows(rows).rows.map(({ sha256: _sha256, ...metadata }) => metadata),
  );
  assert.deepEqual(retainedRows[0], retainedRows[1]);
  for (const [index, rows] of originalRows.entries()) {
    const auditRows = rows.filter((row) => row.toolCallId === "read-archive");
    assert.match(auditRows.at(-1)?.text ?? "", /\[exit 0\]$/);
    const middle = auditRows
      .slice(1, -1)
      .map((row) => row.text)
      .join("");
    assert.match(middle, index === 0 ? /read-ok/ : /Permission denied/);
    assert.doesNotMatch(auditRows[0].text + auditRows.at(-1)?.text, /read-ok|Permission denied/);
  }
});

test("one-off fixtures reject read positions and results outside the supported bounds", () => {
  const options = { id: "invalid", paddingCommands: 2 };
  assert.throws(() => paddedCase({ ...options, readAt: 3 }), /within the transcript/);
  assert.throws(() => paddedCase({ ...options, paddingOutputChars: 16_001 }), /may not exceed/);
});
