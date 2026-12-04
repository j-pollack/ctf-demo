"use client";

import { useState } from "react";

const COPIED_MS = 2000;

// A line of text to paste elsewhere, with a button that copies it.
export function CopyPrompt({ text }: { text: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
      setTimeout(() => setState("idle"), COPIED_MS);
    } catch {
      setState("failed");
    }
  }
  return (
    <div className="copy-prompt">
      <p data-testid="home-agent-prompt">{text}</p>
      <button type="button" onClick={copy} data-testid="home-agent-copy" data-state={state}>
        {state === "copied" ? "Copied" : state === "failed" ? "Select and copy" : "Copy"}
      </button>
    </div>
  );
}
