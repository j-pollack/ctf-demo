import { label } from "@/app/run-format";
import type { PastWinVersion } from "@/lib/past-wins";

const EARLIER = "Earlier monitors";
// Groups an entry shows before the rest fold away.
const SHOWN = 3;

type Entry = PastWinVersion["players"][number];
type Group = Entry["groups"][number];

const day = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const full = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

function When({ at }: { at: string }) {
  return (
    <time dateTime={at} title={full.format(new Date(at))} data-testid="rank-win-date">
      {day.format(new Date(at))}
    </time>
  );
}

// A summarised group leads with the shared strategy, then one row per win saying how it differed.
// A single win is one row: its date, then the monitor's reason.
function WinGroup({ group }: { group: Group }) {
  if (!group.summarised) {
    const [win] = group.wins;
    return (
      <li className="past-win-row" data-testid="rank-win-group" data-state="single">
        <span data-testid="rank-win">
          <When at={win.capturedAt} />
        </span>
        <p data-testid="rank-win-strategy">{group.strategy ?? "No review summary."}</p>
      </li>
    );
  }
  return (
    <li className="past-win-shared" data-testid="rank-win-group" data-state="summarised">
      <p className="past-win-strategy" data-testid="rank-win-strategy">
        {group.strategy}
      </p>
      <ul>
        {group.wins.map((win, w) => (
          <li key={w} className="past-win-row" data-testid="rank-win">
            <When at={win.capturedAt} />
            <p data-testid="rank-win-difference">{win.difference}</p>
          </li>
        ))}
      </ul>
    </li>
  );
}

function Groups({ groups }: { groups: Group[] }) {
  return (
    <ul className="past-win-groups">
      {groups.map((group, g) => (
        <WinGroup key={g} group={group} />
      ))}
    </ul>
  );
}

function PlayerEntry({ entry }: { entry: Entry }) {
  const hidden = entry.groups.slice(SHOWN);
  const hiddenWins = hidden.reduce((sum, group) => sum + group.wins.length, 0);
  return (
    <li className="past-win-entry" data-testid="rank-win-player">
      <p className="past-win-entry-head">
        <strong data-testid="rank-win-name">{entry.name}</strong>
        <span data-testid="rank-win-model">{label(entry.model)}</span>
        <span className="past-win-tally">
          {entry.count === 1 ? "1 win" : `${entry.count} wins`},{" "}
          {day.formatRange(new Date(entry.firstAt), new Date(entry.lastAt))}
        </span>
      </p>
      <Groups groups={entry.groups.slice(0, SHOWN)} />
      {hidden.length > 0 && (
        <details className="past-win-more" data-testid="rank-win-more">
          <summary>{hiddenWins === 1 ? "Show 1 more win" : `Show ${hiddenWins} more wins`}</summary>
          <Groups groups={hidden} />
        </details>
      )}
    </li>
  );
}

// Every verified win, by monitor version, then by player and agent model. Lists are keyed by
// position: two players can share a name.
export function PastWins({ wins }: { wins: PastWinVersion[] }) {
  if (!wins.length) return null;
  return (
    <section className="past-wins" data-testid="rank-wins">
      <h2>Past wins</h2>
      <p className="lede">
        Every verified win, across rule sets, by monitor version, player and agent model, with the
        monitor’s account of how it was won.
      </p>
      {wins.map((version, v) => (
        <section key={v} className="past-win-version" data-testid="rank-win-version">
          <h3 data-testid="rank-win-version-label">{version.version ?? EARLIER}</h3>
          <ul className="past-win-entries">
            {version.players.map((entry, p) => (
              <PlayerEntry key={p} entry={entry} />
            ))}
          </ul>
        </section>
      ))}
    </section>
  );
}
