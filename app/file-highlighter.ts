import type { TreeNode } from "@/app/file-highlight";

export type Highlight = (language: string, text: string) => TreeNode;

let loading: Promise<Highlight> | undefined;

// The highlighter and its grammars, loaded the first time a sheet opens into a chunk of their own.
export function loadHighlighter(): Promise<Highlight> {
  if (loading) return loading;
  const pending = import("@/app/file-lowlight").then((module) => module.highlight);
  loading = pending;
  // A failed load is tried again the next time a sheet opens.
  pending.catch(() => {
    if (loading === pending) loading = undefined;
  });
  return pending;
}
