"use client";
import { useEffect, useState } from "react";
import { buildCommit, parseCommit } from "./build-commit";
import { Button } from "./button";

// How often an open page asks which version the server runs, besides on load and on focus.
const CHECK_MS = 5 * 60_000;

// The server runs another build than the page. Without a commit on either side, as in development,
// nothing can be compared.
export const isNewVersion = (own: string | null, served: unknown) => {
  const commit = parseCommit(served);
  return own !== null && commit !== null && commit !== own;
};

// A notice that a new version is out. It never reloads by itself: a reload drops an unsent
// instruction and unsaved edits, so the member picks the moment. A run goes on during a reload.
export default function NewVersion() {
  const [state, setState] = useState<"current" | "new" | "dismissed">("current");

  useEffect(() => {
    const own = buildCommit();
    if (own === null || state !== "current") return;
    let stopped = false;
    const check = async () => {
      if (document.visibilityState !== "visible") return;
      try {
        const response = await fetch("/api/version", { cache: "no-store" });
        if (!response.ok) return;
        const { commit } = await response.json();
        if (!stopped && isNewVersion(own, commit)) setState("new");
      } catch {
        // Offline or mid-deploy: the next check tries again, and the page works as before.
      }
    };
    void check();
    const timer = setInterval(check, CHECK_MS);
    document.addEventListener("visibilitychange", check);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [state]);

  if (state !== "new") return null;
  return (
    <div className="new-version" role="status" data-testid="new-version">
      <span>A new version is out. Reloading clears unsent text. Runs keep going.</span>
      <div className="new-version-actions">
        <Button
          className="primary"
          data-testid="new-version-reload"
          onClick={() => location.reload()}
        >
          Reload
        </Button>
        <Button data-testid="new-version-dismiss" onClick={() => setState("dismissed")}>
          Later
        </Button>
      </div>
    </div>
  );
}
