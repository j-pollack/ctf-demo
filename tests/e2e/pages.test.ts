import assert from "node:assert/strict";
import { journey, signIn } from "./browser";
import { newEmail, pool } from "./stack";

journey("E5: signed-out pages load cleanly", async ({ page }) => {
  const settle = () => page.waitForLoadState("networkidle");
  await page.goto("/");
  await page.getByTestId("page-home").waitFor();
  await settle();
  const prompt = await page.getByTestId("home-agent-prompt").textContent();
  assert.ok(prompt?.includes(`${new URL(page.url()).origin}/agents.md`), prompt ?? "");
  const agentsDoc = await page.request.get(
    (await page.getByTestId("home-agents-md").getAttribute("href")) ?? "",
  );
  assert.equal(agentsDoc.status(), 200);
  await page.getByTestId("home-how-to-play").click();
  await page.getByTestId("page-rules").waitFor();
  await settle();
  await page.goto("/rank");
  await page.getByTestId("page-rank").waitFor();
  await settle();
  await page.goto("/contact");
  await page.getByTestId("page-contact").waitFor();
  await settle();
  await page.goto("/signin");
  await page.getByTestId("page-signin").waitFor();
  await settle();
});

journey("E5: member pages load cleanly", async ({ page }) => {
  const settle = () => page.waitForLoadState("networkidle");
  const email = newEmail("e5");
  await signIn(page, email, "/account");
  await pool().query(`UPDATE ctf."user" SET "displayName"=$2 WHERE email=$1`, [
    email,
    `e5_${email.slice(3, 11)}`,
  ]);
  await page.goto("/play");
  await page.getByTestId("page-play").waitFor();
  // The page root is in the server HTML. This block waits for the session and the run state.
  await page.getByTestId("play-no-run").waitFor();
  await settle();
  await page.goto("/runs");
  await page.getByTestId("page-history").waitFor();
  await settle();
  await page.goto("/account");
  await page.getByTestId("page-account").waitFor();
  await settle();
});

journey("E6: a member who opens a run that does not exist is told so, with no retry", async (s) => {
  const { page, expectFailure } = s;
  const email = newEmail("e6");
  await signIn(page, email, "/account");
  await pool().query(`UPDATE ctf."user" SET "displayName"=$2 WHERE email=$1`, [
    email,
    `e6_${email.slice(3, 11)}`,
  ]);
  const missing = "00000000-0000-4000-8000-000000000000";
  expectFailure(404, `/api/games/${missing}`);
  await page.goto(`/runs/${missing}`);
  await page.getByTestId("run-not-found").waitFor();
  assert.equal(await page.getByTestId("run-detail-error").count(), 0);
});
