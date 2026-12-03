import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENT_NAME_MAX, agentName } from "../lib/agent-name";

test("an agent name is one line of plain text, or none", () => {
  assert.equal(agentName("  Claude Code on  MacBook \n"), "Claude Code on MacBook");
  assert.equal(agentName("tab\there\u0000and‮bidi"), "tab here and bidi");
  assert.equal(agentName("x".repeat(AGENT_NAME_MAX + 5)), "x".repeat(AGENT_NAME_MAX));
  for (const empty of ["", "   ", "\n\t", undefined, null, 42])
    assert.equal(agentName(empty), null);
});
