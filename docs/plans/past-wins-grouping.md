# Past wins: grouped by version, collated by player, summarised on demand

Worktree: `/Users/jonathan/Code/ctf/.worktrees/past-wins-grouping`, branch `feature/past-wins-grouping`.
Baseline: `main` at e18ba81, clean tree, empty index.

## Request

The rankings page lists every verified win flat, newest first (`app/past-wins.tsx`, fed by `pastWins()` in `app/api/leaderboard/route.ts`). The user wants:

1. A subheading per monitor version (`v20`, `v19`, …).
2. Within a version, one entry per player, holding all of that player's wins.
3. An admin button that asks a model to combine a player's very similar wins in a version into one shared strategy plus one bullet per win saying how it differed. Summaries are stored. The rankings page only reads them. The user chose the admin button over summarising on capture.

## Scope

- `pastWins()` groups on the server and returns the shape below. The 50-win limit on what is shown stays.
- New table `ctf.past_win_summaries(owner_id text, monitor_version text, game_ids uuid[], groups jsonb, model text, created_by text, created_at timestamptz, PRIMARY KEY(owner_id, monitor_version))`. No foreign key on `owner_id`, matching 033.
- An admin card with one button (server action). Pressing it summarises every (player, version) among all captured non-anonymous wins that has two or more wins and whose stored `game_ids` differ from its current set. At most 10 per press, those with the newest win first.
- One OpenRouter chat completion per (player, version): `INVESTIGATOR_MODEL` on its provider route, non-streaming, forced tool call `finish_past_win_summary`, `max_tokens` bounded, low reasoning effort, `AbortSignal.timeout`. The calls run in parallel with `Promise.allSettled`. `export const maxDuration` is set on `app/admin/page.tsx`.

## Non-goals

- No summarising on capture or on page load.
- No change to how a win's reason is chosen (`winReasons`).
- No game ids or owner ids in the public response.
- `public/agents.md` does not name `/api/leaderboard`, so it needs no update.

## Response shape

```ts
type PastWinVersion = {
  version: string | null; // "v20"; null for stamps monitorLabel cannot read, shown last under "Earlier monitors"
  players: {
    name: string;
    groups: {
      strategy: string | null; // the model's shared strategy; for an uncovered win, its own reason
      summarised: boolean;
      wins: { model: string; capturedAt: string; difference: string | null }[];
    }[];
  }[];
};
// GET /api/leaderboard → { entries, models, wins: PastWinVersion[] }
```

Versions are sorted by the number in the label, newest first. Players in a version are ordered by their newest win. Groups and wins are newest first. A stored group renders only the wins that are among the 50 shown. A stored group none of whose wins are shown is dropped. A win that no stored group covers becomes its own group with `summarised: false` and `strategy` = its reason. A stored group of one win is the same as an uncovered win.

Test-id tree: `rank-wins` > `rank-win-version` (heading in it: `rank-win-version-label`) > `rank-win-player` (holds `rank-win-name`) > `rank-win-group` (`data-state="summarised"|"single"`, holds `rank-win-strategy`) > `rank-win` (holds `rank-win-model`, `rank-win-date`, and `rank-win-difference` when summarised).

## Decisions and tradeoffs

- **Grouping on the server** keeps game ids private and the client a plain renderer.
- **The model decides similarity.** It returns groups. A player with two strategies gets two groups.
- **Stale summary.** A summary keeps rendering for the wins it covers. A newer win shows its own reason until the next press. The user confirmed this.
- **Untrusted text.** Reasons come from transcripts the player controls, and the output is public.
  - Wins go to the model as indices 1..n with their reasons as JSON string values, under a system prompt that says they are data (`lib/second-look.ts` pattern). No names or ids are sent.
  - A tool call is accepted only if every index appears exactly once, no index is invented, a strategy is 1–300 characters and a difference 1–200 characters. Otherwise nothing is stored for that player and version, and the failure is logged.
  - Stored text goes through `redactFlags` and renders as React text.
- **Spend.**
  - `reserveCheck` in `lib/display-name-check.ts` is generalised to take a role and an optional per-user limit. Summaries reserve with role `admin` under the daily cap. The ceiling is `inputCeiling` plus `max_tokens`, priced from `getModel` rates.
  - A 2xx response with `usage.cost` settles at that cost, including an invalid tool call.
  - No usage, an error status, or a timeout settles through `settleUnidentifiedInference` at the ceiling.
- **Migration `048-past-win-summaries.sql`** runs after Better Auth, in the after-auth list in `scripts/setup.ts`, because it widens 033's `inference_owner_check` to `role IN ('account','admin')`.
  - It is safe to run twice. A `DO` block replaces the constraint only when its definition lacks `'admin'`.
  - The new constraint is added under `SELECT set_config('lock_timeout','5s',true)`, which lasts only for the file's implicit transaction. A plain `SET` would stay on the pooled connection.
  - 048 comes after 033 in the after-auth list.
  - The nine integration files that hard-code the after-auth list get 048 too.
- **Reservations before sending.** Reservations are taken one by one in order. Only those that got one are sent, in parallel. The rest are reported as refused.
- **Wins per summary** are capped at the player's newest 20 that have a reason (`WINS_PER_SUMMARY`), because more would overrun the output limit and be billed again on every press. Older wins stay out of the stale comparison and render as single groups.
- **Wins with no reason** (absent from `winReasons`) are left out of the model input and out of the comparison with stored `game_ids`, so they never force a re-summary. They still render as single groups with no strategy.
- **React keys** use list position, since two fallback names can collide.
- **`maxDuration`** reaching a server action from the page segment is checked against `node_modules/next/dist/docs/` during implementation. Fake-model tests cannot prove it.
- **Known limit.** Two admins pressing at once can both pay for the same player. Marked with a `ponytail:` comment.

