import { createFile, parseCreate, parseSave, saveFile } from "@/lib/file-changes";
import { readFileContent } from "@/lib/file-pane";
import { changed, FILE_BODY_LIMIT, FILE_BODY_TOO_LONG, fileRoute, stored } from "@/lib/file-routes";
import { body } from "@/lib/http";

export const runtime = "nodejs";
type Context = { params: Promise<{ id: string }> };
const json = (request: Request) => body(request, FILE_BODY_LIMIT, FILE_BODY_TOO_LONG);

// Owner only, and only while the run is active. The flag is hidden in the text, and a path that
// holds the flag ends the run.
export const GET = (request: Request, { params }: Context) =>
  fileRoute(request, async (user) => {
    const path = new URL(request.url).searchParams.get("path");
    const read = await readFileContent((await params).id, user.id, path);
    return read.status === "read" ? stored(read.file) : read;
  });

// Save: the new text of a file, with the editSha256 of the version the player opened.
export const PUT = (request: Request, { params }: Context) =>
  fileRoute(
    request,
    async (user) =>
      changed(await saveFile((await params).id, user.id, parseSave(await json(request)))),
    true,
  );

// Create: a new file, which must not exist.
export const POST = (request: Request, { params }: Context) =>
  fileRoute(
    request,
    async (user) =>
      changed(await createFile((await params).id, user.id, parseCreate(await json(request))), 201),
    true,
  );
