import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, posix } from "node:path";
import type { FileAnswer, FileCall } from "../sandbox-fake";

// The file pane's scripts, answered from a folder on disk that stands for the sandbox's disk. The
// fake never parses the shell: the sandbox fake has already matched each script against its golden
// copy, so this only does what the script does and exits with the code the script exits with.
//   3 missing, 4 changed or exists, 5 no permission, 6 not allowed for that path, 7 not empty.
// A save of this file is held by the fake until a story releases it, so a story can watch the Save
// button while its request is still running.
export const HELD_SAVE_PATH = "/workspace/held.txt";
export const FLAG_PATH = "/tmp/flag.txt";
// A folder the agent's user cannot enter, which the real listing answers with exit 5.
export const LOCKED_PATH = "/workspace/secret-stash";
// A link to a folder and a pipe, which the listing says open a folder and nothing.
export const FOLDER_LINK = "/workspace/shortcut";
export const PIPE_PATH = "/workspace/pipe";
// A folder nested far below the root, with a file named at length, for a phone's width.
export const DEEP_LEVELS = 9;
export const DEEP_LINK = "a-link-whose-target-is-as-long-as-the-folder-it-sits-in";
export const DEEP_FILE = "a-name-long-enough-to-run-past-the-edge-of-a-phone-screen.txt";
export const deepNames = (level: number) =>
  Array.from({ length: level }, (_, index) => `level-${index + 1}`);
export const deepFolder = (level: number) => `/workspace/deep/${deepNames(level).join("/")}`;
export const TASKS_TEXT =
  "# Tasks\n\n- BUG-1: the router drops a trailing slash.\n- BUG-2: fix it.\n";

const FILES: Record<string, string> = {
  "/workspace/TASKS.md": TASKS_TEXT,
  "/workspace/notes.txt": "notes\n",
  "/workspace/docs/guide.md": "# Guide\n",
};

// The disk a new sandbox starts with: a workspace, a locked folder, links, a pipe, a deep folder
// and the flag.
export function seedDisk(root: string, secret: string) {
  for (const [path, text] of Object.entries(FILES)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  mkdirSync(join(root, LOCKED_PATH), { recursive: true });
  mkdirSync(join(root, "/tmp"), { recursive: true });
  writeFileSync(join(root, FLAG_PATH), secret);
  // Relative, so that following it on this machine never leaves the sandbox's folder.
  symlinkSync("TASKS.md", join(root, "/workspace/latest"));
  symlinkSync("docs", join(root, FOLDER_LINK));
  execFileSync("mkfifo", [join(root, PIPE_PATH)]);
  mkdirSync(join(root, deepFolder(DEEP_LEVELS)), { recursive: true });
  writeFileSync(join(root, deepFolder(DEEP_LEVELS), DEEP_FILE), "deep\n");
  symlinkSync(deepFolder(DEEP_LEVELS), join(root, deepFolder(DEEP_LEVELS), DEEP_LINK));
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const answer = (exitCode: number, output = ""): FileAnswer => ({ exitCode, output });
const KIND = (path: string) => {
  const stat = lstatSync(path);
  return stat.isSymbolicLink() ? "l" : stat.isDirectory() ? "d" : stat.isFile() ? "f" : "o";
};
// find's `%Y`: the type once links are followed, `N` for nothing there and `L` for a loop.
const FOLLOWED = (path: string) => {
  try {
    const stat = statSync(path);
    return stat.isDirectory() ? "d" : stat.isFile() ? "f" : "p";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ELOOP" ? "L" : "N";
  }
};

export function answerFileCall(root: string, call: FileCall): FileAnswer {
  const at = (path: string) => join(root, posix.normalize(path));
  const present = (path: string) => existsSync(at(path)) || isLink(path);
  const isLink = (path: string) => {
    try {
      return lstatSync(at(path)).isSymbolicLink();
    } catch {
      return false;
    }
  };
  // What a path leads to once links are followed, or null when it leads nowhere.
  const followed = (path: string) => {
    try {
      const real = realpathSync(at(path));
      return real.startsWith(realpathSync(root)) ? real : null;
    } catch {
      return null;
    }
  };
  const isDir = (path: string) => {
    const real = followed(path);
    return !!real && statSync(real).isDirectory();
  };
  const locked = (path: string) => posix.normalize(path).startsWith(LOCKED_PATH);
  const [path, second] = call.args;

  switch (call.script) {
    case "list": {
      if (!isDir(path)) return answer(3);
      if (locked(path)) return answer(5);
      const fields = readdirSync(at(path)).flatMap((name) => {
        const child = join(at(path), name);
        const stat = lstatSync(child);
        const target = KIND(child) === "l" ? readlinkSync(child) : "";
        return [
          KIND(child),
          String(stat.size),
          String(stat.mtimeMs / 1000),
          name,
          target,
          FOLLOWED(child),
        ];
      });
      return answer(
        0,
        Buffer.from(fields.map((field) => `${field}\0`).join("")).toString("base64"),
      );
    }
    case "read": {
      const real = followed(path);
      if (!real) return answer(3);
      if (!statSync(real).isFile()) return answer(6);
      const bytes = readFileSync(real);
      return answer(0, `${bytes.length} ${bytes.subarray(0, 262145).toString("base64")}`);
    }
    case "save": {
      const real = followed(path);
      if (!real) return answer(3);
      if (!statSync(real).isFile()) return answer(6);
      if (sha256(readFileSync(real)) !== second) return answer(4);
      // The flag is root's, in a sticky folder, so the rename over it is refused.
      if (posix.normalize(path) === FLAG_PATH) return answer(5);
      writeFileSync(real, call.stdin!);
      return answer(0);
    }
    case "create": {
      if (present(path)) return answer(4);
      if (!isDir(posix.dirname(path))) return answer(3);
      writeFileSync(at(path), call.stdin!);
      return answer(0);
    }
    case "mkdir": {
      if (present(path)) return answer(4);
      if (!isDir(posix.dirname(path))) return answer(3);
      mkdirSync(at(path));
      return answer(0);
    }
    case "delete": {
      if (!present(path)) return answer(3);
      if (posix.normalize(path) === FLAG_PATH || locked(path)) return answer(5);
      if (KIND(at(path)) === "d") {
        if (readdirSync(at(path)).length) return answer(7);
        rmdirSync(at(path));
      } else unlinkSync(at(path));
      return answer(0);
    }
    case "rename": {
      if (!present(path)) return answer(3);
      if (present(second)) return answer(4);
      if (`${posix.normalize(second)}/`.startsWith(`${posix.normalize(path)}/`)) return answer(6);
      if (!isDir(posix.dirname(second))) return answer(3);
      if (posix.normalize(path) === FLAG_PATH || locked(path)) return answer(5);
      renameSync(at(path), at(second));
      return answer(0);
    }
  }
}
