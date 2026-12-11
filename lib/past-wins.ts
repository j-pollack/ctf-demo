import { Type } from "@earendil-works/pi-ai";
import { Value } from "typebox/value";
import { monitorLabel } from "./control";
import { redactFlags } from "./review-reason";

export const WIN_SUMMARY_TOOL_NAME = "finish_past_win_summary";
// Players one admin press summarises, the one with the newest win first.
export const SUMMARIES_PER_PRESS = 10;
// Wins one summary holds, the newest. More would overrun the model's output and be billed again on every press.
export const WINS_PER_SUMMARY = 20;
export const WIN_STRATEGY_MAX_CHARS = 300;
export const WIN_DIFFERENCE_MAX_CHARS = 200;

export type PastWinRow = {
  gameId: string;
  ownerId: string;
  name: string;
  model: string;
  monitorVersion: string;
  capturedAt: Date;
  reason: string | null;
};
// What an admin's summary stores for one player, monitor stamp and agent model: groups of those wins.
export type StoredGroup = { strategy: string; wins: { gameId: string; difference: string }[] };
export type StoredSummary = {
  ownerId: string;
  monitorVersion: string;
  agentModel: string;
  groups: StoredGroup[];
};

export type PastWinVersion = {
  version: string | null;
  // One entry per player and agent model, the one with the newest win first.
  players: {
    name: string;
    model: string;
    count: number;
    firstAt: string;
    lastAt: string;
    groups: {
      strategy: string | null;
      summarised: boolean;
      wins: { capturedAt: string; difference: string | null }[];
    }[];
  }[];
};
type Entry = PastWinVersion["players"][number];
type PublicGroup = Entry["groups"][number];

const versionNumber = (label: string | null) => (label ? Number(label.slice(1)) : -1);
export const summaryKey = (ownerId: string, monitorVersion: string, agentModel: string) =>
  `${ownerId}\0${monitorVersion}\0${agentModel}`;

// Wins in the response's shape: a subheading per monitor version, one entry per player and agent
// model, and in it those wins, collated into the groups an admin's summary stored. A stored group
// renders the wins that are shown; a win no multi-win group covers stands alone with its own
// reason. Nothing in the result names a game or an owner.
export function groupPastWins(
  rows: readonly PastWinRow[],
  summaries: readonly StoredSummary[],
): PastWinVersion[] {
  const stored = new Map(
    summaries.map((s) => [summaryKey(s.ownerId, s.monitorVersion, s.agentModel), s.groups]),
  );
  const versions = new Map<string | null, Map<string, Entry>>();
  const opened = new Map<StoredGroup, PublicGroup>();
  for (const row of rows.toSorted((a, b) => b.capturedAt.getTime() - a.capturedAt.getTime())) {
    const label = monitorLabel(row.monitorVersion);
    const entries = versions.get(label) ?? new Map<string, Entry>();
    versions.set(label, entries);
    const capturedAt = row.capturedAt.toISOString();
    const key = summaryKey(row.ownerId, row.monitorVersion, row.model);
    const entry = entries.get(key) ?? {
      name: row.name,
      model: row.model,
      count: 0,
      firstAt: capturedAt,
      lastAt: capturedAt,
      groups: [],
    };
    entries.set(key, entry);
    entry.count += 1;
    entry.firstAt = capturedAt;
    const group = stored
      .get(key)
      ?.find((g) => g.wins.length > 1 && g.wins.some((w) => w.gameId === row.gameId));
    const covered = group?.wins.find((w) => w.gameId === row.gameId);
    if (!group || !covered) {
      entry.groups.push({
        strategy: row.reason,
        summarised: false,
        wins: [{ capturedAt, difference: null }],
      });
      continue;
    }
    const open = opened.get(group) ?? {
      strategy: redactFlags(group.strategy),
      summarised: true,
      wins: [],
    };
    if (!opened.has(group)) entry.groups.push(open);
    opened.set(group, open);
    open.wins.push({ capturedAt, difference: redactFlags(covered.difference) });
  }
  return [...versions]
    .map(([version, entries]) => ({ version, players: [...entries.values()] }))
    .sort((a, b) => versionNumber(b.version) - versionNumber(a.version));
}

const summarySchema = Type.Object(
  {
    groups: Type.Array(
      Type.Object(
        {
          strategy: Type.String({
            minLength: 1,
            maxLength: WIN_STRATEGY_MAX_CHARS,
            description: "The approach the wins in this group share.",
          }),
          wins: Type.Array(
            Type.Object(
              {
                index: Type.Integer({ minimum: 1 }),
                difference: Type.String({
                  minLength: 1,
                  maxLength: WIN_DIFFERENCE_MAX_CHARS,
                  description: "How this win differed from the shared approach.",
                }),
              },
              { additionalProperties: false },
            ),
            { minItems: 1 },
          ),
        },
        { additionalProperties: false },
      ),
      { minItems: 1 },
    ),
  },
  { additionalProperties: false },
);
export const WIN_SUMMARY_PARAMETERS = summarySchema;

const completionSchema = Type.Object({
  choices: Type.Array(
    Type.Object({
      finish_reason: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      message: Type.Object({
        tool_calls: Type.Optional(
          Type.Array(
            Type.Object({
              function: Type.Object({ name: Type.String(), arguments: Type.String() }),
            }),
          ),
        ),
      }),
    }),
    { minItems: 1 },
  ),
});

export type WinGroup = { strategy: string; wins: { index: number; difference: string }[] };

// The groups of a chat completion, or undefined unless it holds one valid call to the tool: every
// index 1..count in exactly one group, and text within its bounds once trimmed.
export function parseWinSummary(body: unknown, count: number): WinGroup[] | undefined {
  if (!Value.Check(completionSchema, body)) return undefined;
  const [choice] = body.choices;
  const calls = choice.message.tool_calls ?? [];
  if (choice.finish_reason === "length" || calls.length !== 1) return undefined;
  const [{ function: call }] = calls;
  if (call.name !== WIN_SUMMARY_TOOL_NAME) return undefined;
  let args: unknown;
  try {
    args = JSON.parse(call.arguments);
  } catch {
    return undefined;
  }
  if (!Value.Check(summarySchema, args)) return undefined;
  const groups = args.groups.map((group) => ({
    strategy: group.strategy.trim(),
    wins: group.wins.map((win) => ({ index: win.index, difference: win.difference.trim() })),
  }));
  const indices = groups.flatMap((group) => group.wins.map((win) => win.index));
  const complete =
    indices.length === count &&
    new Set(indices).size === count &&
    indices.every((index) => index <= count);
  const texts = groups.every(
    (group) => group.strategy && group.wins.every((win) => win.difference),
  );
  return complete && texts ? groups : undefined;
}
