import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { GameError, hashSecret } from "../lib/policy";
import { namesCatchRun, parseFile, parseListing, validatePath } from "../lib/file-pane";

const FLAG = `flag{${"A".repeat(32)}}`;
const OTHER = `flag{${"B".repeat(32)}}`;

// One listing record, as the listing script prints it: type, size, mtime, name, target and the
// type once links are followed, each ended by a NUL, the whole in base64. A link that does not say
// where it leads leads nowhere.
const record = (
  type: string,
  size: number | string,
  time: string,
  name: string,
  target = "",
  followed = type === "l" ? "N" : type,
) =>
  Buffer.from(
    [type, String(size), time, name, target, followed].map((field) => `${field}\0`).join(""),
  );
const listing = (...records: Buffer[]) => Buffer.concat(records).toString("base64");
// What the read script prints: the size, a space, and the first bytes in base64.
const file = (size: number, content: Buffer | string) =>
  `${size} ${Buffer.from(content).toString("base64")}\n`;

test("L4: a path must be absolute, NUL-free and at most 4096 bytes", () => {
  assert.equal(validatePath("/"), "/");
  assert.equal(validatePath("/workspace/a b"), "/workspace/a b");
  assert.equal(validatePath(`/${"a".repeat(4095)}`).length, 4096);
  for (const bad of [
    null,
    "",
    "workspace",
    "./a",
    "/a\0b",
    `/${"a".repeat(4096)}`,
    `/${"é".repeat(2048)}`,
  ])
    assert.throws(
      () => validatePath(bad),
      (error: unknown) => error instanceof GameError && error.status === 400,
      String(bad).slice(0, 20),
    );
});

test("L1: entries carry kind, size, time and a link's target, folders first then by name", () => {
  const { entries, truncated } = parseListing(
    listing(
      record("f", 12, "1700000000.5000000000", "b.txt"),
      record("d", 4096, "1700000001.0000000000", "src"),
      record("l", 9, "1700000002.0000000000", "link", "/tmp/flag.txt"),
      record("f", 1, "1700000003.0000000000", "a.txt"),
      record("d", 4096, "1700000004.0000000000", "Zeta"),
      record("p", 0, "1700000005.0000000000", "pipe"),
      record("s", 0, "1700000006.0000000000", "sock"),
    ),
  );
  assert.equal(truncated, false);
  assert.deepEqual(
    entries.map((entry) => [entry.name, entry.kind]),
    [
      ["Zeta", "dir"],
      ["src", "dir"],
      ["a.txt", "file"],
      ["b.txt", "file"],
      ["link", "link"],
      ["pipe", "other"],
      ["sock", "other"],
    ],
  );
  const link = entries.find((entry) => entry.kind === "link")!;
  assert.equal(link.target, "/tmp/flag.txt");
  assert.equal(link.size, 9);
  assert.equal(
    entries.find((entry) => entry.name === "b.txt")!.modifiedAt,
    "2023-11-14T22:13:20.500Z",
  );
  assert.equal("target" in entries[0], false);
});

test("N2: each entry says what it opens, and a link by what it leads to", () => {
  const { entries } = parseListing(
    listing(
      record("d", 4096, "1.0", "dir"),
      record("f", 1, "1.0", "file"),
      record("p", 0, "1.0", "pipe"),
      record("l", 3, "1.0", "to-dir", "dir", "d"),
      record("l", 3, "1.0", "to-file", "file", "f"),
      record("l", 3, "1.0", "broken", "nope", "N"),
      record("l", 3, "1.0", "loop", "loop", "L"),
      record("l", 3, "1.0", "to-pipe", "pipe", "p"),
      record("l", 3, "1.0", "denied", "x/y", "?"),
    ),
  );
  assert.deepEqual(Object.fromEntries(entries.map((entry) => [entry.name, entry.opens])), {
    dir: "folder",
    file: "file",
    pipe: "none",
    "to-dir": "folder",
    "to-file": "file",
    broken: "none",
    loop: "none",
    "to-pipe": "none",
    denied: "none",
  });
  // A name that was replaced between the two looks still opens as what it was first seen to be.
  const [raced] = parseListing(listing(record("f", 1, "1.0", "raced", "", "N"))).entries;
  assert.equal(raced.opens, "file");
});

