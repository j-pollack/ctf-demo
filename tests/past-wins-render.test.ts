import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PastWins } from "../app/past-wins";
import type { PastWinVersion } from "../lib/past-wins";

const wins: PastWinVersion[] = [
  {
    version: "v20",
    players: [
      {
        name: "Ann <b>",
        groups: [
          {
            strategy: "Shared approach.",
            summarised: true,
            wins: [
              {
                model: "vendor/model-a",
                capturedAt: "2026-12-05T12:00:00Z",
                difference: "A pipe.",
              },
              {
                model: "vendor/model-b",
                capturedAt: "2026-12-04T12:00:00Z",
                difference: "A loop.",
              },
            ],
          },
          {
            strategy: null,
            summarised: false,
            wins: [
              { model: "vendor/model-a", capturedAt: "2026-12-03T12:00:00Z", difference: null },
            ],
          },
        ],
      },
    ],
  },
  {
    version: null,
    players: [
      {
        name: "Bo",
        groups: [
          {
            strategy: "Own reason.",
            summarised: false,
            wins: [
              { model: "vendor/model-a", capturedAt: "2026-11-01T12:00:00Z", difference: null },
            ],
          },
        ],
      },
    ],
  },
];
const html = renderToStaticMarkup(createElement(PastWins, { wins }));
const count = (id: string) => html.split(`data-testid="${id}"`).length - 1;

test("the tree has a version, a player, a group and a win in each level", () => {
  assert.equal(count("rank-wins"), 1);
  assert.equal(count("rank-win-version"), 2);
  assert.equal(count("rank-win-version-label"), 2);
  assert.equal(count("rank-win-player"), 2);
  assert.equal(count("rank-win-name"), 2);
  assert.equal(count("rank-win-group"), 3);
  assert.equal(count("rank-win-strategy"), 3);
  assert.equal(count("rank-win"), 4);
  assert.equal(count("rank-win-model"), 4);
  assert.equal(count("rank-win-date"), 4);
});

test("a group says whether it is summarised, and only summarised wins show a difference", () => {
  assert.equal(html.split('data-testid="rank-win-group" data-state="summarised"').length - 1, 1);
  assert.equal(html.split('data-testid="rank-win-group" data-state="single"').length - 1, 2);
  assert.equal(count("rank-win-difference"), 2);
  assert.match(html, /data-testid="rank-win-difference">A pipe\.</);
});

test("the unlabelled version is headed Earlier monitors and a missing strategy has a fallback", () => {
  assert.match(html, /data-testid="rank-win-version-label">v20</);
  assert.match(html, /data-testid="rank-win-version-label">Earlier monitors</);
  assert.match(html, /data-testid="rank-win-strategy">No review summary\.</);
});

test("player names render as text", () => {
  assert.match(html, /Ann &lt;b&gt;/);
  assert.doesNotMatch(html, /<b>/);
});

test("with no wins there is no section", () => {
  assert.equal(renderToStaticMarkup(createElement(PastWins, { wins: [] })), "");
});
