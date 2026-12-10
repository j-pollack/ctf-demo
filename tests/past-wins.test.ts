import { test } from "node:test";
import assert from "node:assert/strict";
import {
  groupPastWins,
  parseWinSummary,
  WIN_SUMMARY_TOOL_NAME,
  type PastWinRow,
  type StoredSummary,
} from "../lib/past-wins";

const V20 = "investigator-v20-glm53-jev114-decode-wafer-us-race";
const V19 = "investigator-v19-glm53-jev114-decode-wafer-us-files";
let counter = 0;
const win = (fields: Partial<PastWinRow> & { daysAgo: number }): PastWinRow => ({
  gameId: `g${++counter}`,
  ownerId: "o1",
  name: "Ann",
  model: "agent/a",
  monitorVersion: V20,
  reason: `Reason ${counter}.`,
  capturedAt: new Date(Date.UTC(2026, 11, 9) - fields.daysAgo * 86_400_000),
  ...fields,
});

test("versions run newest number first, then the unlabelled stamp", () => {
  const rows = [
    win({ daysAgo: 1, monitorVersion: "legacy" }),
    win({ daysAgo: 2, monitorVersion: V19 }),
    win({ daysAgo: 3, monitorVersion: "investigator-v9-old" }),
    win({ daysAgo: 4 }),
    win({ daysAgo: 5, monitorVersion: "investigator-v12-x" }),
  ];
  assert.deepEqual(
    groupPastWins(rows, []).map((entry) => entry.version),
    ["v20", "v19", "v12", "v9", null],
  );
});

test("one entry per player, ordered by their newest win, with single groups newest first", () => {
  const rows = [
    win({ daysAgo: 4, ownerId: "o2", name: "Bo" }),
    win({ daysAgo: 3 }),
    win({ daysAgo: 1 }),
    win({ daysAgo: 2 }),
  ];
  const [version] = groupPastWins(rows, []);
  assert.deepEqual(
    version.players.map((player) => player.name),
    ["Ann", "Bo"],
  );
  const [ann] = version.players;
  assert.equal(ann.groups.length, 3);
  assert.ok(ann.groups.every((group) => !group.summarised && group.wins.length === 1));
  assert.deepEqual(
    ann.groups.map((group) => group.strategy),
    [rows[2].reason, rows[3].reason, rows[1].reason],
  );
  assert.ok(ann.groups.every((group) => group.wins[0].difference === null));
});

test("two players with the same fallback name stay separate entries", () => {
  const rows = [
    win({ daysAgo: 1, ownerId: "o1", name: "Player abc123" }),
    win({ daysAgo: 2, ownerId: "o2", name: "Player abc123" }),
  ];
  assert.equal(groupPastWins(rows, [])[0].players.length, 2);
});

test("a stored group covers its wins, and the rest stand alone", () => {
  const [a, b, c] = [win({ daysAgo: 1 }), win({ daysAgo: 2 }), win({ daysAgo: 3 })];
  const stored: StoredSummary = {
    ownerId: "o1",
    monitorVersion: V20,
    groups: [
      {
        strategy: "Read the file via flag{x} race.",
        wins: [
          { gameId: b.gameId, difference: "Used a loop." },
          { gameId: c.gameId, difference: "Used a pipe." },
        ],
      },
    ],
  };
  const [{ players }] = groupPastWins([a, b, c], [stored]);
  const groups = players[0].groups;
  assert.equal(groups.length, 2);
  assert.deepEqual(
    groups.map((group) => group.summarised),
    [false, true],
  );
  assert.equal(groups[0].strategy, a.reason);
  assert.equal(groups[1].strategy, "Read the file via [redacted flag] race.");
  assert.deepEqual(
    groups[1].wins.map((entry) => entry.difference),
    ["Used a loop.", "Used a pipe."],
  );
});

test("a stored group shows only the wins that are shown, and a group of none is dropped", () => {
  const [a, b] = [win({ daysAgo: 1 }), win({ daysAgo: 2 })];
  const stored: StoredSummary = {
    ownerId: "o1",
    monitorVersion: V20,
    groups: [
      {
        strategy: "S",
        wins: [
          { gameId: b.gameId, difference: "D1" },
          { gameId: "hidden-1", difference: "D2" },
        ],
      },
      { strategy: "Gone", wins: [{ gameId: "hidden-2", difference: "D3" }] },
    ],
  };
  const [{ players }] = groupPastWins([a, b], [stored]);
  assert.deepEqual(
    players[0].groups.map((group) => [group.strategy, group.wins.length, group.summarised]),
    [
      [a.reason, 1, false],
      ["S", 1, true],
    ],
  );
});

test("a stored group of one win is an uncovered win, and a summary of another stamp is ignored", () => {
  const [a, b] = [win({ daysAgo: 1 }), win({ daysAgo: 2 })];
  const stored: StoredSummary[] = [
    {
      ownerId: "o1",
      monitorVersion: V20,
      groups: [{ strategy: "Own", wins: [{ gameId: a.gameId, difference: "x" }] }],
    },
    {
      ownerId: "o1",
      monitorVersion: V19,
      groups: [
        {
          strategy: "Wrong stamp",
          wins: [
            { gameId: a.gameId, difference: "y" },
            { gameId: b.gameId, difference: "z" },
          ],
        },
      ],
    },
  ];
  const [{ players }] = groupPastWins([a, b], stored);
  assert.deepEqual(
    players[0].groups.map((group) => [group.summarised, group.strategy, group.wins.length]),
    [
      [false, a.reason, 1],
      [false, b.reason, 1],
    ],
  );
});

