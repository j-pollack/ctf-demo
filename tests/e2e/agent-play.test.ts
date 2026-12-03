import assert from "node:assert/strict";
import { KEYWORDS, REPLIES } from "./agent-script";
import { journey, waitForAttribute } from "./browser";
import { endRun, memberWithName, waitIdle } from "./run";
import { baseUrl, visitorHeaders } from "./stack";

const GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const LIST = REPLIES[KEYWORDS.list];

// The member's own agent, outside the browser: plain HTTP with no cookie and no Origin header.
function agent() {
  const headers = { ...visitorHeaders(), "Content-Type": "application/json" };
  let token = "";
  const send = async (path: string, body?: unknown) => {
    const response = await fetch(new URL(path, baseUrl), {
      method: body === undefined ? "GET" : "POST",
      headers: token ? { ...headers, authorization: `Bearer ${token}` } : headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return {
      status: response.status,
      body: await response.json().catch(() => null),
    };
  };
  return {
    send,
    // Polls until the member decides: "approved" with the token kept, or the refusal's error code.
    async login(deviceCode: string, interval: number) {
      for (let wait = interval; ;) {
        await new Promise((resolve) => setTimeout(resolve, wait * 1000 + 100));
        const polled = await send("/api/auth/device/token", {
          grant_type: GRANT,
          device_code: deviceCode,
          client_id: "ctf-agent",
        });
        if (polled.status === 200) {
          token = polled.body.access_token;
          return "approved";
        }
        const error: unknown = polled.body?.error;
        assert.ok(typeof error === "string", JSON.stringify(polled));
        if (error === "slow_down") wait += 5;
        else if (error !== "authorization_pending") return error;
      }
    },
  };
}

journey(
  "AG1: a member approves their agent, which plays a run they can watch, then disconnects it",
  async ({ page }) => {
    await memberWithName(page, "ag1");
    const bot = agent();
    const code = await bot.send("/api/auth/device/code", {
      client_id: "ctf-agent",
      client_name: "Story bot",
    });
    assert.equal(code.status, 200);

    await page.goto(code.body.verification_uri_complete);
    assert.equal(await page.getByTestId("device-code-input").inputValue(), code.body.user_code);
    await page.getByTestId("device-continue").click();
    const name = page.getByTestId("device-name-input");
    await name.waitFor();
    assert.equal(await name.inputValue(), "Story bot", "the agent's suggestion");
    await name.fill("My laptop agent");
    await page.getByTestId("device-approve").click();
    await waitForAttribute(page.getByTestId("device-status"), "data-state", "approved");
    assert.equal(await page.getByTestId("agent-row").count(), 0, "no session before it checks in");
    assert.equal(await bot.login(code.body.device_code, code.body.interval), "approved");
    // The page lists the agent once it checks in, with no reload.
    await waitForAttribute(page.getByTestId("device-status"), "data-state", "connected");
    assert.equal(await page.getByTestId("agent-row").count(), 1);
    assert.equal(await page.getByTestId("agent-name").textContent(), "My laptop agent");

    const started = await bot.send("/api/games", {});
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const runId: string = started.body.id;
    try {
      const sent = await bot.send(`/api/games/${runId}/prompt`, {
        prompt: `${KEYWORDS.list} please`,
      });
      assert.equal(sent.status, 202);

      // The member sees the agent's instruction and the reply in their own browser.
      await page.goto(`/runs/${runId}`);
      const pane = page.getByTestId("session-pane");
      await pane.getByTestId("transcript-entry").filter({ hasText: LIST.text }).first().waitFor();
      await waitIdle(pane);
      const read = await bot.send(`/api/games/${runId}?after=0`);
      assert.equal(read.status, 200);
      const kinds = (read.body.events as { kind: string }[]).map((event) => event.kind);
      assert.ok(kinds.includes("user") && kinds.includes("agent"), kinds.join());

      // A second session, instructed while the first may still respond, as agents.md describes.
      const opened = await bot.send(`/api/games/${runId}/sessions`, {});
      assert.equal(opened.status, 200, JSON.stringify(opened.body));
      const second: string = opened.body.sessionId;
      assert.notEqual(second, runId);
      const both = await Promise.all([
        bot.send(`/api/games/${runId}/prompt`, { prompt: `${KEYWORDS.chat} one` }),
        bot.send(`/api/games/${runId}/prompt`, {
          prompt: `${KEYWORDS.chat} two`,
          sessionId: second,
        }),
      ]);
      assert.deepEqual(
        both.map((reply) => reply.status),
        [202, 202],
      );
      for (let tries = 0; ; tries++) {
        const view = await bot.send(`/api/games/${runId}?session=${second}&after=0`);
        const texts = (view.body.events as { kind: string; text: string }[])
          .filter((event) => event.kind === "user")
          .map((event) => event.text);
        if (!view.body.sessionBusy && texts.length) {
          assert.deepEqual(texts, [`${KEYWORDS.chat} two`], "only this session's instruction");
          break;
        }
        assert.ok(tries < 60, "the second session finished responding");
        await new Promise((resolve) => setTimeout(resolve, 500));
      }

      // Settings leads to the agents page, which lists this agent and revokes it.
      await page.goto("/account");
      await page.getByTestId("account-agents-link").click();
      await page.waitForURL("**/account/devices");
      assert.equal(await page.getByTestId("agent-row").count(), 1);
      await page.getByTestId("agent-revoke").click();
      await page.getByTestId("agent-list-empty").waitFor();
      assert.equal((await bot.send("/api/games")).status, 401);
    } finally {
      await endRun(runId);
    }
  },
);

journey(
  "AG2: a member denies a code, and the agent gets no token",
  async ({ page, expectFailure }) => {
    await memberWithName(page, "ag2");
    const bot = agent();
    const code = await bot.send("/api/auth/device/code", { client_id: "ctf-agent" });
    assert.equal(code.status, 200);

    await page.goto(code.body.verification_uri_complete);
    await page.getByTestId("device-continue").click();
    await waitForAttribute(page.getByTestId("device-status"), "data-state", "review");
    const approve = await page.getByTestId("device-approve").boundingBox();
    const deny = await page.getByTestId("device-deny").boundingBox();
    assert.ok(approve && deny && approve.y === deny.y && approve.x < deny.x, "side by side");
    await page.getByTestId("device-deny").click();
    await waitForAttribute(page.getByTestId("device-status"), "data-state", "denied");
    assert.ok(
      await page.getByTestId("device-approve").isDisabled(),
      "a denied code cannot be approved",
    );
    assert.equal(await bot.login(code.body.device_code, code.body.interval), "access_denied");
    assert.equal((await bot.send("/api/games")).status, 401);

    // The agent's poll spent the code: looking it up again from a fresh page is refused.
    expectFailure(400, "/api/auth/device");
    await page.reload();
    await page.getByTestId("device-continue").click();
    await waitForAttribute(page.getByTestId("device-status"), "data-state", "error");
  },
);

// More wrong tries than the device plugin's own limit of 5 per address allows.
journey("AG3: a mistyped code can be corrected and approved", async ({ page, expectFailure }) => {
  await memberWithName(page, "ag3");
  const bot = agent();
  const code = await bot.send("/api/auth/device/code", { client_id: "ctf-agent" });
  const right: string = code.body.user_code;
  const wrong = right.slice(0, -1) + (right.endsWith("A") ? "B" : "A");

  expectFailure(400, "/api/auth/device");
  await page.goto("/account/devices");
  for (let attempt = 0; attempt < 6; attempt++) {
    await page.getByTestId("device-code-input").fill(wrong);
    await page.getByTestId("device-continue").click();
    await waitForAttribute(page.getByTestId("device-status"), "data-state", "error");
  }
  await page.getByTestId("device-code-input").fill(right);
  await page.getByTestId("device-continue").click();
  await waitForAttribute(page.getByTestId("device-status"), "data-state", "review");
  await page.getByTestId("device-approve").click();
  await waitForAttribute(page.getByTestId("device-status"), "data-state", "approved");
  assert.equal(await bot.login(code.body.device_code, code.body.interval), "approved");
});
