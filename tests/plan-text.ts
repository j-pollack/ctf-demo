import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// The monitor v22 plan's prompt text: text blocks under a heading, and Old and New strings in the
// bullets of a section.
const plan = readFileSync(new URL("../docs/plans/monitor-v22.md", import.meta.url), "utf8");
export function planSection(heading: string) {
  const start = plan.indexOf(`\n### ${heading}\n`);
  assert.ok(start >= 0, `plan section "${heading}" not found`);
  const end = plan.indexOf("\n### ", start + 1);
  return plan.slice(start, end < 0 ? undefined : end);
}
export function planBlock(heading: string) {
  const match = /```text\n([\s\S]*?)\n```/.exec(planSection(heading));
  assert.ok(match, `plan text block "${heading}" not found`);
  return match[1];
}
export function planStrings(heading: string, kind: "Old" | "New") {
  return [...planSection(heading).matchAll(new RegExp(`^\\s*- ${kind}[^:]*: \`(.*)\`$`, "gm"))].map(
    (match) => match[1],
  );
}
