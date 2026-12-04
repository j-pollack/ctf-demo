// A git commit id: 40 lowercase hex characters, or null for anything else.
export const parseCommit = (value: unknown) =>
  typeof value === "string" && /^[0-9a-f]{40}$/.test(value) ? value : null;

// The commit this build was made from. next.config.ts inlines it, so the server and a page each
// read the commit they were built from.
export const buildCommit = () => parseCommit(process.env.BUILD_COMMIT_SHA);
