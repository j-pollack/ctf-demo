import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import { BASH } from "../../lib/sandbox";

// The Docker image that stands in for a Vercel Sandbox: GNU bash, coreutils and findutils, and
// util-linux's setpriv and setsid. A change to the Dockerfile moves the tag.
export const IMAGE = "ctf-flag-read-sprite:3";
export const SYSTEM_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

const run = promisify(execFile);
export async function docker(...args: string[]) {
  return run("docker", args, { maxBuffer: 16 << 20 });
}

// The user every sandbox command runs as: uid 1000 with every capability, as measured on a real
// Vercel Sandbox. Docker's default bounding set refuses the capabilities, so the container is
// given all of them.
const AS_SANDBOX_USER = [
  "/bin/setpriv",
  "--reuid=1000",
  "--regid=1000",
  "--init-groups",
  "--inh-caps=+all",
  "--ambient-caps=+all",
  "--",
];

export async function startSandboxContainer(t: TestContext) {
  const container = `sandbox-user-${randomBytes(4).toString("hex")}`;
  await docker(
    "run",
    "-d",
    "--rm",
    "--pull=never",
    "--cap-add=ALL",
    "--network",
    "none",
    "--name",
    container,
    IMAGE,
    "sleep",
    "infinity",
  );
  t.after(() => docker("rm", "-f", container).catch(() => undefined));
  await docker(
    "exec",
    container,
    "bash",
    "-c",
    "mkdir -p /workspace && chown ubuntu:ubuntu /workspace",
  );
  return container;
}

export type Finished = { code: number; stdout: string; stderr: string };

// Runs the command as the sandbox user, with `stdin` on its standard input when given. A non-zero
// exit is a result, not an error.
export async function execAsUser(
  container: string,
  command: string[],
  env: string[] = [],
  stdin?: Buffer,
): Promise<Finished> {
  try {
    const running = run(
      "docker",
      [
        "exec",
        ...(stdin ? ["-i"] : []),
        "-u",
        "root",
        ...env.flatMap((value) => ["-e", value]),
        container,
        ...AS_SANDBOX_USER,
        ...command,
      ],
      { maxBuffer: 16 << 20 },
    );
    if (stdin) running.child.stdin?.end(stdin);
    const { stdout, stderr } = await running;
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: unknown; stdout?: string; stderr?: string };
    if (typeof failed.code !== "number") throw error;
    return { code: failed.code, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
  }
}

export const asUser = (container: string, script: string, env?: string[]) =>
  execAsUser(container, [BASH, "-c", script], env);
