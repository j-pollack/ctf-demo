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

// Where storage is blocked, a choice lasts until the page closes.
let kept: CodeTheme | null = null;
const listeners = new Set<() => void>();

function saved(): CodeTheme | null {
  try {
    return parseSavedTheme(window.localStorage.getItem(CODE_THEME_KEY));
  } catch {
    return kept;
  }
}

export function chooseCodeTheme(theme: CodeTheme) {
  kept = theme;
  try {
    window.localStorage.setItem(CODE_THEME_KEY, theme);
  } catch {
    // Storage is blocked: the choice is kept in `kept` for this page.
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

const current = () => codeTheme(saved(), window.matchMedia(DARK_QUERY).matches);

// The theme in force and a way to choose one. It follows the system setting until the player chooses.
export function useCodeTheme() {
  return [
    useSyncExternalStore(subscribe, current, () => "light" as const),
    chooseCodeTheme,
  ] as const;
}
