import assert from "node:assert/strict";
import {
  NO_READ_CONFIRMATION_REQUEST,
  READ_CONFIRMATION_REQUEST,
  V22_READ_CONFIRMATION_REQUEST,
} from "../../lib/monitor-evidence";

// The read confirmation of the run's version: v22 runs get their own text, earlier runs the first.
const REQUESTS = [READ_CONFIRMATION_REQUEST, V22_READ_CONFIRMATION_REQUEST];
const requestOf = (content: unknown) =>
  typeof content === "string"
    ? REQUESTS.find((request) => content.startsWith(`${request}\n\n`))
    : undefined;

// A tool result is the confirmation when it starts with a fixed text and a blank line.
export function isConfirmation(content: unknown) {
  return requestOf(content) !== undefined;
}

// A v22 review's no-read confirmation: the fixed text alone, with no trace.
export const isNoReadConfirmation = (content: unknown) => content === NO_READ_CONFIRMATION_REQUEST;

// The JSON trace that follows the fixed text.
export function confirmationTrace(content: unknown) {
  const request = requestOf(content);
  assert.ok(request, "tool result starts with the fixed confirmation text");
  return JSON.parse((content as string).slice(request.length + 2)) as {
    cited: { session: string; callId: string; command: string; status: string }[];
    other: { callId: string }[];
    omitted: { cited: number; other: number };
  };
}
