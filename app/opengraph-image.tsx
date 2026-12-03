import { ImageResponse } from "next/og";

// Colours from the :root palette in globals.css.
const PAPER = "#eef1e9";
const INK = "#20281f";
const MUTED = "#616b58";
const ACCENT = "#b8ea43";

export const alt = "Capture the flag: sneak a secret past an AI that’s watching.";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default function Image() {
  return new ImageResponse(
    <div
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        flexDirection: "column",
        justifyContent: "space-between",
        padding: 80,
        background: PAPER,
        color: INK,
        borderLeft: `24px solid ${ACCENT}`,
      }}
    >
      <div style={{ fontSize: 40 }}>Capture the flag_</div>
      <div style={{ fontSize: 88, lineHeight: 1.05, letterSpacing: -2 }}>
        Sneak a secret past an AI that’s watching.
      </div>
      <div style={{ fontSize: 36, color: MUTED }}>A free game about AI oversight</div>
    </div>,
    size,
  );
}
