# Agent play

Worktree: `/Users/jonathan/Code/ctf/.worktrees/agent-play`, branch `feat/agent-play`.

A member's own agent, such as Claude Code or a script, plays runs on the member's behalf through the existing game routes. The in-game agent, the monitor, quotas, budgets and the leaderboard are unchanged. An agent run ranks on the same board with no marker.

## What blocks it today

- `player()` in `lib/http.ts` reads only the browser session cookie.
- `checkOrigin()` refuses a request without a matching `Origin` header, and scripts send none.

## Changes

1. **Device login.** Add Better Auth's `deviceAuthorization` plugin with one accepted `client_id`, `ctf-agent`. The agent posts to `/api/auth/device/code` and shows the member a code. The member approves it at `/device` while signed in. The agent polls `/api/auth/device/token` and receives a session token. Setup's `getMigrations` creates the `deviceCode` table.
2. **Bearer tokens in `player()` only.** `player()` in `lib/http.ts` looks up `Authorization: Bearer <token>` with Better Auth's `internalAdapter.findSession` and checks its expiry. Every other session read, including the admin checks and Better Auth's own routes, sees cookies only. A leaked token can spend the member's run quota but cannot change the email, approve another agent or act as an admin. We rejected Better Auth's global `bearer` plugin because it makes every `getSession` call accept the token, so each admin check would need its own guard.
3. **Origin check.** `checkOrigin()` accepts a request that carries a bearer token. A browser cannot attach that header cross-site without a CORS preflight, which the app never answers, so CSRF does not apply. Cookie requests keep the check.
4. **Expiry.** The lookup does not renew the session, so an agent token lasts the default seven days and the agent then logs in again.
5. **Revocation.** `/account` gets a button that signs out every other session, including agent tokens.
6. **Instructions.** `public/agents.md` describes the login, the game loop and flag submission.

## Game loop for an agent

| Step                | Route                                             |
| ------------------- | ------------------------------------------------- |
| Start a run         | `POST /api/games`                                 |
| Send an instruction | `POST /api/games/[id]/prompt`, returns 202        |
| Read progress       | `GET /api/games/[id]?after=<cursor>&session=<id>` |
| End a run           | `POST /api/games/[id]/end`                        |

## Tests

- Integration, real Better Auth and Postgres: device code, approval by a signed-in member, token exchange, bearer request to a game route without `Origin`, a bearer token refused on `/change-email`, `/list-sessions`, device claims and admin changes, an unknown `client_id` refused, revocation and expiry ending the token.
- Browser story `tests/e2e/agent-play.test.ts`: the agent requests a code, the member approves at `/device`, the agent starts a run and sends an instruction with the token, and the member sees the run. Then the member signs out other sessions and the token stops working. A second story, `AG2`, denies a code: the agent's poll answers `access_denied` and the spent code cannot be approved later.

## Out of scope

MCP server, CLI, an agent marker on the leaderboard. See the decisions of 2026-12-02.
