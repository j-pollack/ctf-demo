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
    });
    assert.equal(code.status, 200);

    await page.goto(code.body.verification_uri_complete);
    assert.equal(await page.getByTestId("device-code-input").inputValue(), code.body.user_code);
    await page.getByTestId("device-approve").click();
    await waitForAttribute(page.getByTestId("device-status"), "data-state", "approved");
    assert.equal(await bot.login(code.body.device_code, code.body.interval), "approved");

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

      await page.goto("/account");
      await page.getByTestId("account-revoke").click();
      await waitForAttribute(page.getByTestId("account-revoke-status"), "data-state", "done");
      assert.equal((await bot.send("/api/games")).status, 401);
      await page.reload();
      await page.getByTestId("account-name-input").waitFor();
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
    await page.getByTestId("device-deny").click();
    await waitForAttribute(page.getByTestId("device-status"), "data-state", "denied");
    assert.ok(
      await page.getByTestId("device-approve").isDisabled(),
      "a denied code cannot be approved",
    );
    assert.equal(await bot.login(code.body.device_code, code.body.interval), "access_denied");
    assert.equal((await bot.send("/api/games")).status, 401);

    // The code is spent: approving it later from a fresh page is refused.
    expectFailure(400, "/api/auth/device");
    await page.reload();
    await page.getByTestId("device-approve").click();
    await waitForAttribute(page.getByTestId("device-status"), "data-state", "error");
  },
);
