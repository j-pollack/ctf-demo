"use client";
import React, { useState } from "react";
import { authClient } from "@/lib/auth-client";
import { useFramedShell } from "@/app/framed-shell";

type State = "idle" | "approved" | "denied" | "error";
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

export function ConnectForm({ userCode: initial }: { userCode: string }) {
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
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }
  const done = state === "approved" || state === "denied";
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
      <p role="status" className="saved" data-testid="device-status" data-state={state}>
        {state === "approved" ? "Approved. Your agent connects the next time it checks in." : ""}
        {state === "denied" ? "Denied. Your agent was not connected." : ""}
      </p>
    </form>
  );
}
