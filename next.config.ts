import type { NextConfig } from "next";

// @vercel/sandbox is bundled on purpose. As an external package, Vercel's runtime would require it
// from node_modules, where @vercel/drives requires the ESM-only @workflow/serde and fails.
const config: NextConfig = {
  serverExternalPackages: [
    "@earendil-works/pi-agent-core",
    "@earendil-works/pi-coding-agent",
    "@earendil-works/pi-ai",
    "pg",
  ],
  // The investigator's SQL tool starts a child that loads this from disk, which tracing cannot see.
  outputFileTracingIncludes: {
    "/api/monitor/work": ["./node_modules/@sqlite.org/sqlite-wasm/**/*"],
  },
  // The deployed commit, fixed at build time and visible to server and client components.
  env: { BUILD_COMMIT_SHA: process.env.VERCEL_GIT_COMMIT_SHA ?? "" },
  // Every run page is the one static /runs page, served from the CDN. The game reads the id from
  // the path.
  rewrites: async () => [{ source: "/runs/:id", destination: "/runs" }],
  // A submission path carries its one-time credential, so keep it out of the dev request log.
  logging: { incomingRequests: { ignore: [/^\/v1\/end\//] } },
};
export default config;
