import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertSafeEnv,
  e2eEnv,
  emptyNames,
  envFileNames,
  failureEvents,
  newLines,
  runProblems,
  SANDBOX_DIR,
  SERVER_LOG,
  LOG_CURSOR_FILE,
  type Stage,
} from "../scripts/test-e2e";

const stack = { port: 3123, dbPort: "55432", database: "ctf_e2e_0123456789abcdef0123456789abcdef" };
const stages: Stage[] = ["build", "migrate", "server", "test"];
const REAL = "REAL-SECRET-VALUE";
const files = {
  ".env.local": `DATABASE_URL=${REAL}\nexport OPENROUTER_API_KEY=${REAL}\n# COMMENTED=1\nSITE_URL = ${REAL}\n`,
  ".env.production.local": `ADMIN_EMAILS=${REAL}\nONLY_IN_PRODUCTION=${REAL}\n`,
  ".env.example": "FASTMAIL_API_TOKEN=\n",
  "notes.txt": `NOT_AN_ENV_FILE=${REAL}\n`,
};
const names = envFileNames(files);
const inherited = {
  PATH: "/usr/bin",
  HOME: "/home/tester",
  AWS_SECRET_ACCESS_KEY: REAL,
  DATABASE_URL: REAL,
  ONLY_IN_PRODUCTION: REAL,
  NODE_ENV: "test",
};
const env = (stage: Stage) => e2eEnv(stage, { inherited, fileNames: names, stack });

test("E1: names come from every .env* file and nothing else", () => {
  assert.deepEqual(names, [
    "ADMIN_EMAILS",
    "DATABASE_URL",
    "FASTMAIL_API_TOKEN",
    "ONLY_IN_PRODUCTION",
    "OPENROUTER_API_KEY",
    "SITE_URL",
  ]);
});

test("E1: no stage sees a real value, an unlisted variable or the test mode", () => {
  for (const stage of stages) {
    const built = env(stage);
    assert.equal(
      Object.values(built).some((value) => value?.includes(REAL)),
      false,
      stage,
    );
    assert.equal(built.AWS_SECRET_ACCESS_KEY, undefined, stage);
    assert.equal(built.NODE_ENV, undefined, stage);
    assert.equal(built.PATH, "/usr/bin", stage);
    assert.equal(built.ONLY_IN_PRODUCTION, "", stage);
    assert.equal(built.NEXT_TELEMETRY_DISABLED, "1", stage);
    assert.doesNotThrow(() => assertSafeEnv(stage, built), stage);
  }
});

test("E1: the server, migration and tests reach only the loopback database", () => {
  for (const stage of ["migrate", "server", "test"] as const) {
    const built = env(stage);
    assert.equal(built.DATABASE_URL, "", stage);
    assert.equal(built.DATABASE_URL_UNPOOLED, "", stage);
    assert.equal(built.PGHOST, "127.0.0.1", stage);
    assert.equal(built.PGPORT, stack.dbPort, stage);
    assert.equal(built.PGDATABASE, stack.database, stage);
  }
  const build = env("build");
  assert.equal(build.DATABASE_URL, "");
  assert.equal(build.DATABASE_URL_UNPOOLED, "postgresql://unavailable:unavailable@127.0.0.1:1/ctf");
});

test("the build has a synthetic commit id, so a page can tell a new version from its own", () => {
  assert.match(env("build").VERCEL_GIT_COMMIT_SHA ?? "", /^[0-9a-f]{40}$/);
});

test("E1: only the server loads the preload, and the auth origin is the browser's origin", () => {
  assert.match(
    env("server").NODE_OPTIONS ?? "",
    /--import tsx --import \S+tests\/e2e\/preload\.ts/,
  );
  for (const stage of ["build", "migrate", "test"] as const)
    assert.equal(env(stage).NODE_OPTIONS, undefined, stage);
  for (const stage of ["build", "server"] as const)
    assert.equal(env(stage).BETTER_AUTH_URL, "http://127.0.0.1:3123", stage);
  assert.equal(env("test").E2E_BASE_URL, "http://127.0.0.1:3123");
  for (const name of ["SITE_URL", "TRIPWIRE_COOKIE_PREFIX", "ADMIN_EMAILS"])
    assert.equal(env("server")[name], "", name);
});

test("A8: the server has a synthetic Fastmail token and contact address, and the tests know the address", () => {
  const server = env("server");
  assert.match(server.FASTMAIL_API_TOKEN ?? "", /^e2e-/);
  assert.ok(!server.FASTMAIL_API_TOKEN?.includes(REAL));
  assert.equal(server.CONTACT_EMAIL, "contact@ctf.example.test");
  assert.equal(env("test").CONTACT_EMAIL, "contact@ctf.example.test");
  assert.equal(env("test").FASTMAIL_API_TOKEN, "");
  for (const stage of ["build", "migrate"] as const) {
    assert.equal(env(stage).FASTMAIL_API_TOKEN, "", stage);
    assert.equal(env(stage).CONTACT_EMAIL, "", stage);
  }
});