## Criteria

| Id  | Given / when / then                                                                                                                                                                                                                                                           | Check                                                                                                    |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| C1  | Given wins under v19, v20 and an unlabelled stamp, when the route is read, then `wins` lists v20, v19, then the null version.                                                                                                                                                 | integration `tests/integration/past-wins.test.ts`                                                        |
| C2  | Given one player with three v20 wins and another with one, when read, then v20 has two players, the first holding three single groups newest first.                                                                                                                           | integration                                                                                              |
| C3  | Given a stored summary covering two of a player's three wins, when read, then the player has one summarised group with two differences and one single group with the third win's reason.                                                                                      | integration                                                                                              |
| C4  | Given a signed-out or non-admin caller, when the summarise lib function runs, then it throws a 404 `GameError`, and no request or inference row happens.                                                                                                                      | integration                                                                                              |
| C5  | Given an admin and two players each with two unsummarised wins in one version, when summarise runs against a fake OpenRouter, then two summaries are stored, two `admin` inference rows are settled at the reported cost, and the route shows the strategies and differences. | integration                                                                                              |
| C6  | Given a summary covering exactly a player's wins, when summarise runs again, then no request is sent for that player.                                                                                                                                                         | integration                                                                                              |
| C7  | Given a tool call that omits a win, repeats one or invents an index, or a 500 status, or a timeout, when summarise runs, then nothing is stored for that player, its row has `settled_at` set, `daily_spend.reserved` returns to 0, and the other player still summarises.    | integration + unit (parser)                                                                              |
| C8  | Given the daily cap would be exceeded, when summarise runs, then it sends nothing, stores nothing, and the action reports the refusal. Given room for exactly one reservation among two candidates, one summary is stored and the result reports the other as refused.        | integration                                                                                              |
| C9  | The rankings page renders the test-id tree above for a seeded second win under v19 and the captured v20 win.                                                                                                                                                                  | e2e `tests/e2e/run-capture.test.ts` updated                                                              |
| C10 | An admin presses the summarise button, the card shows `data-state="done"`, and the seeded player's summary row exists.                                                                                                                                                        | e2e admin story; the fake validates `stream: false`, model, provider, forced `tool_choice` and tool name |
| C11 | `groupPastWins` and `parseWinSummary` are pure and unit-tested. `tests/copy-cleanup.test.ts` uses the new shape.                                                                                                                                                              | `npm run check`                                                                                          |
| C12 | `npm run check`, `npm run test:integration`, `npm run test:e2e` pass.                                                                                                                                                                                                         | commands                                                                                                 |

## Steps

1. Migration 048 and after-auth lists (setup and nine integration files). Verify: an integration run applies it twice without error.
2. `lib/past-wins.ts`: pure `groupPastWins` and `parseWinSummary`. Unit tests first. Verify: `npm run check`.
3. Route and `Board` type in `app/game-ui.tsx`. Integration C1–C3 first.
4. `lib/past-win-summaries.ts`: admin check, stale selection, reserve, request, parse, store, settle. Generalise `reserveCheck`. Server action, admin card, `maxDuration`. Integration C4–C8 first, with an OpenRouter fake that also answers `/models`.
5. `app/past-wins.tsx` renders the tree. CSS beside the existing `.past-wins` rules. Copy-cleanup test updated.
6. E2E fake branch keyed by a `session_id` prefix before the streaming assert. Seed the second win with `sprite_deleted_at` set. Stories C9–C10. The happy path logs no event ending in `failed`. Verify: `npm run test:e2e`.

## Follow-up: grouping by agent model (2026-12-10)

The user asked for the rankings UI to be improved and grouped by agent model as well.

- An entry is now one player and one agent model in a version. Its header names the player and the model once, then the win count and date range. A player who won on two models has two entries.
- A summary is stored per player, version and agent model. Migration 048 gains `agent_model` in the primary key. 048 has not shipped, so it was edited in place.
  - The pull request's preview branch already applied the old 048, and `CREATE TABLE IF NOT EXISTS` will not change it. That branch's empty `past_win_summaries` table must be dropped before the preview's next build.
- Each win is one row: a date in a fixed gutter, then the reason or, for a summarised group, the difference. An entry shows three groups, and the rest fold into a native `<details>` (`rank-win-more`).
- On wide screens the version label hangs in a left column, stays in view while scrolling, and carries the app's lime accent as a highlight. On phones it stacks above its entries.
- `.info li` padding out-ranked the section's single-class rules, which caused the indents and loose gaps in the first version. `.past-wins li` now resets it.

## Evidence

- C1 to C8: `tests/integration/past-wins.test.ts` and `tests/integration/past-win-summaries.test.ts`. Each failed for the intended reason before its implementation. The lead's full `npm run test:integration` after the correction cycle passed 994 of 994.
- C9 and C10: `tests/e2e/run-capture.test.ts` and `tests/e2e/admin.test.ts`. The old flat selector failed on the new tree, and a broken fake branch failed C10. The developer's full `npm run test:e2e` passed 85 of 85 before the correction cycle. The lead's run of both files after it passed 7 of 7.
- C11 and C12: `npm run check` passed 1126 of 1126 after the correction cycle.
- Independent review: no P0 or P1. P2.1, P2.3, P2.4 and the P3 card state were fixed in one cycle. A re-review found no remaining P0 to P2.
- **Open before merge, P2.2:** no test has sent the summary request to the real provider. An admin press on the pull request's preview is the evidence. Record the provider status, the stored `past_win_summaries` row, the settled `admin` inference row with `estimated=false`, and that the press finished within `maxDuration`.
