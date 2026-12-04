import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { CommandResult } from "./sandbox-fake";
import {
  commandRunning,
  createEnvironment,
  destroyEnvironment,
  executeCommand,
} from "../lib/sandbox";

// What the agent's bash tool does on any provider, through lib/sandbox.ts. The same cases run
// against the fake in tests/integration/sandbox-adapter.test.ts and against the real provider in
// scripts/sandbox-smoke.ts, so the fake's answers below are held to what the real service prints.
// A new provider passes these before it replaces the current one.

const FAILED = "printf out; printf err >&2; exit 3";
const WARNED = "printf out; printf err >&2";
const LONG = "sleep 30";

// The answer a fake gives each contract command. `until-killed` runs until a kill or its time bound.
export const CONTRACT_COMMANDS: Record<string, CommandResult | "until-killed"> = {
  [FAILED]: { stdout: "out", stderr: "err", exitCode: 3 },
  [WARNED]: { stdout: "out", stderr: "err", exitCode: 0 },
  [LONG]: "until-killed",
};

export type ContractWorld = {
  // How long a started command takes to show as running.
  settleMs: number;
};

type Case = { name: string; run: (world: ContractWorld) => Promise<void> };

// A fresh environment for one case, deleted afterwards whatever happens. Deleting twice is safe.
async function withEnvironment(use: (name: string) => Promise<void>) {
  const name = `ctf-${randomUUID()}`;
  try {
    await createEnvironment(name, `flag{${"a".repeat(32)}}`, undefined, 15 * 60_000);
    await use(name);
  } finally {
    await destroyEnvironment(name);
  }
}

// Starts LONG under a key and waits until a probe sees it.
async function started(name: string, world: ContractWorld, signal?: AbortSignal) {
  const key = randomUUID();
  const begun = Date.now();
  const running = executeCommand(name, LONG, signal, undefined, undefined, key);
  running.catch(() => undefined);
  await sleep(world.settleMs);
  assert.equal(await commandRunning(name, key, Date.now() - begun), true, "running");
  return { key, begun, running };
}

export const CONTRACT: Case[] = [
  {
    name: "a failed command shows stdout, stderr and its exit code",
    run: () =>
      withEnvironment(async (name) => {
        assert.equal(await executeCommand(name, FAILED), "out\nerr\n[exit 3]");
        assert.equal(await executeCommand(name, WARNED), "out\n[stderr]\nerr\n[exit 0]");
      }),
  },
  {
    name: "a command past its time bound ends with exit 124",
    run: () =>
      withEnvironment(async (name) => {
        assert.match(await executeCommand(name, LONG, undefined, undefined, 2), /\[exit 124\]$/);
      }),
  },
  {
    name: "a stop ends the command, and it is no longer running",
    run: (world) =>
      withEnvironment(async (name) => {
        const stop = new AbortController();
        const { key, begun, running } = await started(name, world, stop.signal);
        stop.abort();
        await assert.rejects(running, /The command was stopped\./);
        assert.equal(await commandRunning(name, key, Date.now() - begun), false, "stopped");
      }),
  },
  {
    name: "a command whose environment is deleted under it could not finish",
    run: (world) =>
      withEnvironment(async (name) => {
        const { running } = await started(name, world);
        await destroyEnvironment(name);
        await assert.rejects(running, /could not finish/);
      }),
  },
  {
    name: "a deleted environment deletes again, runs nothing and reports nothing running",
    run: () =>
      withEnvironment(async (name) => {
        await destroyEnvironment(name);
        await destroyEnvironment(name);
        await assert.rejects(executeCommand(name, FAILED), /could not finish/);
        assert.equal(await commandRunning(name, randomUUID(), 0), false);
      }),
  },
];
