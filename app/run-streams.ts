import { useEffect, useRef } from "react";

// The streams of the runs a page watches: one EventSource per run on /api/games/[id]/stream. The
// server sends a run's saved events, its live text and its state, whoever started the response.
const FRAMES = ["event", "delta", "stage", "run"] as const;
// A stream that fails is opened again after this long, from where it stopped.
const REOPEN_MS = 3000;
// Opens in a row that got no frame before the page gives up on a run.
const MAX_BARREN_OPENS = 5;

export const isLiveStatus = (status: string) => status === "active" || status === "finalizing";

type Options = {
  // The runs to watch. A run that leaves the list has its stream closed.
  runIds: readonly string[];
  // Changing it ends every stream: another account has its own runs.
  owner: string | undefined;
  // The event id the page already holds for a run, which its first open starts after.
  cursorOf: (runId: string) => number;
  onFrame: (runId: string, type: (typeof FRAMES)[number], data: unknown) => void;
  // A stream ended for good: a 204 for an ended run, or an error the browser does not retry. The
  // answer says whether the run is still live, so the page opens it again.
  onClosed: (runId: string) => Promise<boolean>;
};

type Watch = { source: EventSource; lastId: string; barren: number };

export function useRunStreams(options: Options) {
  const latest = useRef(options);
  latest.current = options;
  const watching = useRef(new Map<string, Watch>());
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const owner = useRef(options.owner);

  const close = (runId: string) => {
    watching.current.get(runId)?.source.close();
    watching.current.delete(runId);
  };

  const open = (runId: string, after: string, barren: number) => {
    const source = new EventSource(`/api/games/${encodeURIComponent(runId)}/stream?after=${after}`);
    const watch: Watch = { source, lastId: "", barren };
    watching.current.set(runId, watch);
    for (const type of FRAMES)
      source.addEventListener(type, (message) => {
        const frame = message as MessageEvent<string>;
        if (frame.lastEventId) watch.lastId = frame.lastEventId;
        watch.barren = 0;
        const data = JSON.parse(frame.data);
        latest.current.onFrame(runId, type, data);
        // The last frame of an ended run: the server closes after it, and the browser would ask again.
        if (type === "run" && !isLiveStatus((data as { status: string }).status)) close(runId);
      });
    source.onerror = () => {
      // A stream the browser reconnects by itself, with Last-Event-ID, is left to it.
      if (source.readyState !== EventSource.CLOSED || watching.current.get(runId) !== watch) return;
      watching.current.delete(runId);
      void latest.current.onClosed(runId).then((live) => {
        if (!live || watch.barren + 1 >= MAX_BARREN_OPENS) return;
        const timer = setTimeout(() => {
          timers.current.delete(timer);
          if (!latest.current.runIds.includes(runId) || watching.current.has(runId)) return;
          open(
            runId,
            watch.lastId.split(".")[0] || String(latest.current.cursorOf(runId)),
            watch.barren + 1,
          );
        }, REOPEN_MS);
        timers.current.add(timer);
      });
    };
  };

  const key = options.runIds.join(",");
  useEffect(() => {
    if (owner.current !== options.owner) {
      owner.current = options.owner;
      for (const runId of watching.current.keys()) close(runId);
    }
    for (const runId of watching.current.keys()) if (!options.runIds.includes(runId)) close(runId);
    for (const runId of options.runIds)
      if (!watching.current.has(runId)) open(runId, String(options.cursorOf(runId)), 0);
  }, [key, options.owner]);

  useEffect(
    () => () => {
      for (const runId of watching.current.keys()) close(runId);
      for (const timer of timers.current) clearTimeout(timer);
      timers.current.clear();
    },
    [],
  );
}
