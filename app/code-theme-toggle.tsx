"use client";
import React from "react";
import { Toggle } from "@ui-sdk/react/toggle";
import type { CodeTheme } from "@/app/use-code-theme";

// Switches the file viewer's code between its light and dark colours.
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
      data-testid="file-theme-toggle"
    >
      Dark code
    </Toggle>
  );
}
