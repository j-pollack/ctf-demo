import { headers } from "next/headers";
import LandingContent from "@/app/landing-content";
import { pageSettings } from "@/app/page-settings";

export const dynamic = "force-dynamic";

export default async function Home() {
  const [{ limits }, h] = await Promise.all([pageSettings(), headers()]);
  const site = `${h.get("x-forwarded-proto") ?? "https"}://${h.get("host")}`;
  return <LandingContent site={site} limits={limits} />;
}
