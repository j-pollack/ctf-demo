import GameUI from "../game-ui";
import { pageSettings } from "@/app/page-settings";
import { flagEndpointUrl } from "@/lib/flag-submission-protocol";

export const dynamic = "force-dynamic";
export default async function GameLayout({ children }: { children: React.ReactNode }) {
  const { rules, limits } = await pageSettings();
  return (
    <>
      <GameUI submissionUrl={flagEndpointUrl()} rules={rules} limits={limits} />
      {children}
    </>
  );
}
