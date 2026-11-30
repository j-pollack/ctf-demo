import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LeaveConfirm, leaveTitle } from "../app/leave-confirm";

const render = (open: boolean, runs = 2) =>
  renderToStaticMarkup(
    createElement(LeaveConfirm, {
      open,
      runs,
      onStay: () => {},
      onLeave: async () => {},
    }),
  );

test("the title counts the working runs and the singular names the one", () => {
  assert.equal(leaveTitle(1), "Stop the working run?");
  assert.equal(leaveTitle(2), "Stop 2 working runs?");
});

test("C3: open, it is a named alert dialog that offers Sign out anyway and Stay", () => {
  const html = render(true);
  assert.match(html, /<dialog [^>]*role="alertdialog"[^>]*aria-modal="true"/);
  assert.match(html, /data-testid="leave-confirm"/);
  assert.match(html, />Stop 2 working runs\?</);
  assert.match(html, />Signing out stops the responses in progress\. Run clocks keep running\.</);
  assert.match(html, /data-testid="leave-anyway"[^>]*>Sign out anyway</);
  assert.match(html, /data-testid="leave-stay"[^>]*>Stay</);
  assert.equal(render(false), "");
});
