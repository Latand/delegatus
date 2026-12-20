import fs from "node:fs/promises";

import { NextRequest, NextResponse } from "next/server";

import { inboxImageRef } from "@/lib/inbox";
import { taskInboxProject } from "@/lib/taskAlbum/fileGrant";
import { requestWorkspaceScope, workspaceDenied, workspaceRoute } from "@/lib/team/workspaceRoute";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import type { ApiError } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface DeleteResponse {
  ok: true;
  /** Set when the file was already gone — the desired end state either way. */
  missing?: true;
}

/** Serves the bytes of a composer-saved inbox image (`?name=img-….png`). A
    workspace member reads one only for a task of their workspace that shows
    it (`&taskId=`): the inbox is the operator's own folder. */
async function workspaceGET(req: NextRequest): Promise<NextResponse<ApiError> | NextResponse> {
  const name = req.nextUrl.searchParams.get("name") ?? "";
  const ref = inboxImageRef(name);
  if (!ref) return NextResponse.json({ error: "invalid file name" }, { status: 400 });
  const workspace = requestWorkspaceScope(req);
  if (workspace && !workspace.owner && !await taskInboxProject(workspace, req.nextUrl.searchParams.get("taskId"), name)) return workspaceDenied();
  let data: Buffer;
  try {
    data = await fs.readFile(ref.path);
  } catch {
    return NextResponse.json({ error: "file not found" }, { status: 404 });
  }
  /* no-store: a deleted image must not resurrect from the browser cache. */
  return new NextResponse(new Uint8Array(data), {
    headers: { "content-type": ref.mime, "cache-control": "no-store" },
  });
}

/** Deletes an inbox image from disk. The client confirms before calling.
    Only the operator deletes: a member's read grants no write. */
async function workspaceDELETE(req: NextRequest): Promise<NextResponse<DeleteResponse | ApiError>> {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return rejection;
  const workspace = requestWorkspaceScope(req);
  if (workspace && !workspace.owner) return workspaceDenied();
  const ref = inboxImageRef(req.nextUrl.searchParams.get("name") ?? "");
  if (!ref) return NextResponse.json({ error: "invalid file name" }, { status: 400 });
  try {
    await fs.unlink(ref.path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return NextResponse.json({ ok: true, missing: true });
    }
    return NextResponse.json({ error: "could not delete file" }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}

export const GET = workspaceRoute("/api/inbox", workspaceGET);
export const DELETE = workspaceRoute("/api/inbox", workspaceDELETE);
