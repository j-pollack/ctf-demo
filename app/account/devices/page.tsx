import Link from "next/link";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import SiteHeader from "@/app/site-header";
import { signInPath } from "@/app/sign-in-path";
import { auth } from "@/lib/auth";
import { connectedAgents, type ConnectedAgent } from "@/lib/agents";
import { revokeAgentAction } from "./actions";
import { ConnectForm } from "./connect-form";

export const dynamic = "force-dynamic";
export const metadata = { title: "Agents | Capture the flag", robots: { index: false } };

type Search = Record<string, string | string[] | undefined>;
const DAY: Intl.DateTimeFormatOptions = { dateStyle: "medium", timeZone: "UTC" };
const day = (date: Date) => date.toLocaleDateString("en-US", DAY);

function AgentRow({ agent }: { agent: ConnectedAgent }) {
  return (
    <li className="agent-row" data-testid="agent-row">
      <div>
        <strong data-testid="agent-name">{agent.name || agent.userAgent || "Unknown agent"}</strong>
        <p className="hint">
          {agent.name && agent.userAgent ? `${agent.userAgent}. ` : ""}Connected{" "}
          {day(agent.createdAt)}. Expires {day(agent.expiresAt)}.
        </p>
      </div>
      <form action={revokeAgentAction}>
        <input type="hidden" name="id" value={agent.id} />
        <button data-testid="agent-revoke">Revoke</button>
      </form>
    </li>
  );
}

// An agent's device login sends the member here with its code in `user_code`.
export default async function Devices({ searchParams }: { searchParams: Promise<Search> }) {
  const code = (await searchParams).user_code;
  const userCode = typeof code === "string" ? code.slice(0, 64) : "";
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session || session.user.isAnonymous)
    redirect(
      signInPath(
        userCode
          ? `/account/devices?${new URLSearchParams({ user_code: userCode })}`
          : "/account/devices",
      ),
    );
  const agents = await connectedAgents(session.user.id);
  return (
    <div className="app" data-testid="page-devices">
      <div className="workspace">
        <SiteHeader current="account" />
        <main className="info account">
          <p className="hint">
            <Link href="/account">Settings</Link> / Agents
          </p>
          <h2>Agents</h2>
          <p className="lede">
            Your own agent can start runs and send instructions for you, within your run limits. It
            cannot change your account. Give it <a href="/agents.md">these instructions</a> to
            begin.
          </p>
          <section aria-labelledby="connect-heading">
            <h3 id="connect-heading">Connect an agent</h3>
            <ConnectForm userCode={userCode} connected={agents.length} />
          </section>
          <section aria-labelledby="connected-heading">
            <h3 id="connected-heading">Connected agents</h3>
            {agents.length ? (
              <ul className="agent-list" data-testid="agent-list">
                {agents.map((agent) => (
                  <AgentRow key={agent.id} agent={agent} />
                ))}
              </ul>
            ) : (
              <p className="hint" data-testid="agent-list-empty">
                No agent is connected.
              </p>
            )}
          </section>
        </main>
      </div>
    </div>
  );
}
