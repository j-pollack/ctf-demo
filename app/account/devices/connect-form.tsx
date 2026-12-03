"use client";
import { useRouter } from "next/navigation";
import React, { useEffect, useState } from "react";
import { authClient } from "@/lib/auth-client";
import { AGENT_NAME_MAX } from "@/lib/agent-name";
import { useFramedShell } from "@/app/framed-shell";
import { approveAgentAction } from "./actions";

type Status = "idle" | "review" | "approved" | "connected" | "late" | "denied" | "error";
type Failure = { error_description?: string; message?: string } | null;
// An approved agent gets its session on its next poll, every 5 seconds by default. The page reads
// the list again until the agent shows up, or gives up after a minute.
const REFRESH_MS = 2_000;
const WAIT_MS = 60_000;

// The server's words, which name the actual problem: a wrong code, an expired one, or too many tries.
const reason = (error: Failure) =>
  error?.error_description || error?.message || "Could not check that code. Try again.";

// Claims the code for this member and reads what the agent calls itself.
async function lookUp(userCode: string) {
  const claimed = await authClient.device({ query: { user_code: userCode } });
  if (claimed.error) throw new Error(reason(claimed.error as Failure));
  if (claimed.data.status !== "pending")
    throw new Error("This code was already used. Ask your agent for a new one.");
  const proposed = (claimed.data as { agent_name?: string | null }).agent_name;
  return proposed ?? "";
}

// Reads the server's list again while an approved agent has not shown up in it.
function useAwaitAgent(connected: number) {
  const router = useRouter();
  const [before, setBefore] = useState<number | null>(null);
  const [late, setLate] = useState(false);
  const arrived = before !== null && connected > before;
  useEffect(() => {
    if (before === null || arrived) return;
    const poll = setInterval(() => router.refresh(), REFRESH_MS);
    const stop = setTimeout(() => {
      clearInterval(poll);
      setLate(true);
    }, WAIT_MS);
    return () => {
      clearInterval(poll);
      clearTimeout(stop);
    };
  }, [before, arrived, router]);
  const start = () => {
    setLate(false);
    setBefore(connected);
  };
  return { start, arrived, late };
}

const MESSAGES: Partial<Record<Status, string>> = {
  approved: "Approved. Waiting for your agent to check in…",
  connected: "Connected. Your agent is listed below.",
  late: "Your agent has not checked in yet. Reload this page once it has.",
  denied: "Denied. Your agent was not connected.",
};

export function ConnectForm({
  userCode: initial,
  connected,
}: {
  userCode: string;
  connected: number;
}) {
  const awaited = useAwaitAgent(connected);
  const [userCode, setUserCode] = useState(initial);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<Status>("idle");
  const [error, setError] = useState("");
  useFramedShell(true);
  async function run(step: () => Promise<Status>) {
    setBusy(true);
    setError("");
    try {
      setStatus(await step());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setStatus((current) => (current === "review" ? "review" : "error"));
    } finally {
      setBusy(false);
    }
  }
  const code = userCode.trim();
  const review = () =>
    run(async () => {
      setName(await lookUp(code));
      return "review";
    });
  const approve = () =>
    run(async () => {
      const { error } = await approveAgentAction(code, name);
      if (error) throw new Error(error);
      awaited.start();
      return "approved";
    });
  const deny = () =>
    run(async () => {
      const result = await authClient.device.deny({ userCode: code });
      if (result.error) throw new Error(reason(result.error as Failure));
      return "denied";
    });
  const reviewing = status === "review";
  const decided = !["idle", "review", "error"].includes(status);
  const shown: Status =
    status !== "approved" ? status : awaited.arrived ? "connected" : awaited.late ? "late" : status;
  return (
    <form
      className="account-form"
      onSubmit={(event) => {
        event.preventDefault();
        void (reviewing ? approve() : review());
      }}
    >
      <label htmlFor="user-code">Code</label>
      <p id="user-code-hint" className="hint">
        Approve only a code your own agent showed you.
      </p>
      <input
        id="user-code"
        autoComplete="off"
        autoCapitalize="characters"
        spellCheck={false}
        required
        maxLength={64}
        aria-describedby="user-code-hint user-code-error"
        aria-invalid={!!error && !reviewing}
        value={userCode}
        readOnly={reviewing || decided}
        onChange={(event) => {
          setUserCode(event.target.value);
          setError("");
          setStatus("idle");
        }}
        data-testid="device-code-input"
      />
      {reviewing || decided ? (
        <>
          <label htmlFor="agent-name">Name</label>
          <p id="agent-name-hint" className="hint">
            Suggested by the agent. Change it to anything that helps you recognize it.
          </p>
          <input
            id="agent-name"
            autoComplete="off"
            maxLength={AGENT_NAME_MAX}
            aria-describedby="agent-name-hint user-code-error"
            placeholder="Name this agent"
            value={name}
            readOnly={decided}
            onChange={(event) => setName(event.target.value)}
            data-testid="device-name-input"
          />
        </>
      ) : null}
      <p id="user-code-error" role="alert" className="field-error">
        {error}
      </p>
      {reviewing || decided ? (
        <div className="button-row">
          <button className="primary" disabled={busy || decided} data-testid="device-approve">
            Approve
          </button>
          <button
            type="button"
            disabled={busy || decided}
            onClick={() => void deny()}
            data-testid="device-deny"
          >
            Deny
          </button>
        </div>
      ) : (
        <button className="primary" disabled={busy} data-testid="device-continue">
          Continue
        </button>
      )}
      <p role="status" className="saved" data-testid="device-status" data-state={shown}>
        {MESSAGES[shown] ?? ""}
      </p>
    </form>
  );
}
