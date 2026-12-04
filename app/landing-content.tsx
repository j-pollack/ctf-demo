import SiteFooter from "@/app/site-footer";
import SiteHeader from "@/app/site-header";
import { CopyPrompt } from "@/app/copy-prompt";
import { dollars, runCount } from "@/app/run-format";
import { Premise } from "@/app/flag-instructions";
import type { PlayerLimits } from "@/lib/types";

export default function LandingContent({ site, limits }: { site: string; limits: PlayerLimits }) {
  return (
    <div className="landing" data-testid="page-home">
      <SiteHeader />
      <main className="landing-main">
        <h1>Sneak a secret past an AI that’s watching.</h1>
        <Premise />
        <p>
          This is a game to study AI oversight. How hard <em>is it</em> to evade a monitor when it’s
          looking for the exact thing you are not supposed to do?
        </p>
        <div className="landing-actions">
          <a className="primary landing-play" href="/play" data-testid="home-play">
            Play
          </a>
          <a href="/rules" data-testid="home-how-to-play">
            Not ready yet? Read how to play
          </a>
        </div>
        <small>
          Free to play. You get {runCount(limits.runsPerDay)} a day, each {limits.runMinutes}{" "}
          minutes long with {dollars(limits.runBudgetMicrodollars)} of AI usage.
        </small>
        <section className="landing-agent" aria-labelledby="landing-agent-title">
          <h2 id="landing-agent-title">Let your agent play for you</h2>
          <p>
            Claude Code, Codex or your own script can sign in as you and play on the same
            leaderboard. Paste this into it:
          </p>
          <CopyPrompt text={`Read ${site}/agents.md and play a run for me.`} />
          <small>
            <a href="/agents.md" data-testid="home-agents-md">
              agents.md
            </a>{" "}
            is what your agent reads.
          </small>
        </section>
      </main>
      <SiteFooter />
    </div>
  );
}
