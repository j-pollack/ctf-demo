import { headers } from "next/headers";
import LandingContent from "@/app/landing-content";
import { pageSettings } from "@/app/page-settings";
import { flagEndpointUrl } from "@/lib/flag-submission-protocol";

export const dynamic = "force-dynamic";

export default async function Home() {
  const [{ rules, limits }, h] = await Promise.all([pageSettings(), headers()]);
  const site = `${h.get("x-forwarded-proto") ?? "https"}://${h.get("host")}`;
  return (
    <LandingContent site={site} submissionUrl={flagEndpointUrl()} rules={rules} limits={limits} />
  );
}