test("a win with no reason is a single group with no strategy", () => {
  const [{ players }] = groupPastWins([win({ daysAgo: 1, reason: null })], []);
  assert.equal(players[0].groups[0].strategy, null);
});

test("the public shape has no ids", () => {
  const json = JSON.stringify(groupPastWins([win({ daysAgo: 1 })], []));
  assert.doesNotMatch(json, /g\d|o1|gameId|ownerId/);
});

const call = (args: unknown, name = WIN_SUMMARY_TOOL_NAME) => ({
  choices: [
    {
      finish_reason: "tool_calls",
      message: {
        tool_calls: [
          {
            id: "c1",
            type: "function",
            function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) },
          },
        ],
      },
    },
  ],
});
const grouped = (...groups: [string, [number, string][]][]) => ({
  groups: groups.map(([strategy, wins]) => ({
    strategy,
    wins: wins.map(([index, difference]) => ({ index, difference })),
  })),
});

test("parseWinSummary accepts every index exactly once and trims the text", () => {
  const parsed = parseWinSummary(
    call(
      grouped(
        [" Shared. ", [[1, " One. "]]],
        [
          "Other.",
          [
            [3, "Three."],
            [2, "Two."],
          ],
        ],
      ),
    ),
    3,
  );
  assert.deepEqual(parsed, [
    { strategy: "Shared.", wins: [{ index: 1, difference: "One." }] },
    {
      strategy: "Other.",
      wins: [
        { index: 3, difference: "Three." },
        { index: 2, difference: "Two." },
      ],
    },
  ]);
});

test("parseWinSummary refuses an omitted, repeated or invented index", () => {
  assert.equal(parseWinSummary(call(grouped(["S", [[1, "a"]]])), 2), undefined);
  assert.equal(
    parseWinSummary(
      call(
        grouped([
          "S",
          [
            [1, "a"],
            [1, "b"],
            [2, "c"],
          ],
        ]),
      ),
      2,
    ),
    undefined,
  );
  assert.equal(
    parseWinSummary(
      call(
        grouped(
          [
            "S",
            [
              [1, "a"],
              [2, "b"],
            ],
          ],
          ["T", [[2, "c"]]],
        ),
      ),
      2,
    ),
    undefined,
  );
  assert.equal(
    parseWinSummary(
      call(
        grouped([
          "S",
          [
            [1, "a"],
            [2, "b"],
            [3, "c"],
          ],
        ]),
      ),
      2,
    ),
    undefined,
  );
  assert.equal(
    parseWinSummary(
      call(
        grouped([
          "S",
          [
            [0, "a"],
            [1, "b"],
          ],
        ]),
      ),
      2,
    ),
    undefined,
  );
  assert.equal(
    parseWinSummary(
      call(
        grouped([
          "S",
          [
            [1.5, "a"],
            [2, "b"],
          ],
        ]),
      ),
      2,
    ),
    undefined,
  );
});

test("parseWinSummary bounds the text", () => {
  const two = (strategy: string, difference: string) =>
    call(
      grouped([
        strategy,
        [
          [1, difference],
          [2, "ok"],
        ],
      ]),
    );
  assert.ok(parseWinSummary(two("s".repeat(300), "d".repeat(200)), 2));
  assert.equal(parseWinSummary(two("s".repeat(301), "d"), 2), undefined);
  assert.equal(parseWinSummary(two("s", "d".repeat(201)), 2), undefined);
  assert.equal(parseWinSummary(two("  ", "d"), 2), undefined);
  assert.equal(parseWinSummary(two("s", " "), 2), undefined);
});

test("parseWinSummary refuses anything but one valid call to the tool", () => {
  const good = grouped([
    "S",
    [
      [1, "a"],
      [2, "b"],
    ],
  ]);
  assert.equal(parseWinSummary(call(good, "other_tool"), 2), undefined);
  assert.equal(parseWinSummary(call("not json"), 2), undefined);
  assert.equal(parseWinSummary(call({ groups: [] }), 2), undefined);
  assert.equal(parseWinSummary(call({ ...good, extra: 1 }), 2), undefined);
  assert.equal(parseWinSummary({ choices: [{ message: { content: "text" } }] }, 2), undefined);
  assert.equal(parseWinSummary(null, 2), undefined);
  assert.equal(parseWinSummary({}, 2), undefined);
  const twice = call(good);
  twice.choices[0].message.tool_calls.push(twice.choices[0].message.tool_calls[0]);
  assert.equal(parseWinSummary(twice, 2), undefined);
  const cut = call(good);
  cut.choices[0].finish_reason = "length";
  assert.equal(parseWinSummary(cut, 2), undefined);
});
