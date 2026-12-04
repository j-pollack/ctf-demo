"use client";
import LandingContent from "@/app/landing-content";
import { usePageSettings } from "@/app/use-page-settings";

// Static: the parts that show settings fill in once they load.
export default function Home() {
  const state = usePageSettings();
  return <LandingContent settings={state.status === "ready" ? state.settings : null} />;
}
