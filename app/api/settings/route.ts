import { pageSettings } from "@/app/page-settings";

// The public pages are static and fetch their settings here. Vercel's CDN serves a copy for a
// minute and keeps serving it for a day while it refreshes, so a visitor rarely waits on a cold
// function, and an admin's change shows a minute or so later. Browsers keep no copy: one that
// revalidated in the background would show a page the settings it had before. A fallback is not
// cached at all, so an outage ends with the outage.
const CDN = "max-age=60, stale-while-revalidate=86400";

export async function GET() {
  const { settings, fellBack } = await pageSettings();
  return Response.json(settings, {
    headers: {
      "Cache-Control": "no-store",
      ...(fellBack ? {} : { "Vercel-CDN-Cache-Control": CDN }),
    },
  });
}
