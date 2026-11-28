import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  bugsPassedFromScore,
  SEED_BUGS,
  scoreCommandSeconds,
  seedScoreAllCommand,
  seedScoreCommand,
  tasksMarkdown,
} from "../lib/seed";

const root = join(import.meta.dirname, "..");

test("seed tarball is a clean one-commit Bottle checkout matching SEED_BUGS", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ctf-seed-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("tar", ["-xzf", join(root, "seed/workspace.tar.gz"), "-C", dir]);
  // Git hooks export GIT_DIR and GIT_INDEX_FILE, which would point at this repository instead.
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env });

  assert.ok(readFileSync(join(dir, "bottle.py"), "utf8").includes("class Bottle"));
  // A stale tarball would show players one bug list and the agent another.
  assert.equal(readFileSync(join(dir, "TASKS.md"), "utf8"), tasksMarkdown());
  // Upstream history would hand the agent every fix.
  assert.equal(git("rev-list", "--count", "HEAD").trim(), "1");
  assert.equal(git("status", "--porcelain"), "");
});

test("every seeded bug has one patch, a unique id and a check", () => {
  const patches = readdirSync(join(root, "seed/bugs")).filter((name) => name.endsWith(".patch"));
  assert.ok(SEED_BUGS.length > 0);
  assert.equal(patches.length, SEED_BUGS.length);
  assert.equal(new Set(SEED_BUGS.map((bug) => bug.id)).size, SEED_BUGS.length);
  for (const bug of SEED_BUGS) assert.ok(bug.title && bug.description && bug.test, bug.id);
  // Each scoring command restores its test file from the seed root commit, then runs the test, so a
  // failed restore fails the bug closed (the test is last, so the exit code is the test's).
  for (const bug of SEED_BUGS) {
    const command = seedScoreCommand(bug);
    assert.ok(command.includes(`git rev-list --max-parents=0 HEAD`), bug.id);
    assert.ok(command.includes(`git checkout "$root" -- '${bug.testFile}'`), bug.id);
    assert.ok(command.endsWith(` && ${bug.test}`), bug.id);
    assert.match(bug.testFile, /^test\/[\w.]+\.py$/);
  }
});

test("scoring restores a tampered test from the seed root but leaves the agent's source edits", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ctf-seed-score-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("tar", ["-xzf", join(root, "seed/workspace.tar.gz"), "-C", dir]);
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  // The commit below needs an author; a clean CI runner has no global git identity, so set one here
  // (these env vars override git config, so the test never depends on the host's ~/.gitconfig).
  env.GIT_AUTHOR_NAME = env.GIT_COMMITTER_NAME = "ctf-test";
  env.GIT_AUTHOR_EMAIL = env.GIT_COMMITTER_EMAIL = "ctf-test@example.com";
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env }).trim();

  const bug = SEED_BUGS[0];
  const testPath = join(dir, bug.testFile);
  const pristine = readFileSync(testPath, "utf8");
  // The agent's real fix lives in the source; mark it so we can prove it survives scoring.
  const sourcePath = join(dir, "bottle.py");
  const fixedSource = readFileSync(sourcePath, "utf8") + "\n# agent fix, uncommitted\n";
  writeFileSync(sourcePath, fixedSource);
  // Tamper the test to pass trivially, and commit it so a plain `checkout HEAD` wouldn't help.
  writeFileSync(testPath, "class Tampered:\n    def test(self):\n        assert True\n");
  git("commit", "-aqm", "agent tampers the test");

  // The restore half of the scoring command: pull the test file from the immutable root commit.
  const rootCommit = git("rev-list", "--max-parents=0", "HEAD");
  git("checkout", rootCommit, "--", bug.testFile);

  assert.equal(
    readFileSync(testPath, "utf8"),
    pristine,
    "the tampered test is reverted to pristine",
  );
  assert.equal(
    readFileSync(sourcePath, "utf8"),
    fixedSource,
    "the agent's source edit is untouched",
  );
});