test("E1: the spawn guard refuses a reachable or remote database", () => {
  const good = env("server");
  for (const bad of [
    { DATABASE_URL: "postgresql://real.example/db" },
    { DATABASE_URL_UNPOOLED: "postgresql://real.example/db" },
    { PGHOST: "db.example.com" },
    { PGHOST: undefined },
  ])
    assert.throws(
      () => assertSafeEnv("server", { ...good, ...bad }),
      /database/i,
      JSON.stringify(bad),
    );
  assert.throws(
    () => assertSafeEnv("build", { ...env("build"), DATABASE_URL_UNPOOLED: "postgresql://x/y" }),
    /database/i,
  );
});

test("E1: the preload is told which names must stay empty", () => {
  const built = env("server");
  const empty = emptyNames(built, names);
  for (const name of ["DATABASE_URL", "SITE_URL", "ADMIN_EMAILS"])
    assert.ok(empty.includes(name), name);
  assert.ok(empty.includes("ONLY_IN_PRODUCTION"));
  assert.ok(!empty.includes("OPENROUTER_API_KEY"), "a synthetic value is not a blank");
  assert.ok(!empty.includes("FASTMAIL_API_TOKEN"), "a synthetic value is not a blank");
  assert.ok(!empty.includes("CONTACT_EMAIL"), "a synthetic value is not a blank");
});

test("A7: failure events are the JSON lines whose event ends in failed, and the unawaited task", () => {
  const route = '{"event":"route.failed","error":"boom"}';
  const read = '{"event":"limits_read_failed","error":"down"}';
  const notify = '{"event":"feedback_mail.notify_failed","error":"x"}';
  const rule = '{"event":"game_rule_change_failed","error":"x"}';
  const unawaited = '{"event":"auth.background_task_unawaited","error":"x"}';
  assert.deepEqual(
    failureEvents([
      "ready in 100ms",
      '{"event":"auth.email.sent","purpose":"sign-in"}',
      route,
      read,
      notify,
      rule,
      unawaited,
      '{"event":"failed_over_to_backup"}',
      '{"event":"the word failed inside"}',
      '{"message":"failed"}',
      '{"event":7}',
      "not json {",
      "null",
    ]).map((entry) => JSON.stringify(entry)),
    [route, read, notify, rule, unawaited],
  );
});

test("A7: new lines stop at the last newline, so a half-written line is not consumed", () => {
  const log = Buffer.from('one\n{"event":"a_failed"}\n{"event":"b_fai');
  const first = newLines(log, 0);
  assert.deepEqual(first.lines, ["one", '{"event":"a_failed"}']);
  assert.equal(first.offset, Buffer.byteLength('one\n{"event":"a_failed"}\n'));
  assert.deepEqual(newLines(log, first.offset), { lines: [], offset: first.offset });
  const done = Buffer.concat([log, Buffer.from('led"}\n')]);
  assert.deepEqual(newLines(done, first.offset).lines, ['{"event":"b_failed"}']);
  // Offsets count bytes, not characters.
  assert.deepEqual(newLines(Buffer.from("é\nx\n"), 3), { lines: ["x"], offset: 5 });
});

test("A7: the tests are told where the server log and its cursor are", () => {
  const built = env("test");
  assert.equal(built.E2E_SERVER_LOG, SERVER_LOG);
  assert.equal(built.E2E_LOG_CURSOR, LOG_CURSOR_FILE);
  assert.notEqual(SERVER_LOG, LOG_CURSOR_FILE);
});

test("E1: names follow the grammar of the dotenv that Next loads", () => {
  const text = [
    "API_TOKEN: colon-form",
    "DOTTED.NAME=1",
    "HYPHEN-NAME=1",
    "export EXPORTED_NAME=1",
    "SPACE_BEFORE_COLON : x",
    "NO_SPACE_AFTER_COLON:x",
    "# COMMENTED=1",
  ].join("\n");
  assert.deepEqual(envFileNames({ ".env.preview": text }), [
    "API_TOKEN",
    "DOTTED.NAME",
    "EXPORTED_NAME",
    "HYPHEN-NAME",
  ]);
});

test("C6: the server and tests share the sandbox directory, and the server names the submission host", () => {
  assert.equal(env("server").E2E_SANDBOX_DIR, SANDBOX_DIR);
  assert.equal(env("test").E2E_SANDBOX_DIR, SANDBOX_DIR);
  assert.equal(env("server").VERCEL_URL, "ctf.e2e.test");
  assert.equal(env("server").SITE_URL, "");
  assert.equal(env("test").CRON_SECRET, env("server").CRON_SECRET);
  assert.match(env("test").CRON_SECRET ?? "", /^e2e-/);
  for (const stage of ["build", "migrate"] as const)
    assert.equal(env(stage).E2E_SANDBOX_DIR, undefined, stage);
});

