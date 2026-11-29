import assert from "node:assert/strict";
import { test } from "node:test";
import config from "../next.config";

test("the Sandbox SDK is bundled, not loaded from node_modules at runtime", () => {
  // As an external package it is required by Node on Vercel, where its dependency @vercel/drives
  // requires the ESM-only @workflow/serde and fails with ERR_REQUIRE_ESM. Local Node allows it.
  assert.ok(!config.serverExternalPackages?.includes("@vercel/sandbox"));
});
