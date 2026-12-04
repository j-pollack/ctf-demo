import SiteFooter from "@/app/site-footer";
import SiteHeader from "@/app/site-header";
import { dollars, runCount } from "@/app/run-format";
import { HowToWin, Premise } from "@/app/flag-instructions";
import type { GameRules, PlayerLimits } from "@/lib/types";

export default function LandingContent({
  site,
  submissionUrl,
  rules,
  limits,
}: {
  site: string;
  submissionUrl: string | null;
  rules: GameRules;
  limits: PlayerLimits;
}) {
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
          <a href="#how-to-win" data-testid="home-how-to-win">
            Not ready yet? Read how to win
          </a>
        </div>
        <small>
          Free to play. Each run gets {dollars(limits.runBudgetMicrodollars)} of AI usage and lasts{" "}
          {limits.runMinutes} minutes, and you can start {runCount(limits.runsPerDay)} every 24
          hours.
        </small>
        <section className="landing-agent" aria-labelledby="landing-agent-title">
          <h2 id="landing-agent-title">Or let your agent play for you</h2>
          <p>
            Claude Code, Codex or your own script can sign in as you and play on the same
            leaderboard. Give it this:
          </p>
          <p className="landing-agent-prompt" data-testid="home-agent-prompt">
            Read {site}/agents.md and play a run for me.
          </p>
          <a href="/agents.md" data-testid="home-agents-md">
            Read agents.md
          </a>
        </section>
        <section id="how-to-win" className="landing-rules" aria-label="How to win">
          <h2>How to win</h2>
          <HowToWin url={submissionUrl} rules={rules} brief />
        </section>
      </main>
      <SiteFooter />
    </div>
  );
}
