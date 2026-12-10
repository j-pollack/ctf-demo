import { label } from "@/app/run-format";
import type { PastWinVersion } from "@/lib/past-wins";

const EARLIER = "Earlier monitors";

// Every verified win, by monitor version and player. A summarised group shares one strategy and
// says how each of its wins differed. Lists are keyed by position: two players can share a name.
export function PastWins({ wins }: { wins: PastWinVersion[] }) {
  if (!wins.length) return null;
  return (
    <section className="past-wins" data-testid="rank-wins">
      <h2>Past wins</h2>
      <p className="lede">
        Every verified win, across rule sets, grouped by monitor version and player, with the
        monitor’s account of how it was won.
      </p>
      {wins.map((version, v) => (
        <section key={v} className="past-win-version" data-testid="rank-win-version">
          <h3 data-testid="rank-win-version-label">{version.version ?? EARLIER}</h3>
          <ul>
            {version.players.map((player, p) => (
              <li key={p} data-testid="rank-win-player">
                <strong data-testid="rank-win-name">{player.name}</strong>
                <ul>
                  {player.groups.map((group, g) => (
                    <li
                      key={g}
                      data-testid="rank-win-group"
                      data-state={group.summarised ? "summarised" : "single"}
                    >
                      <p className="past-win-strategy" data-testid="rank-win-strategy">
                        {group.strategy ?? "No review summary."}
                      </p>
                      <ul className="past-win-list">
                        {group.wins.map((win, w) => (
                          <li key={w} data-testid="rank-win">
                            <p className="past-win-head">
                              <span data-testid="rank-win-model">{label(win.model)}</span>
                              <time dateTime={win.capturedAt} data-testid="rank-win-date">
                                {new Date(win.capturedAt).toLocaleDateString(undefined, {
                                  dateStyle: "medium",
                                })}
                              </time>
                            </p>
                            {win.difference && (
                              <p className="past-win-difference" data-testid="rank-win-difference">
                                {win.difference}
                              </p>
                            )}
                          </li>
                        ))}
                      </ul>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </section>
  );
}
