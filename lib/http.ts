import { auth } from "./auth";
import { GameError } from "./policy";
// A member's agent sends the token from device login as `Authorization: Bearer <token>`. Only the
// game routes, through player(), accept it: every other session read, admin checks included, sees
// cookies alone, so a leaked agent token can play but cannot manage the account.
const bearerToken = (headers: Headers) => {
  const header = headers.get("authorization");
  return header?.slice(0, 7).toLowerCase() === "bearer " ? header.slice(7).trim() : undefined;
};
async function sessionOf(request: Request) {
  const token = bearerToken(request.headers);
  if (token === undefined) return auth.api.getSession({ headers: request.headers });
  const found = token ? await (await auth.$context).internalAdapter.findSession(token) : null;
  return found && found.session.expiresAt > new Date() ? found : null;
}
export async function player(request: Request) {
  const session = await sessionOf(request);
  // Members only: guest sessions from before sign-in became required can't play.
  if (!session || session.user.isAnonymous) throw new GameError("Sign in to play.", 401);
  return { id: session.user.id, displayName: session.user.displayName ?? null };
}
// The Origin check stops another site's page from riding the session cookie. A page cannot attach
// an Authorization header cross-site without a CORS preflight, which the app never answers, so a
// bearer request needs no Origin. player() refuses an invalid token.
export function checkOrigin(request: Request) {
  if (bearerToken(request.headers) !== undefined) return;
  const origin = request.headers.get("origin");
  const expected = new URL(request.url).origin;
  if (
    !origin ||
    (origin !== expected &&
      origin !== process.env.BETTER_AUTH_URL &&
      origin !== process.env.SITE_URL?.replace(/\/$/, "") &&
      origin !== `https://${process.env.VERCEL_URL}`)
  )
    throw new GameError("Request origin is not allowed.", 403);
}
// A GET that can end a run must not be fired from another site. Clients that send no header, such
// as older browsers and server-side callers, are let through.
export function checkSameSite(request: Request) {
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && site !== "none")
    throw new GameError("Request origin is not allowed.", 403);
}
export async function body(request: Request, limit = 20000, tooLong = "Instruction is too long.") {
  if (Number(request.headers.get("content-length") ?? 0) > limit) throw new GameError(tooLong, 413);
  const reader = request.body?.getReader();
  if (!reader) throw new GameError("A request body is required.");
  let text = "",
    size = 0;
  const decoder = new TextDecoder();
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new GameError(tooLong, 413);
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
  let value: unknown;
  try {
    value = JSON.parse(text + decoder.decode());
  } catch {
    throw new GameError("Invalid request.");
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new GameError("Request body must be a JSON object.", 400);
  return value as Record<string, unknown>;
}
// A GameError is a refusal the caller can read. Anything else reaches the caller as one generic
// line, so the log is the only place its cause is kept.
// A client that went away mid-request, a page that reloaded: Node ends its request with this error.
// It says nothing of the server, and the caller is gone.
export const isClientAbort = (error: unknown) =>
  error instanceof Error &&
  (error as { code?: unknown }).code === "ECONNRESET" &&
  error.message === "aborted";
export function logUnexpected(error: unknown) {
  if (error instanceof GameError || isClientAbort(error)) return;
  console.error(
    JSON.stringify({
      event: "route.failed",
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
      code: (error as { code?: unknown } | null)?.code,
    }),
  );
}
export function errorResponse(error: unknown) {
  logUnexpected(error);
  return Response.json(
    {
      error:
        error instanceof GameError
          ? error.message
          : "The service could not complete this request. Try again.",
    },
    { status: error instanceof GameError ? error.status : 503 },
  );
}
