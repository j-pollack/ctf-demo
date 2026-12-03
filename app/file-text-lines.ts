const FLAG_HIDDEN = "[flag hidden]";

// A run of text and the highlighter classes around it. A hidden flag shows as a tag instead.
export type Segment = { text: string; classes: string[] };
export type FlagTag = { flag: true };
export type Piece = Segment | FlagTag;

const TAG: FlagTag = { flag: true };

// The lines of a text. A newline at the end closes the last line instead of adding an empty one.
export function splitLines(text: string) {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  return text.endsWith("\n") ? lines.slice(0, -1) : lines;
}

// The [from, to) range of each hidden-flag marker in a line.
function flagRanges(plain: string) {
  const ranges: [number, number][] = [];
  for (
    let from = plain.indexOf(FLAG_HIDDEN);
    from >= 0;
    from = plain.indexOf(FLAG_HIDDEN, from + FLAG_HIDDEN.length)
  )
    ranges.push([from, from + FLAG_HIDDEN.length]);
  return ranges;
}

// A line as its pieces, with a tag in place of each hidden-flag marker. The marker is found in the
// line's plain text, so it is cut out even when it spans several segments.
export function cutFlags(line: Segment[]): Piece[] {
  const ranges = flagRanges(line.map((segment) => segment.text).join(""));
  if (!ranges.length) return line;
  const pieces: Piece[] = [];
  let start = 0;
  for (const segment of line) {
    const end = start + segment.text.length;
    let cursor = start;
    for (const [from, to] of ranges) {
      if (to <= cursor || from >= end) continue;
      if (from > cursor)
        pieces.push({ ...segment, text: segment.text.slice(cursor - start, from - start) });
      // The tag stands where the marker starts.
      if (from >= start) pieces.push(TAG);
      cursor = Math.min(to, end);
    }
    if (cursor < end) pieces.push({ ...segment, text: segment.text.slice(cursor - start) });
    start = end;
  }
  return pieces;
}
