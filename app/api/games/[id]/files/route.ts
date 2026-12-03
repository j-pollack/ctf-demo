import {
  deleteEntry,
  makeFolder,
  parseDelete,
  parseMkdir,
  parseRename,
  renameEntry,
} from "@/lib/file-changes";
import { listFolder } from "@/lib/file-pane";
import { changed, fileRoute, stored } from "@/lib/file-routes";
import { body } from "@/lib/http";

export const runtime = "nodejs";
type Context = { params: Promise<{ id: string }> };
const pathOf = (request: Request) => new URL(request.url).searchParams.get("path");

// Owner only, and only while the run is active. A name that holds the flag ends the run, and the
// listing is withheld.
export const GET = (request: Request, { params }: Context) =>
  fileRoute(request, async (user) => {
    const listing = await listFolder((await params).id, user.id, pathOf(request));
    return listing.status === "listed"
      ? stored({ entries: listing.entries, truncated: listing.truncated })
      : listing;
  });

// Make a folder, which must not exist.
export const POST = (request: Request, { params }: Context) =>
  fileRoute(
    request,
    async (user) =>
      changed(await makeFolder((await params).id, user.id, parseMkdir(await body(request))), 201),
    true,
  );

// Rename or move an entry to a path that does not exist.
export const PATCH = (request: Request, { params }: Context) =>
  fileRoute(
    request,
    async (user) =>
      changed(await renameEntry((await params).id, user.id, parseRename(await body(request)))),
    true,
  );

// Delete a file, a link or an empty folder.
export const DELETE = (request: Request, { params }: Context) =>
  fileRoute(
    request,
    async (user) =>
      changed(await deleteEntry((await params).id, user.id, parseDelete(pathOf(request)))),
    true,
  );
