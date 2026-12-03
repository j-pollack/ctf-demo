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
5. **Revocation.** Superseded by the review changes below.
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
- Browser story `tests/e2e/agent-play.test.ts`: the agent requests a code, the member approves at `/account/devices`, the agent starts a run and sends an instruction with the token, and the member sees the run and the agent in the list. Revoking it stops the token. `AG2` denies a code: the agent's poll answers `access_denied` and the spent code cannot be approved later. `AG3` corrects a mistyped code and approves it.

## Out of scope

MCP server, CLI, an agent marker on the leaderboard. See the decisions of 2026-12-02.

## Review changes, 2026-12-02

The member tested the preview and asked for five changes.

1. **Buttons.** Approve and Deny sit side by side.
2. **A corrected code still failed.** The device plugin allows 5 checks of `/device` per IP address in 30 minutes, then answers 429 for every code. The page dropped the server's message and showed its fallback. A custom rule allows 10 per minute instead: a code has 8 characters from a 32-letter set and expires in 30 minutes, so guessing stays infeasible. The page shows the server's message and clears the error when the code is edited.
3. **Location.** The page moves from `/device` to `/account/devices`, under the account page that the menu calls Settings.
4. **Connected agents.** A `session.agent` column, set by a `session.create.before` hook when the session comes from `/device/token`, marks agent sessions. The page lists the member's unexpired agent sessions, and each has a Revoke form. The server action deletes only an agent session the signed-in member owns, read from the cookie session.
5. **Account page.** The "Sign out other sessions" button goes. An Agents section links to `/account/devices`.

## Agent names and token handling, 2026-12-03

- **Names.** The agent proposes a name with `client_name` on `/device/code`, through the device plugin's `grant` option in `lib/agent-grant.ts`. The approval page has two steps: Continue looks the code up and shows the proposed name, which the member may edit before Approve. `approveAgent` stores the edit on the code and approves it in one server action. The plugin deletes the code just before it creates the session, so the name passes from redemption to the session hook through an in-process map within the token request. `lib/agent-name.ts` keeps a name to one line of at most 60 characters with no control or format characters.
- **Token handling.** Harnesses avoid secrets in their context. `agents.md` now has the agent pipe the token straight into `$HOME/.config/ctf/auth`, mode 600, and send it with `curl -H @file`, so the token is not printed or repeated in commands. A later session reuses the file after checking it.
- **Next.** A remote MCP server with OAuth, so a harness like Claude Code holds the token itself and the model never sees it. That is a separate pull request.
