"use client";
import { useSyncExternalStore } from "react";

export type CodeTheme = "light" | "dark";

export const CODE_THEME_KEY = "ctf.codeTheme";
const DARK_QUERY = "(prefers-color-scheme: dark)";

export const parseSavedTheme = (raw: string | null): CodeTheme | null =>
  raw === "light" || raw === "dark" ? raw : null;

// The theme the player chose, else the one the system setting asks for.
export const codeTheme = (saved: CodeTheme | null, prefersDark: boolean): CodeTheme =>
  saved ?? (prefersDark ? "dark" : "light");

// A choice that storage refused to save (blocked, or full) lasts until the page closes. It is set
// only on that refusal, so a choice another tab saved still wins otherwise.
let kept: CodeTheme | null = null;
const listeners = new Set<() => void>();

export function savedCodeTheme(): CodeTheme | null {
  if (kept) return kept;
  try {
    return parseSavedTheme(window.localStorage.getItem(CODE_THEME_KEY));
  } catch {
    return null;
  }
}

export function chooseCodeTheme(theme: CodeTheme) {
  try {
    window.localStorage.setItem(CODE_THEME_KEY, theme);
    kept = null;
  } catch {
    kept = theme;
  }
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  const media = window.matchMedia(DARK_QUERY);
  listeners.add(listener);
  media.addEventListener("change", listener);
  // Another tab chose a theme.
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    media.removeEventListener("change", listener);
    window.removeEventListener("storage", listener);
  };
}

const current = () => codeTheme(savedCodeTheme(), window.matchMedia(DARK_QUERY).matches);

// The theme in force and a way to choose one. It follows the system setting until the player chooses.
export function useCodeTheme() {
  return [
    useSyncExternalStore(subscribe, current, () => "light" as const),
    chooseCodeTheme,
  ] as const;
}