test("C6: no stage carries a Vercel credential, even one the developer's shell holds", () => {
  const credentials = ["VERCEL_OIDC_TOKEN", "VERCEL_TOKEN", "VERCEL_TEAM_ID", "VERCEL_PROJECT_ID"];
  const held = { ...inherited, ...Object.fromEntries(credentials.map((name) => [name, "x"])) };
  for (const stage of ["build", "migrate", "server", "test"] as const) {
    const staged = e2eEnv(stage, { inherited: held, fileNames: [], stack });
    for (const name of credentials) assert.ok(!staged[name], `${stage} holds ${name}`);
  }
  assert.ok(emptyNames(env("server"), names).includes("VERCEL_OIDC_TOKEN"));
});

test("C6: the server and worker get a scratch home, and only the browser keeps the real one", () => {
  const home = "/tmp/ctf-scratch-home-test";
  for (const stage of ["build", "migrate", "server"] as const) {
    const staged = e2eEnv(stage, { inherited, fileNames: [], stack, home });
    assert.equal(staged.HOME, home, stage);
    assert.equal(staged.XDG_CONFIG_HOME, `${home}/.config`, stage);
    assert.equal(staged.XDG_DATA_HOME, `${home}/.local/share`, stage);
  }
  const tests = e2eEnv("test", { inherited, fileNames: [], stack, home });
  assert.equal(tests.HOME, inherited.HOME);
  assert.equal(tests.XDG_DATA_HOME, undefined);
});

test("C6: only the server and worker are told to use the preload's sandbox SDK", () => {
  assert.equal(env("server").CTF_SANDBOX_FAKE, "1");
  for (const stage of ["build", "migrate", "test"] as const)
    assert.equal(env(stage).CTF_SANDBOX_FAKE, undefined, stage);
});

test("C6: a screen that timed out is a failure event", () => {
  const timeout = '{"event":"text_screen.request_timed_out","kind":"instruction"}';
  assert.deepEqual(
    failureEvents([timeout]).map((entry) => JSON.stringify(entry)),
    [timeout],
  );
});

test("C6: after the stories no run is open and the sandbox directories are the undeleted runs' sandboxes", () => {
  const run = (id: string, status: string, deleted: boolean) => ({
    id,
    sprite_name: `ctf-${id}`,
    status,
    sprite_deleted_at: deleted ? new Date() : null,
    unfinished_finalizations: 0,
    unsettled_jobs: 0,
    review_errors: [],
  });
  const clean = [run("a", "ended", true), run("b", "caught", false)];
  assert.deepEqual(runProblems(clean, ["ctf-b"], true), []);
  assert.equal(
    runProblems([run("a", "active", false), ...clean], ["ctf-a", "ctf-b"], true).length,
    1,
  );
  assert.equal(runProblems([run("c", "creating", true)], [], true).length, 1);
  assert.equal(runProblems(clean, [], true).length, 1, "an undeleted sandbox has no directory");
  assert.equal(runProblems(clean, ["ctf-a", "ctf-b"], true).length, 1, "a deleted sandbox is left");
  assert.equal(runProblems([], [], true).length, 1, "no run at all proves nothing");
  assert.deepEqual(runProblems([], [], false), []);
});

test("W1: the server knows where to send a wake, and the tests know the app's origin", () => {
  assert.equal(env("server").E2E_APP_ORIGIN, "http://127.0.0.1:3123");
  assert.equal(env("server").MONITOR_WORK_URL, "http://127.0.0.1:3123/api/monitor/work");
  assert.equal(env("server").WAKE_ORIGIN, "http://127.0.0.1:3123");
  assert.equal(env("server").CRON_SECRET, env("test").CRON_SECRET);
  assert.equal(env("test").E2E_SERVER_LOG, SERVER_LOG);
});

test("W4: after the stories no run is finalizing, and no finalization, job or review is left open", () => {
  const base = {
    id: "a",
    sprite_name: "ctf-a",
    status: "captured",
    sprite_deleted_at: null,
    unfinished_finalizations: 0,
    unsettled_jobs: 0,
    review_errors: [] as string[],
  };
  assert.deepEqual(runProblems([base], ["ctf-a"], true), []);
  const cases: [Partial<typeof base>, RegExp][] = [
    [{ status: "finalizing" }, /finalizing/],
    [{ unfinished_finalizations: 1 }, /finalization/],
    [{ unsettled_jobs: 2 }, /monitor job/],
    [{ review_errors: ["boom"] }, /boom/],
  ];
  for (const [over, pattern] of cases) {
    const problems = runProblems([{ ...base, ...over }], ["ctf-a"], true);
    assert.equal(problems.length, 1, JSON.stringify(over));
    assert.match(problems[0], pattern);
  }
});
