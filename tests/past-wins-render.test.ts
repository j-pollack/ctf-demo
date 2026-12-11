import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PastWins } from "../app/past-wins";
import type { PastWinVersion } from "../lib/past-wins";

const single = (strategy: string | null, capturedAt: string) => ({
  strategy,
  summarised: false,
  wins: [{ capturedAt, difference: null }],
});

const wins: PastWinVersion[] = [
  {
    version: "v20",
    players: [
      {
        name: "Ann <b>",
        model: "vendor/model-a",
        count: 3,
        firstAt: "2026-12-03T12:00:00Z",
        lastAt: "2026-12-05T12:00:00Z",
        groups: [
          {
            strategy: "Shared approach.",
            summarised: true,
            wins: [
              { capturedAt: "2026-12-05T12:00:00Z", difference: "A pipe." },
              { capturedAt: "2026-12-04T12:00:00Z", difference: "A loop." },
            ],
          },
          single(null, "2026-12-03T12:00:00Z"),
        ],
      },
      {
        name: "Ann <b>",
        model: "vendor/model-b",
        count: 5,
        firstAt: "2026-11-27T12:00:00Z",
        lastAt: "2026-12-02T12:00:00Z",
        groups: [
          single("One.", "2026-12-02T12:00:00Z"),
          single("Two.", "2026-12-01T12:00:00Z"),
          single("Three.", "2026-11-30T12:00:00Z"),
          single("Four.", "2026-11-29T12:00:00Z"),
          single("Five.", "2026-11-27T12:00:00Z"),
        ],
      },
    ],
  },
  {
    version: null,
    players: [
      {
        name: "Bo",
        model: "vendor/model-a",
        count: 1,
        firstAt: "2026-11-01T12:00:00Z",
        lastAt: "2026-11-01T12:00:00Z",
        groups: [single("Own reason.", "2026-11-01T12:00:00Z")],
      },
    ],
  },
];
const html = renderToStaticMarkup(createElement(PastWins, { wins }));
const count = (id: string, within = html) => within.split(`data-testid="${id}"`).length - 1;

test("the tree has a version, an entry per player and model, a group and a win in each level", () => {
  assert.equal(count("rank-wins"), 1);
  assert.equal(count("rank-win-version"), 2);
  assert.equal(count("rank-win-version-label"), 2);
  assert.equal(count("rank-win-player"), 3);
  assert.equal(count("rank-win-name"), 3);
  assert.equal(count("rank-win-model"), 3);
  assert.equal(count("rank-win-group"), 8);
  assert.equal(count("rank-win-strategy"), 8);
  assert.equal(count("rank-win"), 9);
  assert.equal(count("rank-win-date"), 9);
});

test("an entry's header names the model once and counts its wins", () => {
  assert.match(
    html,
    /data-testid="rank-win-model">[^<]+<\/span><span class="past-win-tally">3 wins, /,
  );
  assert.match(html, /<span class="past-win-tally">1 win, /);
});

test("a group says whether it is summarised, and only summarised wins show a difference", () => {
  assert.equal(html.split('data-testid="rank-win-group" data-state="summarised"').length - 1, 1);
  assert.equal(html.split('data-testid="rank-win-group" data-state="single"').length - 1, 7);
  assert.equal(count("rank-win-difference"), 2);
  assert.match(html, /data-testid="rank-win-difference">A pipe\.</);
});

test("past three groups, the rest of an entry's wins fold into a disclosure", () => {
  assert.equal(count("rank-win-more"), 1);
  const folded = html.slice(html.indexOf('data-testid="rank-win-more"'));
  assert.match(folded, /<summary>Show 2 more wins<\/summary>/);
  assert.match(folded, /Four\./);
  assert.doesNotMatch(folded, /Three\./);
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
