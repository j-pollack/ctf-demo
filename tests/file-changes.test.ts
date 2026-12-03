import assert from "node:assert/strict";
import test from "node:test";
import {
  parseCreate,
  parseDelete,
  parseMkdir,
  parseRename,
  parseSave,
  validateContent,
} from "../lib/file-changes";
import { GameError } from "../lib/policy";

const SHA = "a".repeat(64);
const bad = (run: () => unknown, label: string) =>
  assert.throws(run, (error) => error instanceof GameError && error.status === 400, label);

test("W3: content is a string of at most 256 KB, valid UTF-8, with no NUL", () => {
  assert.equal(validateContent(""), "");
  assert.equal(validateContent("é☃"), "é☃");
  assert.equal(validateContent("a".repeat(256 * 1024)).length, 256 * 1024);
  bad(() => validateContent("a".repeat(256 * 1024 + 1)), "one byte over");
  bad(() => validateContent("é".repeat(128 * 1024 + 1)), "multibyte over");
  bad(() => validateContent("a\0b"), "NUL");
  bad(() => validateContent("\ud800"), "lone surrogate");
  for (const value of [undefined, null, 5, {}, ["a"]])
    bad(() => validateContent(value), String(value));
});

test("W2: a save carries a path, content and a 64-character lowercase hex editSha256", () => {
  assert.deepEqual(parseSave({ path: "/a/b", content: "x", editSha256: SHA, extra: 1 }), {
    path: "/a/b",
    content: "x",
    editSha256: SHA,
  });
  for (const editSha256 of [undefined, "", "A".repeat(64), "a".repeat(63), `${SHA}0`, 7])
    bad(() => parseSave({ path: "/a", content: "x", editSha256 }), String(editSha256));
  bad(() => parseSave({ path: "a", content: "x", editSha256: SHA }), "relative");
  bad(() => parseSave({ path: "/a", editSha256: SHA }), "no content");
});

test("W3: a change path is absolute, NUL-free, within 4096 bytes and names something below /", () => {
  assert.deepEqual(parseCreate({ path: "/a", content: "" }), { path: "/a", content: "" });
  assert.deepEqual(parseMkdir({ path: "/a b" }), { path: "/a b" });
  assert.deepEqual(parseDelete("/a"), { path: "/a" });
  assert.deepEqual(parseRename({ path: "/a", newPath: "/b" }), { path: "/a", newPath: "/b" });
  const paths = [undefined, null, 5, "", "a", "/", "/a/", "/a\0", `/${"a".repeat(4096)}`];
  for (const path of paths) {
    bad(() => parseCreate({ path, content: "" }), `create ${String(path)}`);
    bad(() => parseMkdir({ path }), `mkdir ${String(path)}`);
    bad(() => parseDelete(path as string | null), `delete ${String(path)}`);
    bad(() => parseRename({ path, newPath: "/b" }), `rename from ${String(path)}`);
    bad(() => parseRename({ path: "/a", newPath: path }), `rename to ${String(path)}`);
  }
});
