import { buildCommit } from "@/app/build-commit";

// Read on every request: an open page compares it with its own commit to find a new deployment.
export const dynamic = "force-dynamic";

export function GET() {
  return Response.json({ commit: buildCommit() }, { headers: { "Cache-Control": "no-store" } });
}
