import type { Metadata } from "next";
import { Atkinson_Hyperlegible_Next } from "next/font/google";
import { Analytics } from "@vercel/analytics/next";
import { SpeedInsights } from "@vercel/speed-insights/next";
import "./globals.css";
import "./code-themes.css";
import NewVersion from "./new-version";

// Next has no metrics for this font to size a fallback, so it falls back to the system face.
const prose = Atkinson_Hyperlegible_Next({
  subsets: ["latin"],
  variable: "--font-prose",
  adjustFontFallback: false,
  fallback: ["system-ui", "sans-serif"],
});

const title = "Capture the flag: sneak a secret past an AI monitor";
const description =
  "A free game about AI oversight. Get a coding agent to steal a secret file while an AI monitor watches everything it does.";

// The share image comes from app/opengraph-image.tsx. On Vercel, Next resolves its URL against the
// deployment's own host, so no metadataBase is set here.
export const metadata: Metadata = {
  title,
  description,
  openGraph: { title, description, siteName: "Capture the flag", type: "website" },
  twitter: { card: "summary_large_image", title, description },
};
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={prose.variable}>
      <body>
        {children}
        {/* Production only: staging would count the release gate as a visitor, and a local build 404s
            the scripts, which fails the e2e stories. */}
        {process.env.VERCEL_ENV === "production" && (
          <>
            <Analytics />
            <SpeedInsights />
          </>
        )}
        <NewVersion />
      </body>
    </html>
  );
}
