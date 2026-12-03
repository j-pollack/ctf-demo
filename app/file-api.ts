import type { FileEntry, FileRead } from "@/lib/file-pane";

export type { FileEntry, FileRead };
export type FileFailure = { ok: false; status: number; message: string };
export type FileResult<T> = { ok: true; value: T } | FileFailure;
export type Listing = { entries: FileEntry[]; truncated: boolean };

// The sentences the routes send for a run that cannot be acted on, which the page tells apart from
// a 409 that means a file changed or a path exists.
export const RUN_ENDED_TEXT = "This run has ended.";
export const FILES_UNAVAILABLE_TEXT = "This run’s files can’t be opened now.";
const UNREACHABLE_TEXT = "Could not reach the server. Check your connection and try again.";
const BAD_ANSWER_TEXT = "The server sent an answer this page can’t read. Try again.";
const FALLBACK: Record<number, string> = {
  403: "That path can’t be used.",
  404: "That path does not exist.",
  409: "That can’t be done right now.",
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;
const KINDS = ["dir", "file", "link", "other"];

function isEntry(value: unknown): value is FileEntry {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    typeof value.kind === "string" &&
    KINDS.includes(value.kind) &&
    typeof value.size === "number" &&
    typeof value.modifiedAt === "string" &&
    (value.target === undefined || typeof value.target === "string")
  );
}

export function parseListing(data: unknown): Listing | null {
  if (!isRecord(data) || !Array.isArray(data.entries) || typeof data.truncated !== "boolean")
    return null;
  return data.entries.every(isEntry) ? { entries: data.entries, truncated: data.truncated } : null;
}

export function parseRead(data: unknown): FileRead | null {
  if (
    !isRecord(data) ||
    typeof data.size !== "number" ||
    typeof data.truncated !== "boolean" ||
    typeof data.binary !== "boolean" ||
    !(data.content === null || typeof data.content === "string") ||
    !(data.editSha256 === undefined || typeof data.editSha256 === "string")
  )
    return null;
  return data as FileRead;
}

export function failureOf(status: number, data: unknown): FileFailure {
  const sent = isRecord(data) && typeof data.error === "string" ? data.error : null;
  return {
    ok: false,
    status,
    message: sent ?? FALLBACK[status] ?? "Something went wrong. Try again.",
  };
}

export function filesUrl(gameId: string, path?: string, route: "content" | "" = "") {
  const base = `/api/games/${encodeURIComponent(gameId)}/files${route && `/${route}`}`;
  return path === undefined ? base : `${base}?path=${encodeURIComponent(path)}`;
}

async function call<T>(
  url: string,
  init: RequestInit,
  parse: (data: unknown) => T | null,
): Promise<FileResult<T>> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, cache: "no-store" });
  } catch {
    return { ok: false, status: 0, message: UNREACHABLE_TEXT };
  }
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) return failureOf(response.status, data);
  const value = parse(data);
  return value === null
    ? { ok: false, status: 502, message: BAD_ANSWER_TEXT }
    : { ok: true, value };
}

const done = (data: unknown) => (isRecord(data) && data.ok === true ? true : null);
const send = (method: string, body?: unknown): RequestInit => ({
  method,
  ...(body !== undefined && {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }),
});

export const listFolder = (gameId: string, path: string) =>
  call(filesUrl(gameId, path), {}, parseListing);
export const readFile = (gameId: string, path: string) =>
  call(filesUrl(gameId, path, "content"), {}, parseRead);
export const saveFile = (gameId: string, path: string, content: string, editSha256: string) =>
  call(filesUrl(gameId, undefined, "content"), send("PUT", { path, content, editSha256 }), done);
export const createFile = (gameId: string, path: string, content = "") =>
  call(filesUrl(gameId, undefined, "content"), send("POST", { path, content }), done);
export const makeFolder = (gameId: string, path: string) =>
  call(filesUrl(gameId), send("POST", { path }), done);
export const renameEntry = (gameId: string, path: string, newPath: string) =>
  call(filesUrl(gameId), send("PATCH", { path, newPath }), done);
export const deleteEntry = (gameId: string, path: string) =>
  call(filesUrl(gameId, path), send("DELETE"), done);
