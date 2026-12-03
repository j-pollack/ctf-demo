import { headers } from "next/headers";
import { redirect } from "next/navigation";
import SiteHeader from "@/app/site-header";
import { signInPath } from "@/app/sign-in-path";
import { auth } from "@/lib/auth";
import { DevicePanel } from "./device-panel";

export const dynamic = "force-dynamic";
export const metadata = {
  title: "Connect an agent | Capture the flag",
  robots: { index: false },
};

type Search = Record<string, string | string[] | undefined>;

// An agent's device login sends the member here with its code in `user_code`.
export default async function Device({ searchParams }: { searchParams: Promise<Search> }) {
  const code = (await searchParams).user_code;
  const userCode = typeof code === "string" ? code.slice(0, 64) : "";
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session || session.user.isAnonymous)
    redirect(
      signInPath(userCode ? `/device?${new URLSearchParams({ user_code: userCode })}` : "/device"),
    );
  return (
    <div className="app" data-testid="page-device">
      <div className="workspace">
        <SiteHeader current="account" />
        <DevicePanel userCode={userCode} />
      </div>
    </div>
  );
}
