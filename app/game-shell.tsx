"use client";
import GameUI from "@/app/game-ui";
import SiteHeader from "@/app/site-header";
import { usePageSettings } from "@/app/use-page-settings";

// The game needs its settings before it can act on limits, so it waits for them under the header.
export default function GameShell({ models }: { models: string[] }) {
  const state = usePageSettings();
  if (state.status === "ready") return <GameUI models={models} {...state.settings} />;
  return (
    <div className="app">
      <div className="workspace">
        <SiteHeader />
        <p role="status" data-testid="game-settings" data-state={state.status}>
          {state.status === "failed" ? "The game could not load. Reload the page." : "Loading…"}
        </p>
      </div>
    </div>
  );
}
