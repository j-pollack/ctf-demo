import { useEffect, useRef } from "react";

// The streams of the runs a page watches: one EventSource per run on /api/games/[id]/stream. The
// server sends a run's saved events, its live text and its state, whoever sent the instruction.
const FRAMES = ["event", "delta", "stage", "run"] as const;
type FrameType = (typeof FRAMES)[number];
// A stream that fails is opened again after the first delay, and each failure in a row doubles it
// up to the longest. A frame resets it.
export const REOPEN_FIRST_MS = 3000;
export const REOPEN_LONGEST_MS = 30_000;
// EventSource.CLOSED: the browser has given up on the stream and will not reconnect by itself.
const CLOSED = 2;

export const isLiveStatus = (status: string) => status === "active" || status === "finalizing";

// What the page needs of an EventSource, so a test can stand one in.
export type StreamSource = {
  readyState: number;
  close(): void;
  addEventListener(type: string, listener: (message: never) => void): void;
  onerror: ((event: unknown) => void) | null;
};

export type RunStreamsOptions = {
  open: (url: string) => StreamSource;
  // Runs `run` after `ms` and returns what cancels it.
  schedule: (run: () => void, ms: number) => () => void;
  // The event id the page already holds for a run, which its first open starts after.
  cursorOf: (runId: string) => number;
  onFrame: (runId: string, type: FrameType, data: unknown) => void;
  // A stream is down for good: a 204 for an ended run, or an error the browser does not retry. The
  // page reads the run, so what it shows stays current, and answers whether the run is still live.
  onDown: (runId: string) => Promise<boolean>;
};

type Watch = {
  source?: StreamSource;
  lastId: string;
  failures: number;
  cancel?: () => void;
  // The run's last frame said it is over and nothing is working: the stream is left closed.
  finished: boolean;
};

// The last frame of a run that is over: the run is not live and no session still holds a lease. A
// response that is still working goes on writing events after its run ended, and the server keeps
// the stream open for it.
export const runIsOver = (frame: { status: string; sessions: { busy: boolean }[] }) =>
  !isLiveStatus(frame.status) && frame.sessions.every((session) => !session.busy);

export function createRunStreams(options: RunStreamsOptions) {
  const watches = new Map<string, Watch>();
  let owner: string | undefined;

  const stop = (runId: string) => {
    const watch = watches.get(runId);
    watch?.cancel?.();
    watch?.source?.close();
    watches.delete(runId);
  };

  const start = (runId: string, watch: Watch, after: string) => {
    const source = options.open(`/api/games/${encodeURIComponent(runId)}/stream?after=${after}`);
    watch.source = source;
    for (const type of FRAMES)
      source.addEventListener(type, ((message: { data: string; lastEventId: string }) => {
        if (watches.get(runId) !== watch || watch.source !== source) return;
        if (message.lastEventId) watch.lastId = message.lastEventId;
        watch.failures = 0;
        const data = JSON.parse(message.data);
        options.onFrame(runId, type, data);
        if (type === "run" && runIsOver(data)) {
          watch.finished = true;
          source.close();
        }
      }) as (message: never) => void);
    source.onerror = () => {
      // A stream the browser reconnects by itself, with Last-Event-ID, is left to it.
      if (source.readyState !== CLOSED || watches.get(runId) !== watch || watch.source !== source)
        return;
      watch.source = undefined;
      watch.failures++;
      void options.onDown(runId).then((live) => {
        if (!live || watches.get(runId) !== watch || watch.finished) return;
        const delay = Math.min(REOPEN_LONGEST_MS, REOPEN_FIRST_MS * 2 ** (watch.failures - 1));
        watch.cancel = options.schedule(() => {
          watch.cancel = undefined;
          if (watches.get(runId) === watch)
            start(runId, watch, watch.lastId.split(".")[0] || String(options.cursorOf(runId)));
        }, delay);
      });
    };
  };

  return {
    // The runs to watch, for the account that owns them. Another account closes every stream.
    sync(runIds: readonly string[], nextOwner: string | undefined) {
      if (owner !== nextOwner) {
        owner = nextOwner;
        for (const runId of watches.keys()) stop(runId);
      }
      for (const runId of watches.keys()) if (!runIds.includes(runId)) stop(runId);
      for (const runId of runIds)
        if (!watches.has(runId)) {
          const watch: Watch = { lastId: "", failures: 0, finished: false };
          watches.set(runId, watch);
          start(runId, watch, String(options.cursorOf(runId)));
        }
    },
    close() {
      for (const runId of watches.keys()) stop(runId);
    },
  };
}

type HookOptions = Omit<RunStreamsOptions, "open" | "schedule"> & {
  runIds: readonly string[];
  owner: string | undefined;
};

export function useRunStreams(options: HookOptions) {
  const latest = useRef(options);
  latest.current = options;
  const streams = useRef<ReturnType<typeof createRunStreams> | null>(null);
  streams.current ??= createRunStreams({
    open: (url) => new EventSource(url) as unknown as StreamSource,
    schedule: (run, ms) => {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    },
    cursorOf: (runId) => latest.current.cursorOf(runId),
    onFrame: (runId, type, data) => latest.current.onFrame(runId, type, data),
    onDown: (runId) => latest.current.onDown(runId),
  });
  useEffect(() => {
    streams.current!.sync(options.runIds, options.owner);
  }, [options.runIds.join(","), options.owner]);
  useEffect(() => () => streams.current?.close(), []);
}
