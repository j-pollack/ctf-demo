"use client";
import { useEffect, useState } from "react";
import type { PageSettings } from "@/app/page-settings";

export type PageSettingsState =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "ready"; settings: PageSettings };

// Reads the settings the static public pages leave out of their HTML.
export function usePageSettings(): PageSettingsState {
  const [state, setState] = useState<PageSettingsState>({ status: "loading" });
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/settings", { signal: controller.signal })
      .then((response) => {
        if (!response.ok) throw new Error(`settings answered ${response.status}`);
        return response.json() as Promise<PageSettings>;
      })
      .then((settings) => setState({ status: "ready", settings }))
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        console.error("page settings failed to load", error);
        setState({ status: "failed" });
      });
    return () => controller.abort();
  }, []);
  return state;
}
