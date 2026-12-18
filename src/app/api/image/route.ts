import { workspaceRoute, requestWorkspaceScope, workspaceDenied } from "@/lib/team/workspaceRoute";
import { projectForCwd } from "@/lib/scanner/describe";
import { taskFileProject } from "@/lib/taskAlbum/fileGrant";
import type { promises as fsp } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { NextRequest, NextResponse } from "next/server";

import { admittedAs, lexicalAllowedRoots, keptPictureProject, openAdmitted, readablePlace, realAllowedRoots, realpathAdmitted, resolveLocal } from "@/lib/artifact/localFile";
import { SNIFF_BYTES, sniffAgrees } from "@/lib/artifact/serve";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import type { ApiError } from "@/lib/types";
import { prototypeMediaGET } from "@/lib/prototypeReview/media";
import { doneMediaGET } from "@/lib/done/media";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/* SVG is deliberately excluded: served inline from the app origin it would run
   embedded same-origin script. Only inert raster formats are embeddable. */
const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
};

/**
 * Serves the bytes of a local image a transcript references by path, so the
 * markdown renderer can embed it inline (Markdown `![alt](/abs/path.png)`).
 * Confined to files with an image extension under the roots the artifact
 * route reads (known projects, stage scratch and raster evidence roots) — a
 * localhost-only tool, but there is no reason to hand out arbitrary files.
 * A path a report named answers with the kept copy once its file is gone.
 */
async function workspaceGET(req: NextRequest): Promise<NextResponse<ApiError> | NextResponse> {
  // Same gate as the mutating routes: a drive-by page or DNS-rebind must not
  // pull local image bytes off this loopback service.
  const rejection = rejectCrossOrigin(req);
  if (rejection) return rejection;

  if (req.nextUrl.searchParams.has("done")) {
    return doneMediaGET(req, req.nextUrl.searchParams.get("done") ?? "", req.nextUrl.searchParams.get("media") ?? "");
  }

  if (req.nextUrl.searchParams.has("prototype")) {
    return prototypeMediaGET(req,req.nextUrl.searchParams.get("taskId") ?? "",req.nextUrl.searchParams.get("prototype") ?? "",req.nextUrl.searchParams.get("media") ?? "","image");
  }

  const raw = req.nextUrl.searchParams.get("path") ?? "";
  if (!raw) return NextResponse.json({ error: "path is required" }, { status: 400 });
  /* A picture a report named is read from the copy kept for it once it is
     gone from its own path. */
  const requested = resolveLocal(raw);
  const abs = readablePlace(requested);

  const admission = admittedAs(abs, lexicalAllowedRoots());
  if (!admission) {
    return NextResponse.json({ error: "path not allowed" }, { status: 403 });
  }
  const mime = MIME[path.extname(abs).toLowerCase()];
  if (!mime) return NextResponse.json({ error: "not an image" }, { status: 400 });

  let data: Buffer;
  let handle: fsp.FileHandle | undefined;
  try {
    // Resolve symlinks and re-check containment: a symlink under a root with an
    // image extension must not read a file outside it (e.g. ~/x.png → /etc/shadow).
    const real = await fs.realpath(abs);
    if (!realpathAdmitted(admission, real, await realAllowedRoots())) {
      return NextResponse.json({ error: "path not allowed" }, { status: 403 });
    }
    /* The path was judged; the bytes come from the descriptor, and only when
       the open file lies at that path. A directory swapped for a link after
       the check must not answer with another place's picture. */
    const workspace = requestWorkspaceScope(req);
    /* A kept copy belongs to the project its picture lay in. */
    const kept = keptPictureProject(requested, abs);
    const folderProject = kept === undefined ? projectForCwd(path.dirname(real)) : kept;
    /* A member also reads a picture the named task shows. */
    if (workspace && !workspace.canReadFile(folderProject)
      && !await taskFileProject(workspace, req.nextUrl.searchParams.get("taskId"), requested, undefined, req.nextUrl.searchParams.get("from"))) return workspaceDenied();
    handle = await openAdmitted(real);
    if (!(await handle.stat()).isFile()) return NextResponse.json({ error: "not a file" }, { status: 404 });
    data = await handle.readFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "EMLINK") return NextResponse.json({ error: "path not allowed" }, { status: 403 });
    return NextResponse.json({ error: "file not found" }, { status: 404 });
  } finally {
    await handle?.close().catch(() => {});
  }
  /* The extension names the type; the bytes must agree, as /api/artifact
     requires, so a renamed text file is never handed out as an image. */
  if (!sniffAgrees(mime, data.subarray(0, SNIFF_BYTES))) {
    return NextResponse.json({ error: "content does not match the image type" }, { status: 415 });
  }
  return new NextResponse(new Uint8Array(data), {
    headers: { "content-type": mime, "cache-control": "private, max-age=60", "x-content-type-options": "nosniff" },
  });
}

export const GET = workspaceRoute("/api/image", workspaceGET);
