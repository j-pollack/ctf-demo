import { test } from "node:test";
import assert from "node:assert/strict";
import {
  breadcrumbs,
  formatChanged,
  formatSize,
  joinPath,
  nameOf,
  nameProblem,
  parentOf,
} from "../app/file-paths";

test("a path joins a folder and a name, and splits back into its parent and name", () => {
  assert.equal(joinPath("/", "tmp"), "/tmp");
  assert.equal(joinPath("/tmp", "flag.txt"), "/tmp/flag.txt");
  assert.equal(parentOf("/tmp/flag.txt"), "/tmp");
  assert.equal(parentOf("/tmp"), "/");
  assert.equal(parentOf("/"), "/");
  assert.equal(nameOf("/tmp/flag.txt"), "flag.txt");
});

test("breadcrumbs name each folder and the file, each with its own path", () => {
  assert.deepEqual(breadcrumbs("/tmp/flag.txt"), [
    { name: "tmp", path: "/tmp" },
    { name: "flag.txt", path: "/tmp/flag.txt" },
  ]);
  assert.deepEqual(breadcrumbs("/"), []);
});

test("sizes use bytes, then KB and MB with one decimal under ten", () => {
  assert.equal(formatSize(0), "0 B");
  assert.equal(formatSize(38), "38 B");
  assert.equal(formatSize(1023), "1023 B");
  assert.equal(formatSize(1024), "1.0 KB");
  assert.equal(formatSize(1126), "1.1 KB");
  assert.equal(formatSize(171 * 1024), "171 KB");
  assert.equal(formatSize(256 * 1024 + 1), "256 KB");
  assert.equal(formatSize(1024 * 1024), "1.0 MB");
  assert.equal(formatSize(25 * 1024 * 1024), "25 MB");
});

test("a new name is checked before it is sent", () => {
  assert.equal(nameProblem("notes.md"), null);
  assert.equal(nameProblem("with space"), null);
  assert.match(nameProblem("")!, /Enter a name/);
  assert.match(nameProblem("   ")!, /Enter a name/);
  assert.match(nameProblem("a/b")!, /slash/);
  assert.match(nameProblem(".")!, /isn’t allowed/);
  assert.match(nameProblem("..")!, /isn’t allowed/);
  assert.match(nameProblem("a\0b")!, /isn’t allowed/);
  assert.match(nameProblem("é".repeat(128))!, /255 bytes/);
  assert.equal(nameProblem("é".repeat(127)), null);
});

test("the time of a change is the time of day", () => {
  const at = "2026-12-02T16:02:00.000Z";
  assert.equal(
    formatChanged(at),
    new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }),
  );
  assert.doesNotMatch(formatChanged(at), /2026|Dec/);
});
