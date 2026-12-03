import { afterResponse } from "./auth";
import { RUN_ENDED_TEXT } from "./file-messages";
import type { Acted, Withheld } from "./file-pane";
import { checkOrigin, checkSameSite, errorResponse, player } from "./http";
import { deleteSpriteAfterEnd } from "./monitor-commands";

const NO_STORE = { "Cache-Control": "no-store" };
// The most a JSON body can be: 256 KB of text with every character escaped as \uXXXX, and a path.
export const FILE_BODY_LIMIT = 1_600_000;
export const FILE_BODY_TOO_LONG = "That content is too long.";

export const stored = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: NO_STORE });

// A change answers `{ ok: true }`, or is withheld because it ended the run.
export const changed = (acted: Acted<void>, status = 200) =>
  acted.status === "done" ? stored({ ok: true }, status) : acted;

// The one shape of every file route: a same-site, signed-in owner, and no caching. A change also
// needs the request's own origin. A handler that returns a catch ends the run, so its response is
// withheld and the sandbox is deleted after it.
export async function fileRoute(
  request: Request,
  handler: (user: { id: string }) => Promise<Response | Withheld>,
  changes = false,
) {
  try {
    checkSameSite(request);
    if (changes) checkOrigin(request);
    const result = await handler(await player(request));
    if (result instanceof Response) return result;
    if (result.endedSprite) afterResponse(deleteSpriteAfterEnd(result.endedSprite));
    return stored({ error: RUN_ENDED_TEXT }, 409);
  } catch (error) {
    const response = errorResponse(error);
    response.headers.set("Cache-Control", "no-store");
    return response;
  }
}
