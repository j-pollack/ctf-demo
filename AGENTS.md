<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# Feature worktrees

All new features and feature changes require a dedicated branch and Git worktree at `<primary-checkout>/.worktrees/<feature-slug>` before any feature plan, test, or source edits. Resolve the primary checkout from `git worktree list --porcelain`, even when starting in a linked worktree; never create nested `.worktrees/`, sibling checkouts, or directory copies. Use the existing `npm run worktree -- add <absolute-path> <feature-branch>` helper. Reuse only a registered worktree matching the intended path, branch, and feature; refuse path/branch collisions or unsafe existing changes.

Record the absolute feature worktree path and branch in the plan and every agent brief. The lead, developer, plan verifier, and reviewer use that checkout/CWD for all edits, checks, reviews, and commits; keep the primary checkout unchanged. Do not merge, push, or deploy without user authorization. After an authorized merge, clean up the completed feature worktree: confirm it is clean (including untracked files), its branch is fully merged into the target, and no agent or development server is using it; switch to the primary checkout, run `git worktree remove <absolute-feature-path>`, then `npm run worktree -- init` to prune its port reservation. Never force removal or discard unmerged/dirty work; report blockers instead. Keep the branch unless deletion is also authorized. Worktrees isolate source, not databases, credentials, or services: the testing policy below still applies.

# Repository skills

`.agents/skills/` is the single source of truth for repository skills. `.claude/skills` is a relative symlink to `../.agents/skills`, not a second skill store.

- Create or update skills at `.agents/skills/<skill-name>/SKILL.md`, with `name` and `description` in YAML frontmatter.
- Keep supporting files inside the same skill directory and use relative paths to reference them.
- Install imported skills into `.agents/skills/` too; check for existing names before adding or replacing a skill.
- Preserve the `.claude/skills` symlink. Do not replace it with a directory, duplicate skills there, or introduce a sync script.

# Instructions for players' agents

Members can let their own agents, such as Claude Code or a script, play for them. Those agents learn the game only from [public/agents.md](public/agents.md), served at `/agents.md`. Treat it as the public contract of the game API, and keep it current in the same pull request as the change.

- Update it when a change alters a route an agent calls, a request or response field, a status code, a limit, device login, how a token is stored or sent, the rules of a run or how sessions work.
- Describe only what the code does. Check a claim against the route before writing it.
- `tests/agents-doc.test.ts` checks that every route and page it names exists with the method it names. Fields and behaviour are not checked, so read the doc whenever you touch the game API.

# Testing and mocking policy

All coding agents must follow [the verification strategy](docs/verification.md).

- Keep unit tests dependency-free: no database, network, SDK sessions or credentials. Test real owned logic, not mocks of that logic.
- Integration tests must use real application orchestration, Postgres SQL/transactions, Better Auth, Pi SDK, validation and route handlers. Never mock ownership/auth decisions, leases, billing admission/settlement, monitor parsing or transcript repair to make a test pass.
- Stub only external service boundaries (OpenRouter, Resend, Fastmail and Vercel Sandbox). Use the existing transport interception where possible; add only a narrow injection seam when necessary. Do not build a fake database, parallel application or general shell emulator.
- Service fakes must validate requests, maintain the minimal state needed by the scenario and fail on unexpected calls. Never silently fall through to live services or return unconditional success. Exercise failures, timeouts, aborts and retries as well as happy paths.
- Assert observable outcomes: persisted balances/events, denied execution, actual command arguments, HTTP/cookie/stream behavior and cleanup. Mock call counts alone are not proof. Concurrency checks must assert successful admission as well as upper bounds.
- Pair each fake boundary with a small real-service deployment contract check. Fake Vercel Sandbox tests prove orchestration, not Linux execution, VM isolation or network enforcement; those require real Vercel Sandbox smoke tests.
- Use disposable test databases and synthetic credentials. Never use shared `.env.local` credentials, paid services or unscoped cleanup/reconciliation in unattended tests. Live smoke/e2e is opt-in and required before deployment promotion, not pre-commit.
- Measure coverage across all owned runtime source, including unimported files. Coverage complements named security/accounting regressions; do not inflate it with mocks, broad exclusions or assertions of implementation trivia. Report unrun checks honestly.
- Run `npm run check` for offline changes. Use `npm run test:coverage` when changing test coverage; add a targeted regression for changed behavior. Keep the existing Node test runner unless a concrete limitation requires another tool.

# Browser tests and the release gate

The browser stories under `tests/e2e/` run on every pull request as the required `e2e` check. One of them, `tests/e2e/run-gate.test.ts`, also runs on real services against the staging stack before a release. Merging into `main` deploys to production, so a stale story lets a broken change ship. [The verification strategy](docs/verification.md) describes the suite and [the operations guide](deploy/operations.md) describes the release.

- Keep the stories current in the same pull request as the change. When a change alters what a visitor, a member or an admin can see or do in the browser, update every story that covers it. When it adds a journey no story covers, add the story.
- When a change alters a request the app or the worker sends to OpenRouter, Resend, Fastmail or Vercel Sandbox, update the fake under `tests/e2e/` to match the real service. A fake that still accepts the old request hides the break.
- Give each element a story needs a literal `data-testid` under `app/`, and put a state that is shown in words in `data-state`. Stories select with `getByTestId` only and never by the page's wording, so a copy change breaks no story.
- Run `npm run test:e2e` before opening a pull request that touches `app/`, `lib/`, the worker or `tests/e2e/`. It needs Docker and Chromium.
- When a story fails, fix the code. Change the story only when the behaviour changed on purpose, and say so in the pull request.
- Treat the gate story as part of the release. A change to sign-in, starting a run, sending an instruction, the flag upload endpoint, flag receipts or final reviews must keep it passing. A pull request cannot run it on real services, so name the risk in the pull request and watch the `staging` workflow after the merge.
- Add to what runs on real services only when a release must not ship without that proof. Every real run costs money and minutes.
