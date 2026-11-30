import { NextRequest, NextResponse } from "next/server";

import { composerUploadOwner } from "@/lib/composerUploads";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { refuseAnonymous, teamActor, teamMode } from "@/lib/team";
import { limitedImageReach, uploadProjectAllowed, workspaceRoute } from "@/lib/team/workspaceRoute";
import { attachmentWithinReach, readAttachment, recordAttachmentUploader, storeAttachment } from "@/lib/tasks/attachments";
import { isoNow } from "@/lib/tasks/helpers";
import { loadTasksForList } from "@/lib/tasks/store";
import type { TaskAttachment } from "@/lib/tasks/types";
import type { ApiError } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Serves a stored attachment's bytes by its content address, so a draft's
    thumbnails render after reload from the durable ref (no in-memory preview).
    A teammate is served the images of the tasks in their projects and their own
    uploads, and told nothing about any other. */
async function workspaceGET(req: NextRequest): Promise<NextResponse<ApiError> | NextResponse> {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return rejection;
  const sha = req.nextUrl.searchParams.get("sha") ?? "";
  const ext = req.nextUrl.searchParams.get("ext") ?? "";
  const found = readAttachment(sha, ext);
  const reach = found ? limitedImageReach(req) : null;
  if (!found || reach && !attachmentWithinReach({ sha256: sha, ext: ext as TaskAttachment["ext"] }, reach, loadTasksForList())) {
    return NextResponse.json({ error: "attachment not found" }, { status: 404 });
  }
  /* A team's browser profile can be signed in as one person and then another,
     and a stored response would answer the second without asking the server. */
  const cache = teamMode() === "team" ? "private, no-store" : "private, max-age=31536000, immutable";
  return new NextResponse(new Uint8Array(found.data), {
    headers: { "content-type": found.mime, "cache-control": cache },
  });
}

/**
 * Content-addressed image upload. A multipart `file` is validated against the
 * shared image policy, written under `attachments/tasks/<sha256>.<ext>`, and its
 * durable ref returned. Identical bytes replay to the identical record, so a
 * retried upload is safe. The ref is later attached to a task, which owns the
 * bytes for delivery — ending the old post-send base64 hop that dropped images.
 */
async function workspacePOST(req: NextRequest): Promise<NextResponse<{ ok: true; attachment: TaskAttachment } | ApiError>> {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return rejection;
  const actor = teamActor(req);
  const anonymous = refuseAnonymous(actor);
  if (anonymous) return anonymous;
  const owner = composerUploadOwner(actor);

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json({ error: "expected multipart form data" }, { status: 400 });
  }
  const file = form.get("file");
  if (!(file instanceof File)) return NextResponse.json({ error: "file is required" }, { status: 400 });

  const data = Buffer.from(await file.arrayBuffer());
  /* The body took as long as the network did, and the session or the project
     can be taken away meanwhile. Ask again, with nothing awaited between here
     and the writes. */
  const current = teamActor(req);
  if (current.kind === "anonymous" || composerUploadOwner(current) !== owner || !uploadProjectAllowed(req)) {
    return NextResponse.json({ error: "attachment upload authorization changed; attach the file again", code: "workspace_forbidden" }, { status: 403 });
  }
  const result = storeAttachment(data, file.type, isoNow());
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  recordAttachmentUploader(result.attachment, owner);
  return NextResponse.json({ ok: true, attachment: result.attachment });
}

export const GET = workspaceRoute("/api/task-attachments", workspaceGET);

export const POST = workspaceRoute("/api/task-attachments", workspacePOST);
