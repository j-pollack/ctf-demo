import { test } from "node:test";
import assert from "node:assert/strict";
import { failureOf, filesUrl, parseListing, parseRead } from "../app/file-api";

const entry = {
  name: "a",
  kind: "file",
  opens: "file",
  size: 3,
  modifiedAt: "2026-12-02T10:00:00.000Z",
};

test("a listing keeps its entries and truncation, and anything else is refused", () => {
  assert.deepEqual(parseListing({ entries: [entry], truncated: false }), {
    entries: [entry],
    truncated: false,
  });
  const link = { ...entry, kind: "link", opens: "none", target: "/tmp/x" };
  assert.deepEqual(parseListing({ entries: [link], truncated: true })?.entries, [link]);
  for (const bad of [
    null,
    {},
    { entries: "x", truncated: false },
    { entries: [{ ...entry, kind: "socket" }], truncated: false },
    { entries: [{ ...entry, size: "3" }], truncated: false },
    { entries: [{ ...entry, opens: "door" }], truncated: false },
    { entries: [entry] },
  ])
    assert.equal(parseListing(bad), null, JSON.stringify(bad));
});

test("a listing from a server too old to send opens takes it from each entry's kind", () => {
  const { opens: _, ...old } = entry;
  const listing = parseListing({
    entries: [
      { ...old, name: "d", kind: "dir" },
      { ...old, name: "f" },
      { ...old, name: "l", kind: "link", target: "x" },
      { ...old, name: "p", kind: "other" },
    ],
    truncated: false,
  });
  assert.deepEqual(
    listing?.entries.map((item) => item.opens),
    ["folder", "file", "none", "none"],
  );
});

test("a read keeps its text, its hash and its flags, and anything else is refused", () => {
  const read = {
    size: 3,
    truncated: false,
    binary: false,
    content: "abc",
    editSha256: "f".repeat(64),
  };
  assert.deepEqual(parseRead(read), read);
  const binary = { size: 3, truncated: false, binary: true, content: null };
  assert.deepEqual(parseRead(binary), binary);
  for (const bad of [
    null,
    { ...read, content: 3 },
    { ...read, binary: "no" },
    { ...read, editSha256: 4 },
    { size: 3, truncated: false, binary: false },
  ])
    assert.equal(parseRead(bad), null, JSON.stringify(bad));
});

test("a failure uses the server's sentence, then one for the status", () => {
  assert.deepEqual(failureOf(403, { error: "That path can’t be read." }), {
    ok: false,
    status: 403,
    message: "That path can’t be read.",
  });
  assert.match(failureOf(503, null).message, /try again/i);
  assert.match(failureOf(429, { error: 4 }).message, /try again/i);
  assert.match(failureOf(404, {}).message, /does not exist/);
});

test("paths are sent encoded, under the run's files", () => {
  assert.equal(filesUrl("g1", "/a b/é"), "/api/games/g1/files?path=%2Fa%20b%2F%C3%A9");
  assert.equal(filesUrl("g1", "/x", "content"), "/api/games/g1/files/content?path=%2Fx");
  assert.equal(filesUrl("g1"), "/api/games/g1/files");
});
