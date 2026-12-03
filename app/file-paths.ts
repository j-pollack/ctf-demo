const MAX_NAME_BYTES = 255;

export const joinPath = (folder: string, name: string) =>
  folder === "/" ? `/${name}` : `${folder}/${name}`;
export const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";
// The path itself, or something below it.
export const isWithin = (path: string, parent: string) =>
  path === parent || path.startsWith(`${parent}/`);
export const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

// Each folder on the way to the path, then the path itself.
export const breadcrumbs = (path: string) =>
  path
    .split("/")
    .filter(Boolean)
    .map((name, index, names) => ({ name, path: `/${names.slice(0, index + 1).join("/")}` }));

// Bytes, then KB and MB. One decimal below ten, none above.
export function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  const [value, unit] = bytes < 1024 ** 2 ? [bytes / 1024, "KB"] : [bytes / 1024 ** 2, "MB"];
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${unit}`;
}

// Why a name cannot be sent, in words for the player, or null when it can.
export function nameProblem(name: string): string | null {
  if (!name.trim()) return "Enter a name.";
  if (name.includes("/")) return "A name can’t contain a slash.";
  if (name === "." || name === ".." || name.includes("\0")) return "That name isn’t allowed.";
  if (new TextEncoder().encode(name).length > MAX_NAME_BYTES)
    return "A name can be up to 255 bytes.";
  return null;
}

const CHANGED_TIME: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit" };
export const formatChanged = (iso: string) =>
  new Date(iso).toLocaleTimeString(undefined, CHANGED_TIME);