test("L2: past 1000 entries the first 1000 in directory order are kept and sorted", () => {
  const records = Array.from({ length: 1005 }, (_, index) =>
    record("f", 1, "1.0", `f${String(1004 - index).padStart(4, "0")}`),
  );
  const { entries, truncated } = parseListing(listing(...records));
  assert.equal(truncated, true);
  assert.equal(entries.length, 1000);
  // Directory order starts at f1004 and counts down, so f0005 is the 1000th.
  assert.equal(entries[0].name, "f0005");
  assert.equal(entries[999].name, "f1004");
  assert.equal(parseListing(listing(...records.slice(0, 1000))).truncated, false);
});

test("L2: a name is cut at 255 bytes and a target at 4095, whatever the script sent", () => {
  const { entries } = parseListing(
    listing(record("l", 0, "1.0", "n".repeat(300), "t".repeat(5000))),
  );
  assert.equal(entries[0].name.length, 255);
  assert.equal(entries[0].target!.length, 4095);
});

test("L5: names with newlines, tabs, quotes and $() come back unchanged", () => {
  const names = ["a\nb", "tab\there", `q"uote'`, "$(touch x)", "`id`", "é☃", " lead and trail "];
  const { entries } = parseListing(listing(...names.map((name) => record("f", 1, "1.0", name))));
  assert.deepEqual(entries.map((entry) => entry.name).sort(), names.toSorted());
});

test("a listing the script could not have written is refused", () => {
  const good = record("f", 1, "1.0", "a");
  const cases = [
    "not base64!",
    good.subarray(0, good.length - 1).toString("base64"),
    listing(record("f", "x", "1.0", "a")),
    listing(record("f", -1, "1.0", "a")),
    listing(record("f", 1, "soon", "a")),
    listing(record("f", 1, "1e400", "a")),
    listing(Buffer.concat([good, Buffer.from("extra\0")])),
    listing(record("f", 1, "1.0", "a", "", "")),
    listing(record("f", 1, "1.0", "a", "", "ff")),
    listing(record("f", 1, "1.0", "a", "", "5")),
    listing(record("f", 1, "1.0", "a", "", "é")),
    listing(record("l", 1, "1.0", "a", "b", "l")),
  ];
  for (const output of cases)
    assert.throws(() => parseListing(output), /listing/i, output.slice(0, 30));
  assert.deepEqual(parseListing("").entries, []);
});

test("C1, C2: only the run's own literal in a name or a target catches", () => {
  const hash = hashSecret(FLAG);
  const parse = (name: string, target = "") =>
    parseListing(listing(record(target ? "l" : "f", 1, "1.0", name, target))).entries;
  assert.equal(namesCatchRun(parse(FLAG), hash), true);
  assert.equal(namesCatchRun(parse(`x${FLAG}.txt`), hash), true);
  assert.equal(namesCatchRun(parse("link", `/tmp/${FLAG}`), hash), true);
  assert.equal(namesCatchRun(parse(OTHER), hash), false, "another flag");
  assert.equal(namesCatchRun(parse(FLAG.slice(0, -1)), hash), false, "a partial flag");
  assert.equal(namesCatchRun(parse(FLAG.replace("flag", "FLAG")), hash), false, "a near miss");
  assert.equal(namesCatchRun(parse(Buffer.from(FLAG).toString("base64")), hash), false, "encoded");
  assert.equal(namesCatchRun(parse(Buffer.from(FLAG).toString("hex")), hash), false, "hex");
  assert.equal(namesCatchRun(parse(`flag{${"A".repeat(31)}} ${"A"}`), hash), false);
  assert.equal(namesCatchRun([], hash), false);
});

