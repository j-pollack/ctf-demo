import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCommit } from "../app/build-commit";
import { isNewVersion } from "../app/new-version";
import { GET } from "../app/api/version/route";

const OLD = "0123456789abcdef0123456789abcdef01234567";
const NEW = "89abcdef0123456789abcdef0123456789abcdef";

test("a commit id is 40 lowercase hex characters", () => {
  assert.equal(parseCommit(OLD), OLD);
  for (const bad of [undefined, null, "", OLD.slice(1), OLD.toUpperCase(), `${OLD}0`, 7, {}])
    assert.equal(parseCommit(bad), null, JSON.stringify(bad));
});

test("a new version is a well-formed served commit that differs from the page's own", () => {
  assert.equal(isNewVersion(OLD, NEW), true);
  assert.equal(isNewVersion(OLD, OLD), false);
  // A page or a server built without a commit id, as in development, never shows the notice.
  assert.equal(isNewVersion(null, NEW), false);
  assert.equal(isNewVersion(OLD, null), false);
  assert.equal(isNewVersion(OLD, "not-a-commit"), false);
});

test("/api/version serves the build's commit id and is never cached", async () => {
  const saved = process.env.BUILD_COMMIT_SHA;
  try {
    for (const [env, commit] of [
      [OLD, OLD],
      ["", null],
    ] as const) {
      process.env.BUILD_COMMIT_SHA = env;
      const response = GET();
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.deepEqual(await response.json(), { commit });
    }
  } finally {
    if (saved === undefined) delete process.env.BUILD_COMMIT_SHA;
    else process.env.BUILD_COMMIT_SHA = saved;
  }
});
