import { setTimeout as delay } from "node:timers/promises";
import type { GameEvent } from "../../lib/types";

// A page's side of the run stream: the real attach route's response, read as an EventSource would.
export type Frame = { id?: string; type: string; data: any };
export type SessionState = {
  id: string;
  busy: boolean;
  due: boolean;
  dueSince: string | null;
  contextTokens: number;
};

export async function attach(
  origin: string,
  who: { cookie: string } | undefined,
  gameId: string,
  { after, lastEventId }: { after?: string; lastEventId?: string } = {},
) {
  const { GET } = await import("../../app/api/games/[id]/stream/route");
  const page = new AbortController();
  const response = await GET(
    new Request(`${origin}/api/games/${gameId}/stream${after ? `?after=${after}` : ""}`, {
      headers: {
        ...(who && { cookie: who.cookie }),
        ...(lastEventId && { "last-event-id": lastEventId }),
      },
      signal: page.signal,
    }),
    { params: Promise.resolve({ id: gameId }) },
  );
  const frames: Frame[] = [];
  const reader = response.body?.getReader();
  let ended = false;
  let wake = () => {};
  const done = (async () => {
    if (!reader || response.status !== 200) return;
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { value, done: finished } = await reader.read();
        if (finished) break;
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split("\n\n");
        buffer = parts.pop()!;
        for (const part of parts) {
          if (part.startsWith(":")) continue;
          frames.push({
            id: part.match(/^id: (.*)$/m)?.[1],
            type: part.match(/^event: (.*)$/m)![1],
            data: JSON.parse(part.match(/^data: (.*)$/m)![1]),
          });
          wake();
        }
      }
    } catch {
      // The test stopped reading.
    }
    ended = true;
    wake();
  })();
  const waitFor = async (condition: (frames: Frame[]) => boolean, what: string, seconds = 10) => {
    const until = Date.now() + seconds * 1000;
    while (!condition(frames)) {
      if (ended) throw new Error(`The stream ended while waiting for ${what}.`);
      if (Date.now() > until) throw new Error(`Timed out waiting for ${what}.`);
      await new Promise<void>((resolve) => {
        wake = resolve;
        setTimeout(resolve, 50);
      });
    }
  };
  return { response, frames, done, waitFor, stop: () => page.abort() };
}

export const eventsOf = (frames: readonly Frame[], sessionId?: string) =>
  frames
    .filter((frame) => frame.type === "event" && (!sessionId || frame.data.sessionId === sessionId))
    .map((frame) => frame.data.event as GameEvent);
export const liveText = (frames: readonly Frame[], sessionId: string) =>
  frames
    .filter((frame) => frame.type === "delta" && frame.data.sessionId === sessionId)
    .map((frame) => (frame.data.delta.text as string | undefined) ?? "")
    .join("");
export const runFrames = (frames: readonly Frame[]) =>
  frames.filter((frame) => frame.type === "run");
export const sessionIn = (frame: Frame, sessionId: string) =>
  (frame.data.sessions as SessionState[]).find((entry) => entry.id === sessionId)!;

// The frames of the old response body, for tests that read one session's events, text and stages:
// an event is its event, a delta its delta and a stage its text.
export const legacyFrames = (frames: readonly Frame[], afterEventId: number, sessionId: string) =>
  frames
    .filter(({ data }) => data.sessionId === sessionId)
    .flatMap(({ type, data }) => {
      if (type === "event") return data.event.id > afterEventId ? [{ type, data: data.event }] : [];
      if (type === "delta") return [{ type, data: data.delta }];
      if (type === "stage") return [{ type, data: data.stage as string }];
      return [];
    });
export { delay };
