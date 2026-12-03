import { type FileRead, type FileResult } from "@/app/file-api";
import { isWithin } from "@/app/file-paths";
import { FILES_UNAVAILABLE_TEXT, RUN_ENDED_TEXT } from "@/lib/file-messages";

// The sheet over the sessions: one file, its text, a draft while it is edited, and the progress of
// a save. Every step returns a new state.
export type ReadOnlyReason = "flag-hidden" | "cut" | "binary";
export type SheetState = {
  path: string;
  open: boolean;
  read:
    | { status: "loading" }
    | { status: "ready"; file: FileRead }
    | { status: "error"; message: string };
  // The text being edited, or null when the file is only shown.
  draft: string | null;
  save:
    | { status: "idle" | "saving" | "saved" | "conflict" }
    | { status: "failed"; message: string };
  // Set once a close or another open was asked for with unsaved changes.
  warned: boolean;
};

export const READ_ONLY_TEXT: Record<ReadOnlyReason, string> = {
  "flag-hidden": "This file holds the flag, which is hidden here, so it can’t be edited.",
  cut: "Only the first 256 KB are shown, so this file can’t be edited.",
  binary: "This is a binary file, so it can’t be shown or edited.",
};
export const DISCARD_TEXT = "You have unsaved changes. Repeat that to discard them.";
export const CONFLICT_TEXT =
  "This file changed after you opened it. Reload it to see the new version.";

export function contentKind(file: FileRead): "text" | "binary" | "cut" {
  if (file.binary) return "binary";
  return file.truncated ? "cut" : "text";
}

// Why a file has no Edit: the server leaves out the hash for these three.
export function readOnlyReason(file: FileRead): ReadOnlyReason | null {
  if (file.editSha256 !== undefined) return null;
  if (file.binary) return "binary";
  if (file.truncated) return "cut";
  return file.content?.includes("[flag hidden]") ? "flag-hidden" : null;
}

export const sheetFor = (path: string): SheetState => ({
  path,
  open: true,
  read: { status: "loading" },
  draft: null,
  save: { status: "idle" },
  warned: false,
});

export function readArrived(
  state: SheetState,
  path: string,
  result: FileResult<FileRead>,
): SheetState {
  if (path !== state.path) return state;
  return {
    ...state,
    read: result.ok
      ? { status: "ready", file: result.value }
      : { status: "error", message: result.message },
  };
}

// Reading the same file again drops the draft. A save that just went through, or the conflict that
// asked for this reload, stays on screen until the reads are done.
export const reloadStarted = (state: SheetState): SheetState => ({
  ...sheetFor(state.path),
  save: ["saved", "conflict"].includes(state.save.status) ? state.save : { status: "idle" },
});

// The reads of a reload are done: the conflict it was for is settled.
export const reloaded = (state: SheetState): SheetState =>
  state.save.status === "conflict" ? { ...state, save: { status: "idle" } } : state;

export const shownFile = (state: SheetState) =>
  state.read.status === "ready" ? state.read.file : null;

export function editStarted(state: SheetState): SheetState {
  const file = shownFile(state);
  return file?.editSha256 === undefined || file.content === null
    ? state
    : { ...state, draft: file.content, save: { status: "idle" } };
}

export const editedTo = (state: SheetState, draft: string): SheetState => ({
  ...state,
  draft,
  save: { status: "idle" },
  warned: false,
});

export const dirty = (state: SheetState) =>
  state.draft !== null && state.draft !== shownFile(state)?.content;

export const saveStarted = (state: SheetState): SheetState => ({
  ...state,
  save: { status: "saving" },
});

// A 409 is a conflict unless it says the run can no longer be acted on.
export function saveFinished(state: SheetState, result: FileResult<true>): SheetState {
  if (result.ok)
    return { ...state, draft: null, read: { status: "loading" }, save: { status: "saved" } };
  const lost =
    result.status === 409 &&
    result.message !== RUN_ENDED_TEXT &&
    result.message !== FILES_UNAVAILABLE_TEXT;
  return {
    ...state,
    save: lost ? { status: "conflict" } : { status: "failed", message: result.message },
  };
}

// Leaving a file with unsaved changes needs the same request twice.
function leaving(state: SheetState, go: () => SheetState): SheetState {
  return dirty(state) && !state.warned ? { ...state, warned: true } : go();
}
// A rename or delete of `path` takes the open file away when it is that path or below it. With
// unsaved changes it needs the same request twice, like closing.
export function removalRequested(
  state: SheetState | null,
  path: string,
): { state: SheetState | null; proceed: boolean } {
  const blocked = state && isWithin(state.path, path) && dirty(state) && !state.warned;
  return blocked ? { state: { ...state, warned: true }, proceed: false } : { state, proceed: true };
}
// The sheet after `path` was renamed or deleted: closed, with no draft, if it held that file.
export const removed = (state: SheetState | null, path: string) =>
  state && isWithin(state.path, path)
    ? { ...state, open: false, draft: null, warned: false }
    : state;
export const closeRequested = (state: SheetState): SheetState =>
  leaving(state, () => ({ ...state, open: false, draft: null, warned: false }));
export const openRequested = (state: SheetState, path: string): SheetState =>
  leaving(state, () => sheetFor(path));
