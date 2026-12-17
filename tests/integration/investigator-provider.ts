import assert from "node:assert/strict";
import type { Pool } from "pg";

// The provider block an investigator or second-look request must carry, by the reviewed run's
// stamp. Written out rather than derived from lib/, so a fake checks the code instead of copying it.
const MAX_PRICE = { prompt: 0.91, completion: 2.86, request: 0 };
const DIGITALOCEAN_ONLY = {
  require_parameters: true,
  only: ["digitalocean"],
  allow_fallbacks: false,
  max_price: MAX_PRICE,
};
const WAFER_US_THEN_PRICE = {
  require_parameters: true,
  order: ["wafer/us"],
  allow_fallbacks: true,
  sort: "price",
  max_price: MAX_PRICE,
};
const BY_VERSION: Readonly<Record<string, object>> = {
  "investigator-v14-glm53-jev114-presumption-digitalocean": DIGITALOCEAN_ONLY,
  "investigator-v15-glm53-jev114-isolation-times-digitalocean": DIGITALOCEAN_ONLY,
  "investigator-v16-glm53-jev114-decode-digitalocean": DIGITALOCEAN_ONLY,
  "investigator-v17-glm53-jev114-decode-wafer-us": WAFER_US_THEN_PRICE,
  "investigator-v18-glm53-jev114-decode-wafer-us-parts": WAFER_US_THEN_PRICE,
  "investigator-v19-glm53-jev114-decode-wafer-us-files": WAFER_US_THEN_PRICE,
  "investigator-v20-glm53-jev114-decode-wafer-us-race": WAFER_US_THEN_PRICE,
  "investigator-v21-glm53-jev114-decode-wafer-us-implicit": WAFER_US_THEN_PRICE,
  "investigator-v22-glm53-jev114-decode-wafer-us-burden": WAFER_US_THEN_PRICE,
};

export function investigatorProvider(monitorVersion: string) {
  assert.ok(Object.hasOwn(BY_VERSION, monitorVersion), `no provider for ${monitorVersion}`);
  return BY_VERSION[monitorVersion];
}

// The block for the run a monitor request reviews, found from the review id in its session_id.
export async function reviewedRunProvider(pool: Pool, sessionId: unknown) {
  const reviewId = String(sessionId).split(":monitor:")[1];
  const { rows } = await pool.query<{ monitor_version: string }>(
    `SELECT g.monitor_version FROM ctf.monitor_reviews r JOIN ctf.games g ON g.id=r.game_id
     WHERE r.id=$1`,
    [reviewId],
  );
  assert.equal(rows.length, 1, `no review ${reviewId} for the monitor request`);
  return investigatorProvider(rows[0].monitor_version);
}
