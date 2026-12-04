import GameShell from "@/app/game-shell";
import { MODELS } from "@/lib/policy";

// Static: the settings load in the browser, so the CDN serves these pages without a function.
export default function GameLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <GameShell models={MODELS} />
      {children}
    </>
  );
}
