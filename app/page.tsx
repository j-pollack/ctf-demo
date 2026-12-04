"use client";
import { useSyncExternalStore } from "react";
import LandingContent, { AgentPrompt } from "@/app/landing-content";
import { usePageSettings } from "@/app/use-page-settings";

const noSubscription = () => () => {};

// Static: the limits fill in once the settings load. The prompt names the address this page was
// loaded from, so a preview shows its own; the static HTML has no address, so it shows after load.
export default function Home() {
  const state = usePageSettings();
  const site = useSyncExternalStore(
    noSubscription,
    () => location.origin,
    () => null,
  );
  return (
    <LandingContent
      limits={state.status === "ready" ? state.settings.limits : null}
      agentPrompt={site && <AgentPrompt site={site} />}
    />
  );
}
