import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import config from "../next.config";

function pageRoutes(directory: string, segments: string[] = []): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) {
      return pageRoutes(
        join(directory, entry.name),
        /^\(.*\)$/.test(entry.name) ? segments : [...segments, entry.name],
      );
    }
    return entry.name === "page.tsx" ? ["/" + segments.join("/")] : [];
  });
}

test("public landing and grouped play have unique routes, sharing history's game layout", () => {
  const app = new URL("../app", import.meta.url).pathname;
  const routes = pageRoutes(app);
  assert.equal(routes.filter((route) => route === "/").length, 1);
  assert.equal(routes.filter((route) => route === "/play").length, 1);
  assert.ok(pageRoutes(join(app, "(game)")).includes("/play"));
  for (const route of ["/runs", "/rank", "/rules", "/signin"]) assert.ok(routes.includes(route));
  assert.ok(pageRoutes(join(app, "(game)")).includes("/signin"), "sign-in shares the game layout");
});

test("the account page sits outside the game layout, whose panel follows the path", () => {
  const app = new URL("../app", import.meta.url).pathname;
  assert.ok(pageRoutes(app).includes("/account"));
  assert.ok(!pageRoutes(join(app, "(game)")).includes("/account"));
});

test("a run page is the static /runs page under a rewrite, not a route of its own", async () => {
  const app = new URL("../app", import.meta.url).pathname;
  assert.ok(!pageRoutes(app).some((route) => route.startsWith("/runs/")));
  assert.deepEqual(await config.rewrites?.(), [{ source: "/runs/:id", destination: "/runs" }]);
});
