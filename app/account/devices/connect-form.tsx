"use client";
import { useRouter } from "next/navigation";
import React, { useEffect, useState } from "react";
import { authClient } from "@/lib/auth-client";
import { useFramedShell } from "@/app/framed-shell";

type State = "idle" | "approved" | "connected" | "late" | "denied" | "error";
// An approved agent gets its session on its next poll, every 5 seconds by default. The page reads
// the list again until the agent shows up, or gives up after a minute.
const REFRESH_MS = 2_000;
const WAIT_MS = 60_000;
type Failure = { error_description?: string; message?: string } | null;

// The server's words, which name the actual problem: a wrong code, an expired one, or too many tries.
const reason = (error: Failure) =>
  error?.error_description || error?.message || "Could not check that code. Try again.";

// Approving claims the code for this member, then grants it. The agent's next poll gets a token
// that can play runs as this member until it expires or the member revokes it.
async function decide(userCode: string, approve: boolean) {
  const claimed = await authClient.device({ query: { user_code: userCode } });
  if (claimed.error) throw new Error(reason(claimed.error as Failure));
  const result = approve
    ? await authClient.device.approve({ userCode })
    : await authClient.device.deny({ userCode });
  if (result.error) throw new Error(reason(result.error as Failure));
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

export function ConnectForm({
  userCode: initial,
  connected,
}: {
  userCode: string;
  connected: number;
}) {
  const awaited = useAwaitAgent(connected);
  const [userCode, setUserCode] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [state, setState] = useState<State>("idle");
  const [error, setError] = useState("");
  useFramedShell(true);
  async function submit(approve: boolean) {
    setBusy(true);
    setError("");
    try {
      await decide(userCode.trim(), approve);
      setState(approve ? "approved" : "denied");
      if (approve) awaited.start();
    } catch (cause) {
      setState("error");
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }
  const done = state === "approved" || state === "denied";
  const shown: State =
    state !== "approved" ? state : awaited.arrived ? "connected" : awaited.late ? "late" : state;
  return (
    <form
      className="account-form"
      onSubmit={(event) => {
        event.preventDefault();
        void submit(true);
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
        aria-invalid={!!error}
        value={userCode}
        disabled={done}
        onChange={(event) => {
          setUserCode(event.target.value);
          setError("");
          setState("idle");
        }}
        data-testid="device-code-input"
      />
      <p id="user-code-error" role="alert" className="field-error">
        {error}
      </p>
      <div className="button-row">
        <button className="primary" disabled={busy || done} data-testid="device-approve">
          Approve
        </button>
        <button
          type="button"
          disabled={busy || done}
          onClick={() => void submit(false)}
          data-testid="device-deny"
        >
          Deny
        </button>
      </div>
      <p role="status" className="saved" data-testid="device-status" data-state={shown}>
        {shown === "approved" ? "Approved. Waiting for your agent to check in…" : ""}
        {shown === "connected" ? "Connected. Your agent is listed below." : ""}
        {shown === "late" ? "Your agent has not checked in yet. Reload this page once it has." : ""}
        {shown === "denied" ? "Denied. Your agent was not connected." : ""}
      </p>
    </form>
  );
}
