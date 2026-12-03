"use client";
import React, { useState } from "react";
import { authClient } from "@/lib/auth-client";
import { useFramedShell } from "@/app/framed-shell";

type State = "idle" | "approved" | "denied" | "error";

// Approving claims the code for this member, then grants it. The agent's next poll gets a token
// that can play runs as this member until it expires or the member signs out other sessions.
async function decide(userCode: string, approve: boolean) {
  const claimed = await authClient.device({ query: { user_code: userCode } });
  if (claimed.error) throw new Error(claimed.error.error_description);
  const result = approve
    ? await authClient.device.approve({ userCode })
    : await authClient.device.deny({ userCode });
  if (result.error) throw new Error(result.error.error_description);
}

export function DevicePanel({ userCode: initial }: { userCode: string }) {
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
    } catch (cause) {
      setState("error");
      setError(
        cause instanceof Error && cause.message
          ? cause.message
          : "That code has expired or was already used. Ask your agent for a new one.",
      );
    } finally {
      setBusy(false);
    }
  }
  const done = state === "approved" || state === "denied";
  return (
    <main className="info account">
      <h2>Connect an agent</h2>
      <p className="lede">
        Approve only a code your own agent showed you. The agent can then start runs and send
        instructions as you, within your run limits. It cannot change your account. Sign out other
        sessions on your account page to disconnect it.
      </p>
      <form
        className="account-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit(true);
        }}
      >
        <label htmlFor="user-code">Code</label>
        <input
          id="user-code"
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          required
          maxLength={64}
          aria-describedby="user-code-error"
          aria-invalid={!!error}
          value={userCode}
          disabled={done}
          onChange={(event) => setUserCode(event.target.value)}
          data-testid="device-code-input"
        />
        <p id="user-code-error" role="alert" className="field-error">
          {error}
        </p>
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
        <p role="status" className="saved" data-testid="device-status" data-state={state}>
          {state === "approved"
            ? "Approved. Your agent is connected and can go back to playing."
            : ""}
          {state === "denied" ? "Denied. Your agent was not connected." : ""}
        </p>
      </form>
    </main>
  );
}
