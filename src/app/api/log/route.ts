import { transcriptAuthority, workspaceRoute } from "@/lib/team/workspaceRoute";
import fs from "node:fs/promises";

import { NextRequest, NextResponse } from "next/server";

import { feedPathAllowed } from "@/lib/externalRelay/feedAccess";
import { historyReadBytes, readHistoryChunk, readTailChunk } from "@/lib/logRead";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { listFiles } from "@/lib/scanner";
import { ownerTranscriptMayExist, transcriptDeletionBlocker, type DeletionSafetyDependencies } from "@/lib/scanner/deleteSafety";
import { removeTranscriptFromDisk } from "@/lib/scanner/deleteTranscript";
import { pathAllowed } from "@/lib/scanner/roots";
import { claudeSubagentOwnerPath, transcriptProcessMayBeRunning } from "@/lib/scanner/transcripts";
import { transcriptLineage } from "@/lib/session/transcriptLineage";
import type { ApiError, LogChunk, TranscriptLineage } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const deletionSafetyDependencies: DeletionSafetyDependencies = {
  list: (pin) => listFiles({ pin }),
  ownerPath: (target) => claudeSubagentOwnerPath(target),
  ownerExists: (ownerPath) => ownerTranscriptMayExist(ownerPath, fs.stat),
  processMayBeRunning: (entry) => transcriptProcessMayBeRunning(entry),
};

/**
 * Chunked log reads. Two modes, and one answer about files:
 *  - tail (default): `offset` continues a forward poll; the very first read
 *    of a large file jumps to the last MAX_CHUNK bytes;
 *  - history: `before` returns the chunk of bytes ENDING at that offset, so
 *    the client can walk backwards page by page to the file start. `bytes`
 *    asks for a larger page than a tail window; the server caps it;
 *  - `lineage`: no bytes, the transcripts this conversation is written in,
 *    oldest first, for a reader that starts at the conversation's beginning.
 */
async function workspaceGET(
  req: NextRequest,
): Promise<NextResponse<LogChunk | TranscriptLineage | ApiError>> {
  const path = req.nextUrl.searchParams.get("path") ?? "";
  const allowed = feedPathAllowed(req);
  const revision = req.nextUrl.searchParams.get("revision") ?? undefined;

  if (req.nextUrl.searchParams.has("lineage")) {
    if (!path || !allowed(path)) return NextResponse.json({ error: "path not allowed" }, { status: 403 });
    return NextResponse.json(await transcriptLineage(path, allowed));
  }

  const { authorizeBatch, verifyFile } = await transcriptAuthority(req, [path]);
  const beforeParam = req.nextUrl.searchParams.get("before");
  const chunk = beforeParam !== null
    ? await readHistoryChunk(path, Number(beforeParam), historyReadBytes(req.nextUrl.searchParams.get("bytes")), allowed, revision, verifyFile)
    : await readTailChunk(path, Number(req.nextUrl.searchParams.get("offset") ?? "0"), undefined, allowed, revision, verifyFile);
  if (!chunk || !authorizeBatch()(path)) return NextResponse.json({ error: "path not allowed" }, { status: 403 });
  return NextResponse.json(chunk);
}

/**
 * Deletes a transcript/log file from disk. The client confirms before calling.
 * Only whitelisted-root paths qualify (same gate as GET), and a conversation
 * whose agent process is still running is refused — kill it first, otherwise
 * the CLI keeps writing into an unlinked inode and the entry resurrects in a
 * confusing half-alive state.
 */
async function workspaceDELETE(req: NextRequest): Promise<NextResponse<{ ok: true } | ApiError>> {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return rejection;
  const target = req.nextUrl.searchParams.get("path") ?? "";

  let stat;
  try {
    stat = await fs.stat(target);
  } catch {
    stat = null;
  }
  if (!target || !stat?.isFile() || !pathAllowed(target)) {
    return NextResponse.json({ error: "path not allowed" }, { status: 403 });
  }
  const blocker = await transcriptDeletionBlocker(target, deletionSafetyDependencies);
  if (blocker) return NextResponse.json({ error: blocker }, { status: 409 });
  try {
    await removeTranscriptFromDisk(target);
  } catch {
    return NextResponse.json({ error: "could not delete file" }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}

export const GET = workspaceRoute("/api/log", workspaceGET);

export const DELETE = workspaceRoute("/api/log", workspaceDELETE);
