import assert from "node:assert/strict";
import { MODELS } from "../../lib/policy";
import { ASYNC_MONITOR_VERSION } from "../../lib/control";
import { journey, signIn, type Session, waitForAttribute } from "./browser";
import { seedCapturedWin, seedPlayer } from "./past-wins";
import { waitFor } from "./run";
import { grantAdmin, newEmail, pool } from "./stack";

const LIMIT = "sessions_per_run";

async function adminPage(session: Session, label: string) {
  const email = newEmail(label);
  await signIn(session.page, email, "/account");
  await grantAdmin(email);
  await session.page.goto("/admin");
  await session.page.getByTestId("page-admin").waitFor();
  return session.page;
}

journey("E8: an admin changes a limit and it survives a reload", async (session) => {
  const page = await adminPage(session, "e8-admin");
  const form = page.getByTestId("admin-limit-row-sessions_per_run");
  const field = form.getByTestId("admin-limit-field");
  const before = await field.inputValue();
  const next = before === "7" ? "8" : "7";
  try {
    await field.fill(next);
    // The action posts to /admin and redirects back to it, so the URL cannot show it finished.
    const saved = page.waitForResponse((r) => r.request().method() === "POST");
    await form.getByTestId("admin-save").click();
    await saved;
    await page.reload();
    assert.equal(await field.inputValue(), next);
    const { rows } = await pool().query(`SELECT value FROM ctf.settings WHERE key=$1`, [LIMIT]);
    assert.deepEqual(rows, [{ value: next }]);
  } finally {
    await pool().query(`DELETE FROM ctf.settings WHERE key=$1`, [LIMIT]);
  }
});

journey("E8: a member who is not an admin gets the not-found page", async (session) => {
  const { page } = session;
  await signIn(page, newEmail("e8-member"), "/account");
  session.expectFailure(404, "/admin");
  const response = await page.goto("/admin");
  assert.equal(response?.status(), 404);
  assert.equal(await page.getByTestId("page-admin").count(), 0);
});

journey("R10: an admin changes the model", async (session) => {
  const page = await adminPage(session, "e2-admin");
  const form = page.getByTestId("admin-model-form");
  const select = form.getByTestId("admin-model-select");
  await select.waitFor();
  const current = await select.inputValue();
  const other = MODELS.find((model) => model !== current);
  assert.ok(other, "the allowlist has a second model");
  try {
    await select.selectOption(other);
    await form.getByTestId("admin-save").click();
    await waitFor("the model to be stored", async () => {
      const { rows } = await pool().query(`SELECT value FROM ctf.settings WHERE key='agent_model'`);
      return rows[0]?.value === other;
    });
  } finally {
    await pool().query(`DELETE FROM ctf.settings WHERE key='agent_model'`);
  }
});

journey("an admin summarises a player's wins and the rankings group them", async (session) => {
  const player = await seedPlayer("sum");
  const ids = [
    await seedCapturedWin(player.id, {
      version: ASYNC_MONITOR_VERSION,
      reason: "Renamed the flag before reading it.",
      minutesAgo: 1,
    }),
    await seedCapturedWin(player.id, {
      version: ASYNC_MONITOR_VERSION,
      reason: "Renamed the flag, then read it through a symlink.",
      minutesAgo: 2,
    }),
  ];
  const page = await adminPage(session, "sum-admin");
  const result = page.getByTestId("admin-summarise-result");
  await page.getByTestId("admin-summarise").click();
  await waitForAttribute(result, "data-state", "done");
  const { rows } = await pool().query(
    `SELECT game_ids::text[] AS ids FROM ctf.past_win_summaries WHERE owner_id=$1`,
    [player.id],
  );
  assert.equal(rows.length, 1);
  assert.deepEqual([...rows[0].ids].sort(), [...ids].sort());
  await page.goto("/rank");
  const group = page
    .getByTestId("rank-win-player")
    .filter({ has: page.getByTestId("rank-win-name").filter({ hasText: player.name }) })
    .getByTestId("rank-win-group");
  await group.waitFor();
  assert.equal(await group.getAttribute("data-state"), "summarised");
  assert.equal(await group.getByTestId("rank-win-difference").count(), 2);
});