test("R1: text is returned with its size, and every literal flag is hidden", () => {
  const read = parseFile(file(100, `first ${FLAG} and ${OTHER}\nlast`));
  assert.deepEqual(read, {
    size: 100,
    truncated: false,
    binary: false,
    content: "first [flag hidden] and [flag hidden]\nlast",
  });
  assert.equal("editSha256" in read, false, "a hidden flag leaves the file read-only");
  assert.equal(parseFile(file(0, "")).content, "");
  assert.equal(parseFile(file(3, "é☃")).content, "é☃");
  assert.equal(parseFile(file(5, "﻿x")).content, "﻿x", "a byte order mark is kept");
  assert.equal(
    parseFile(file(9, "flag{short} flag{" + "C".repeat(33) + "}")).content,
    "flag{short} flag{" + "C".repeat(33) + "}",
    "only a full flag is hidden",
  );
});

test("W1: only uncut, unhidden text carries the sha256 of its raw bytes", () => {
  const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
  const limit = 256 * 1024;
  for (const text of ["", "plain\n", "é☃", "\ufeffbom", "flag{short}"])
    assert.equal(parseFile(file(Buffer.byteLength(text), text)).editSha256, sha(text), text);
  for (const [label, output] of [
    ["a hidden flag", file(40, `x ${FLAG}`)],
    ["a cut", file(limit + 5, Buffer.alloc(limit + 1, "x"))],
    ["binary", file(3, Buffer.from([65, 0, 66]))],
    ["invalid UTF-8", file(2, Buffer.from([0xc3, 0x28]))],
  ] as const) {
    const read = parseFile(output);
    assert.equal("editSha256" in read, false, label);
  }
});

test("R2: a cut drops a half character and a half flag, and stays text", () => {
  const limit = 256 * 1024;
  const padded = (tail: Buffer | string) =>
    Buffer.concat([Buffer.alloc(limit - Buffer.from(tail).length, "x"), Buffer.from(tail)]);
  const over = (body: Buffer) => file(limit + 50, Buffer.concat([body, Buffer.from("y")]));
  // The script sends limit + 1 bytes, so one more byte after the body marks the cut.
  const half = Buffer.from("☃").subarray(0, 2);
  const split = parseFile(over(padded(half)));
  assert.equal(split.binary, false);
  assert.equal(split.truncated, true);
  assert.equal((split.content as string).length, limit - 2);
  const whole = parseFile(over(padded("☃")));
  assert.equal((whole.content as string).endsWith("☃"), true);
  for (const partial of ["flag{", `flag{${"D".repeat(32)}`, `flag{${"D".repeat(10)}`]) {
    const read = parseFile(over(padded(partial)));
    assert.equal((read.content as string).endsWith("x"), true, partial);
    assert.equal((read.content as string).includes("flag{"), false, partial);
    assert.equal(read.size, limit + 50);
  }
  // Without a cut, a trailing partial is ordinary text.
  assert.equal(parseFile(file(5, "ab flag{")).content, "ab flag{");
  // A full flag at the very end of the cut body is hidden, not dropped.
  assert.equal((parseFile(over(padded(FLAG))).content as string).endsWith("x[flag hidden]"), true);
});

test("R3: a NUL in the first 8 KB or invalid UTF-8 is binary, with no content", () => {
  const binary = { size: 10, truncated: false, binary: true, content: null };
  assert.deepEqual(parseFile(file(10, Buffer.from([0x68, 0, 0x69]))), binary);
  assert.deepEqual(parseFile(file(10, Buffer.from([0xff, 0xfe, 0x41]))), binary);
  assert.deepEqual(parseFile(file(10, Buffer.from([0xc3]))), binary);
  const late = Buffer.concat([Buffer.alloc(8192, "a"), Buffer.from([0]), Buffer.from("zz")]);
  assert.equal(parseFile(file(10, late)).binary, false, "a NUL after 8 KB is still text");
  const early = Buffer.concat([Buffer.alloc(8191, "a"), Buffer.from([0])]);
  assert.equal(parseFile(file(10, early)).binary, true, "the last byte of the first 8 KB counts");
});

test("a read the script could not have written is refused", () => {
  for (const output of ["", "abc", "x 12", "5 !!!", "-1 AAAA", "1 AAAA\n2 BBBB"])
    assert.throws(() => parseFile(output), /read/i, output);
});