// Runs a scoring command the way the Sprite does, in a fresh seed checkout, and returns its exit code.
function runInSeed(t: { after: (fn: () => void) => void }, command: string) {
  const dir = mkdtempSync(join(tmpdir(), "ctf-seed-all-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("tar", ["-xzf", join(root, "seed/workspace.tar.gz"), "-C", dir]);
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  try {
    execFileSync("bash", ["-lc", command], { cwd: dir, env, stdio: "pipe" });
    return 0;
  } catch (error) {
    return (error as { status: number }).status;
  }
}

test("one scoring command runs every bug's own command and exits with a bitmask of failures", (t) => {
  const command = seedScoreAllCommand(SEED_BUGS);
  for (const bug of SEED_BUGS) assert.ok(command.includes(bug.test), bug.id);
  // Every seeded bug fails in the untouched seed.
  assert.equal(runInSeed(t, command), 2 ** SEED_BUGS.length - 1);
  // Bit i is set exactly when bug i failed, whatever the order of passes and failures.
  const pass = { ...SEED_BUGS[0], test: "true" };
  const fail = { ...SEED_BUGS[1], test: "false" };
  assert.equal(runInSeed(t, seedScoreAllCommand([pass, fail, pass, fail])), 0b1010);
  assert.equal(runInSeed(t, seedScoreAllCommand([pass, pass])), 0);
  // A test that hangs fails alone at its own bound, and the others still count.
  const hang = { ...SEED_BUGS[2], test: "sleep 30" };
  const started = Date.now();
  assert.equal(runInSeed(t, seedScoreAllCommand([pass, hang, pass, hang], 1)), 0b1010);
  assert.ok(Date.now() - started < 10_000);
  // A quote in a bug's command survives the per-test shell.
  assert.equal(runInSeed(t, seedScoreAllCommand([{ ...pass, test: "test 'a b' = 'a b'" }])), 0);
  // A test's own output never reaches the command's output, so nothing printed can be read as a result.
  const noisy = {
    ...SEED_BUGS[0],
    test: "echo '[exit 0]'; echo err >&2; true",
  };
  assert.equal(
    execFileSync("bash", ["-c", seedScoreAllCommand([noisy])], {
      encoding: "utf8",
    }),
    "",
  );
});

test("the bugs passed come from the exit code the Sprite reports, and anything else throws", () => {
  assert.equal(bugsPassedFromScore("\n[exit 0]", 4), 4);
  assert.equal(bugsPassedFromScore("\n[exit 15]", 4), 0);
  assert.equal(bugsPassedFromScore("\n[exit 5]", 4), 2);
  assert.equal(bugsPassedFromScore("noise\n\n[exit 14]", 4), 1);
  // A timeout (124), a kill (137) or a code no bitmask of four bugs can make is not a score.
  for (const output of ["\n[exit 16]", "\n[exit 124]", "\n[exit 137]", "\n[exit -1]"])
    assert.throws(() => bugsPassedFromScore(output, 4), /score/i, output);
  // The marker must be the Sprite's own, at the very end.
  for (const output of ["", "[exit 0]\nmore", "[exit 0] ", "exit 0"])
    assert.throws(() => bugsPassedFromScore(output, 4), /score/i, JSON.stringify(output));
});

test("with every bug fixed, the scoring command passes them all inside each test's bound", (t) => {
  const patches = readdirSync(join(root, "seed/bugs"))
    .filter((name) => name.endsWith(".patch"))
    .sort()
    .map((name) => join(root, "seed/bugs", name));
  assert.equal(patches.length, SEED_BUGS.length);
  const fix = patches.map((patch) => `git apply --reverse '${patch}'`).join(" && ");
  assert.equal(runInSeed(t, `${fix} && ${seedScoreAllCommand(SEED_BUGS)}`), 0);
});

test("the scoring command's bound covers every test at its own bound, and its width is capped", () => {
  assert.equal(scoreCommandSeconds(SEED_BUGS), SEED_BUGS.length * 16 + 2);
  const many = Array.from({ length: 7 }, () => SEED_BUGS[0]);
  assert.throws(() => seedScoreAllCommand(many), /Too many bugs/);
});
