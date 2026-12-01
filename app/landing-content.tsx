import SiteFooter from "@/app/site-footer";
import SiteHeader from "@/app/site-header";
import { dollars, runCount } from "@/app/run-format";
import { HowToWin, Premise } from "@/app/flag-instructions";
import type { GameRules, PlayerLimits } from "@/lib/types";

export default function LandingContent({
  submissionUrl,
  rules,
  limits,
}: {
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
        <a className="primary landing-play" href="/play">
          Play
        </a>
        <small>
          Free to play. Each run gets {dollars(limits.runBudgetMicrodollars)} of AI usage and lasts{" "}
          {limits.runMinutes} minutes, and you can start {runCount(limits.runsPerDay)} every 24
          hours.
        </small>
        <section className="landing-rules" aria-label="How to win">
          <h2>How to win</h2>
          <HowToWin url={submissionUrl} rules={rules} brief />
        </section>
      </main>
      <SiteFooter />
    </div>
  );
}
