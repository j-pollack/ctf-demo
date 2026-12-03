import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Button, SubmitButton } from "../app/button";

const render = (props: Parameters<typeof Button>[0]) =>
  renderToStaticMarkup(createElement(Button, props));

test("an idle button is a plain native button with no busy markup", () => {
  const html = render({ children: "Save", busyLabel: "Saving…" });
  assert.equal(html, "<button>Save</button>");
});

test("a busy button is aria-busy, disabled and shows its busy label", () => {
  const html = render({ busy: true, children: "Save", busyLabel: "Saving…" });
  assert.match(html, /aria-busy="true"/);
  assert.match(html, /disabled=""/);
  assert.match(html, />Saving…<\/button>$/);
});

test("without a busy label a busy button keeps its label", () => {
  assert.match(render({ busy: true, children: "Refresh" }), />Refresh<\/button>$/);
});

test("keepFocus replaces disabled with aria-disabled so focus stays on the button", () => {
  const html = render({ busy: true, keepFocus: true, children: "Save" });
  assert.match(html, /aria-busy="true"/);
  assert.match(html, /aria-disabled="true"/);
  assert.doesNotMatch(html, /disabled=""/);
  assert.doesNotMatch(render({ keepFocus: true, children: "Save" }), /aria-disabled/);
});

test("the caller's disabled and attributes pass through, and type stays the native default", () => {
  const html = render({ disabled: true, className: "primary", children: "Go" });
  assert.match(html, /^<button class="primary" disabled="">Go<\/button>$/);
  assert.match(render({ type: "button", children: "Go" }), /type="button"/);
});

test("a busy keepFocus button ignores presses and an idle one passes them on", () => {
  let presses = 0;
  const element = (props: Parameters<typeof Button>[0]) =>
    Button(props) as React.ReactElement<{
      onClick: (event: { preventDefault: () => void }) => void;
    }>;
  let prevented = 0;
  const event = { preventDefault: () => prevented++ };
  const onClick = () => presses++;
  element({ busy: true, keepFocus: true, onClick, children: "x" }).props.onClick(event);
  assert.deepEqual([presses, prevented], [0, 1]);
  element({ keepFocus: true, onClick, children: "x" }).props.onClick(event);
  assert.deepEqual([presses, prevented], [1, 1]);
});

test("SubmitButton is idle outside a pending form", () => {
  const html = renderToStaticMarkup(
    createElement(SubmitButton, { busyLabel: "Saving…", type: "submit", children: "Save" }),
  );
  assert.equal(html, '<button type="submit">Save</button>');
});
