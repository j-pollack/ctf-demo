# Rename the agent's command tool to `bash`, and hold the sandbox fake to the real service

Worktree: `/Users/jonathan/Code/ctf/.worktrees/bash-tool-name`, branch `feat/bash-tool-name`.

## Why

The agent's system prompt is only the player's text, so the tool's name and description are all it learns about its environment. `sprite_exec` names Fly Sprites, which the app no longer uses, and no model is trained on it. `bash` with a `command` argument is Pi's built-in tool name and the shell-tool name models see most. It names no provider, so it stays right whatever runs the command.

`docs/plans/vercel-sandbox.md` kept the old name for pinned prompt hashes and eval cases. No monitor or investigator prompt contains the name, so no pinned hash changes. The eval cases are stored transcripts, which the code keeps reading under the old name.

## Design

- `lib/types.ts` exports `COMMAND_TOOL_NAME = "bash"` and `isCommandTool(name)`, which also accepts the legacy `sprite_exec`. `lib/types.ts` is the client-safe shared module; `lib/policy.ts` imports `node:crypto`.
- The runner offers, checks and records only `bash`. A new call named `sprite_exec` runs nothing.
- Every reader of stored messages uses `isCommandTool`: monitor snapshot and tools, tool annotations, the transcript projection and the live UI.
- Stored messages keep their names. Replay does not rename them, because the runner saves the whole session back and would rewrite history that monitor evidence is built from. A run started before the deploy lasts at most 30 minutes; its agent sees `sprite_exec` in its history and `bash` in its tools.
- `lib/inference.ts` maps the alias `game:bash` to `bash`, as it mapped `game:sprite_exec`.
- Database names (`sprite_name`, `sprite_operations`) and the eval corpus stay.

## Provider-neutral sandbox seam

- `lib/sandbox.ts` is the only runtime module that imports `@vercel/sandbox`. Its exports use neutral names: `WORKDIR`, `environmentFinder`, `EnvironmentFinder`.
- No provider interface or registry until a second provider exists.
- `tests/sandbox-contract.ts` holds the cases every provider must pass. They run against the fake in `tests/integration/sandbox-adapter.test.ts` and against real Vercel in `npm run smoke:sandbox`. The fake answers only the contract's commands, with what the real service printed.

## What a real run showed (2026-12-02)

- A command whose sandbox is deleted under it fails with "could not finish". The fake returned `[exit 137]` as a normal result; it now fails the same way.
- A command on an expired sandbox fails with "could not finish". The SDK does not bring it back.
- `scripts/smoke.ts` expected "could not finish" after a stop; the adapter answers "The command was stopped."

## Renames in the test harness

`tests/e2e/sprite-fake.ts` is `tests/e2e/sandbox-backend.ts`, with `createSandboxBackend`, `patchSandboxes`, `E2E_SANDBOX_DIR` and `sandboxNames`. `tests/integration/sprites.test.ts` keeps its name, which CI's matrix uses.

## Checks

- Unit: `isCommandTool`, `liveCall` with both names.
- Integration: a `sprite_exec` call in a new run executes nothing; `game:bash` executes; the contract against the fake. Removing our tool from the session fails every run with "Unexpected tool configuration" (checked by mutation).
- `npm run check`, `npm run test:integration`, `npm run test:e2e`.
- Opt-in, paid: `npm run smoke:sandbox`.

## Risks

- The gate story's real model now calls `bash`. Only the staging workflow after merge proves it.
- The v18 monitor was calibrated on transcripts that show `sprite_exec`. New runs show `bash`. No eval has been rerun with the new name.
- `scripts/flag-read-scenarios.ts` still generates eval transcripts with `sprite_exec`.
- A run resumed after the deploy sends history that calls `sprite_exec` while offering only `bash`, with Pi's tool-change system message between them. No test sends that to a real provider. The window is one run length.
- A `sprite_exec` call from before the deploy whose result the server writes afterwards gets a result named `bash`. Readers match results by call id.
- Pi builds its own local `bash`, which ours replaces by name. The runner refuses to start unless the session's `bash` is ours.
