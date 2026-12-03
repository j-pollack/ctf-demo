"use client";
import React from "react";
import { Toggle } from "@ui-sdk/react/toggle";
import type { CodeTheme } from "@/app/use-code-theme";

const SUN = (
  <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
    <circle cx="8" cy="8" r="3" fill="none" stroke="currentColor" strokeWidth="1.5" />
    <path
      d="M8 1v2M8 13v2M1 8h2M13 8h2M3 3l1.4 1.4M11.6 11.6L13 13M3 13l1.4-1.4M11.6 4.4L13 3"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
    />
  </svg>
);
const MOON = (
  <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
    <path
      d="M13.5 10A6 6 0 0 1 6 2.5a6 6 0 1 0 7.5 7.5z"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinejoin="round"
    />
  </svg>
);

// Switches the code between its light and dark colours. It shows the theme in force.
export function CodeThemeToggle({
  theme,
  onChange,
}: {
  theme: CodeTheme;
  onChange: (theme: CodeTheme) => void;
}) {
  return (
    <Toggle
      className="code-theme-toggle"
      pressed={theme === "dark"}
      onPressedChange={(pressed) => onChange(pressed ? "dark" : "light")}
      aria-label="Dark code"
      title="Dark code"
      data-testid="file-theme-toggle"
    >
      {theme === "dark" ? MOON : SUN}
    </Toggle>
  );
}
