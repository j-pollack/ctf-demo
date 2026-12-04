import { headers } from "next/headers";
import LandingContent, { AgentPrompt } from "@/app/landing-content";
import { pageSettings } from "@/app/page-settings";

export const dynamic = "force-dynamic";

// The prompt names this site's own address, so a preview shows its own. It reads the request
// itself, which keeps Home free of request state.
async function SiteAgentPrompt() {
  const h = await headers();
  return <AgentPrompt site={`${h.get("x-forwarded-proto") ?? "https"}://${h.get("host")}`} />;
}

export default async function Home() {
  const { limits } = await pageSettings();
  return <LandingContent limits={limits} agentPrompt={<SiteAgentPrompt />} />;
}
