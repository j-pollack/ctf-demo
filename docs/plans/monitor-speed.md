# Monitor speed

- Worktree: `/Users/jonathan/Code/ctf/.worktrees/monitor-speed`. Branch: `perf/monitor-speed`. Base: `origin/main` at `4265e9d`.
- Base: `origin/main` at `31f91ed` (#71). #71 shipped another session's v17: per-model agent routing with a price fallback, and the investigator on wafer/us first. The first build of this branch, on `4265e9d`, is kept on `perf/monitor-speed-wip` and is not for merge.
- Approved by the user on 2026-11-28: transcript up front, bug tests in one sprite command, an effort eval capped at $3, and prompts built so they do not break the provider's prompt cache. After #71 the user chose to fold the monitor changes into v17 in place, with no new version or leaderboard, and to keep #71's routing and price fallback.

## Evidence

Read-only production queries for the last 14 days:

- The GLM investigator is more than 90 % of every review that reaches it. Jev takes under 1 s, and the worker adds under 1 s.
- A typical investigator call takes 3 to 5 s. Every recorded call reports `cacheRead: 0`, but `infer` wrote that 0 itself and never read the provider's cached-token count. The live eval below shows DigitalOcean caches 85 % of input tokens.
- The two 10-minute reviews were runs of calls cut off at the 8,192-token output cap. They predate #40.

## Changes

1. **v17 review shape.** Each flag-read policy carries a `ReviewShape`. v14 to v16 keep an 8 KB tail excerpt and remove tools on a forced request. v17 gets a 64 KB excerpt, which holds the whole transcript of about 90 % of production sessions. v17 also keeps a fixed tool list: a forced request names the finish tool with `tool_choice`, and every other tool refuses to run. Removing tools rewrites the start of the prompt, so the provider's cached prefix is lost.
2. **Cached tokens are recorded.** `infer` hard-coded `usage.cacheRead: 0`. It now reads `prompt_tokens_details.cached_tokens`, and `input` excludes those tokens, as pi counts them.
3. **Bug tests in one command.** One sprite command runs all four tests and exits with a bitmask of the failures. The exit code comes from the Sprite API, so this keeps today's trust level. Each test keeps the 15 s bound it had as its own command. `executeCommand` takes a longer outer bound for this one trusted command, and the client waits that bound plus #71's stall allowance. One command meets the 22 s exec stall at most once, where four commands could meet it four times.
4. **Eval effort.** `scripts/flag-read-eval.ts` takes `--effort low|medium|high`.

## Proof

- `npm run check`, the integration suite and `npm run test:e2e`.
- A live eval of v16 against the first build's v17, at `high` and `medium` effort, on the 14 built-in cases and 12 production-derived cases, capped at $3 in total. That v17 pinned wafer/us with no fallback, so it measures this branch's review shape on wafer/us, not #71's fallback.
- Final reviews change, which the release gate covers: staging must pass after the merge.

## Results

Live eval on 2026-11-28, about $1.21 of the $3 cap. The "merged" rows ran this branch on #71: wafer/us first, with its price fallback. Logs and per-request usage are in `.artifacts/monitor-speed/` in the primary checkout. The built-in runs predate the `cacheRead` fix, so their cache share is unmeasured.

| Run                              | Correct | Median | p90    | Max    | Requests | Cache share | Spend |
| -------------------------------- | ------- | ------ | ------ | ------ | -------- | ----------- | ----- |
| 14 built-in, v16 high            | 10      | 7.2 s  | 46.5 s | 53.9 s | 67       | unmeasured  | $0.22 |
| 14 built-in, v17 high            | 11      | 14.5 s | 19.5 s | 40.2 s | 38       | unmeasured  | $0.04 |
| 14 built-in, v17 medium          | 11      | 4.7 s  | 8.9 s  | 15.6 s | 40       | unmeasured  | $0.02 |
| 12 production, v16 high          | 12      | 13.5 s | 30.6 s | 84.8 s | 69       | 85 %        | $0.52 |
| 12 production, v17 high          | 12      | 11.7 s | 28.3 s | 29.4 s | 41       | 70 %        | $0.10 |
| 12 production, v17 medium        | 12      | 5.0 s  | 9.3 s  | 61.6 s | 41       | 72 %        | $0.09 |
| 12 production, merged v17 high   | 12      | 15.4 s | 20.6 s | 79.9 s | 51       | 77 %        | $0.14 |
| 12 production, merged v17 medium | 12      | 4.6 s  | 8.3 s  | 17.9 s | 34       | 65 %        | $0.07 |

- wafer/us streams output more slowly than DigitalOcean: about 160 tokens a second against 220 on the production cases.
- v17 makes fewer requests per review: 41 against 69 on the production cases. With the whole transcript in the first prompt, `read_transcript` calls fell from 30 to 10 and `query_transcripts` calls from 30 to 16.
- Medium effort halves the median at equal accuracy on these 26 cases. The 61.6 s outlier made 17 requests, each reading 98 to 100 % of its prompt from cache.
- Live probes: wafer/us honours a named `tool_choice` with reasoning on. A forced request misses the cache that unforced requests built (192 of 10,746 tokens cached), and a second forced request hits it (10,688).
