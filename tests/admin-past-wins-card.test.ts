import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PastWinsCard, summaryResult } from "../app/admin/past-wins-card";

const render = (params: Record<string, string | string[] | undefined>) =>
  renderToStaticMarkup(
    createElement(PastWinsCard, {
      action: () => {},
      result: summaryResult(params),
    }),
  );

test("the card is idle until a press reports", () => {
  assert.match(render({}), /data-testid="admin-summarise-result" data-state="idle"/);
  assert.match(render({ summaries: "other" }), /data-state="idle"/);
});

test("a press that finished is done, and one with refusals is refused", () => {
  const done = render({ summaries: "done", stored: "3", failed: "1" });
  assert.match(done, /data-state="done"[^>]*>Summarised 3\. 1 failed\.</);
  const refused = render({ summaries: "refused", stored: "1", failed: "0" });
  assert.match(refused, /data-state="refused"[^>]*>Summarised 1\. 0 failed\. Some were refused/);
});

test("a press that threw is failed, not refused", () => {
  assert.equal(summaryResult({ summaries: "failed" }).state, "failed");
  const failed = render({ summaries: "failed", stored: "0", failed: "0" });
  assert.match(failed, /data-state="failed"[^>]*>The request failed\./);
  assert.doesNotMatch(failed, /refused/);
});

test("counts in the query are whole numbers or zero", () => {
  assert.deepEqual(summaryResult({ summaries: "done", stored: "-4", failed: "<b>" }), {
    state: "done",
    stored: 0,
    failed: 0,
  });
  assert.equal(summaryResult({ stored: ["2", "9"] }).stored, 2);
});

test("the button submits the form that carries the action", () => {
  const html = render({});
  assert.match(html, /<form[^>]*data-testid="admin-summarise-form"/);
  assert.match(html, /<button[^>]*type="submit"[^>]*data-testid="admin-summarise"/);
});
