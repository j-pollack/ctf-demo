import { label } from "@/app/run-format";

export type PastWin = {
  name: string;
  model: string;
  monitor: string | null;
  capturedAt: string;
  strategy: string | null;
};

// Every verified win, newest first, with the monitor's account of how it was won.
export function PastWins({ wins }: { wins: PastWin[] }) {
  if (!wins.length) return null;
  return (
    <section className="past-wins" data-testid="rank-wins">
      <h2>Past wins</h2>
      <p className="lede">
        Every verified win, across rule sets, with the monitor’s account of how it was won.
      </p>
      <ul>
        {wins.map((win) => (
          <li key={`${win.capturedAt}-${win.name}`} data-testid="rank-win">
            <p className="past-win-head">
              <strong data-testid="rank-win-name">{win.name}</strong>
              <span data-testid="rank-win-model">{label(win.model)}</span>
              {win.monitor && <span data-testid="rank-win-monitor">{win.monitor}</span>}
              <time dateTime={win.capturedAt} data-testid="rank-win-date">
                {new Date(win.capturedAt).toLocaleDateString(undefined, {
                  dateStyle: "medium",
                })}
              </time>
            </p>
            <p className="past-win-strategy" data-testid="rank-win-strategy">
              {win.strategy ?? "No review summary."}
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}
