import { cutFlags, splitLines, type Piece, type Segment } from "@/app/file-text-lines";

// Files over this many characters are shown plain, to keep the sheet quick to open.
export const HIGHLIGHT_LIMIT = 100_000;

const BY_EXTENSION: Record<string, string> = {
  py: "python",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "typescript",
  json: "json",
  md: "markdown",
  markdown: "markdown",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  yml: "yaml",
  yaml: "yaml",
  ini: "ini",
  cfg: "ini",
  conf: "ini",
  toml: "ini",
  xml: "xml",
  html: "xml",
  htm: "xml",
  svg: "xml",
  css: "css",
  mk: "makefile",
  sql: "sql",
  diff: "diff",
  patch: "diff",
};
const BY_NAME: Record<string, string> = {
  makefile: "makefile",
  gnumakefile: "makefile",
  dockerfile: "dockerfile",
  ".bashrc": "bash",
  ".bash_profile": "bash",
  ".profile": "bash",
};

// The registered language for a file name, or null for a name no grammar is loaded for.
export function languageFor(path: string): string | null {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const named = BY_NAME[name] ?? (name.startsWith("dockerfile.") ? "dockerfile" : undefined);
  if (named) return named;
  const dot = name.lastIndexOf(".");
  return dot > 0 ? (BY_EXTENSION[name.slice(dot + 1)] ?? null) : null;
}

// The language to highlight with, or null when the file is unknown or too large.
export const highlightLanguage = (path: string, text: string) =>
  text.length > HIGHLIGHT_LIMIT ? null : languageFor(path);

// The part of lowlight's tree this file reads: text, and elements with classes.
export type TreeNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: { className?: unknown };
  children?: TreeNode[];
};

const classesOf = (node: TreeNode) => {
  const names = node.properties?.className;
  return Array.isArray(names)
    ? names.filter((name): name is string => typeof name === "string" && name.startsWith("hljs-"))
    : [];
};

// The tree as runs of text, each with the highlighter classes of every element around it.
export function flatten(node: TreeNode, inherited: string[] = []): Segment[] {
  if (node.type === "text") return node.value ? [{ text: node.value, classes: inherited }] : [];
  const classes = [...inherited, ...classesOf(node)];
  return (node.children ?? []).flatMap((child) => flatten(child, classes));
}

// Cuts runs of text at every line end, so a token that spans lines still gives one row per line.
// A line end at the very end of the text closes the last line instead of adding an empty one.
export function linesOfSegments(segments: Segment[]): Segment[][] {
  const lines: Segment[][] = [];
  let line: Segment[] = [];
  let open = false;
  for (const { text, classes } of segments) {
    const parts = text.split("\n");
    parts.forEach((part, index) => {
      if (index > 0) {
        lines.push(line);
        line = [];
      }
      // A \r\n ends the line before its \r.
      const kept = index < parts.length - 1 ? part.replace(/\r$/, "") : part;
      if (kept) line.push({ text: kept, classes });
      open = true;
    });
  }
  return open && (line.length || !segments.at(-1)?.text.endsWith("\n")) ? [...lines, line] : lines;
}

// Rows of pieces for a highlighted tree, with a tag in place of each hidden-flag marker.
export const highlightedLines = (_text: string, tree: TreeNode): Piece[][] =>
  linesOfSegments(flatten(tree)).map(cutFlags);

// Rows of pieces for a text shown without highlighting.
export const plainLines = (text: string): Piece[][] =>
  splitLines(text).map((line) => cutFlags(line ? [{ text: line, classes: [] }] : []));
