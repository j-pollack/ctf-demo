const FLAG_HIDDEN = "[flag hidden]";

// The lines of a text. A newline at the end closes the last line instead of adding an empty one.
export function splitLines(text: string) {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  return text.endsWith("\n") ? lines.slice(0, -1) : lines;
}

// A line as its text and, where the server hid a flag, a marker for the tag to show.
export function withFlagTags(line: string): (string | { flag: true })[] {
  return line
    .split(FLAG_HIDDEN)
    .flatMap((part, index) => (index === 0 ? [part] : [{ flag: true } as const, part]))
    .filter((part) => part !== "");
}
