import { readRequestBody } from "@modelcontextprotocol/sdk/server/requestBody.js";
import { NextRequest, NextResponse } from "next/server";
import path from "node:path";
import { operatorBrowserRequest } from "@/lib/agent/operatorAuthority";
import { openAdmitted, streamWindow } from "@/lib/artifact/localFile";
import { FRAME_SCOPE_TTL_MS, mintFrameScope, verifyFrameScope } from "@/lib/artifact/frameScope";
import { parseByteRange } from "@/lib/artifact/serve";
import { runsElsewhere } from "@/lib/links/linked";
import { MCP_MAX_REQUEST_BODY_BYTES } from "@/lib/mcp/inputLimits";
import { canonicalProject } from "@/lib/projects/aliases";
import { publicationTarget, prototypeFailure } from "@/lib/prototypeReview/http";
import { PrototypeError } from "@/lib/prototypeReview/input";
import { findPrototypeRound, withPrototypeState } from "@/lib/prototypeReview/store";
import { postPrototypeReviewToTelegram, prototypeTelegramLink } from "@/lib/prototypeReview/telegramPost";
import { prototypeWorld, taskForPrototype, type PrototypeWorld } from "@/lib/prototypeReview/world";
import { rejectCrossOrigin, rejectForeignHost } from "@/lib/sameOrigin";
import { refuseAnonymous, teamActor } from "@/lib/team";
import { requestSession } from "@/lib/team/sessions";
import { existingTeamStore } from "@/lib/team/store";
import { workspaceScope } from "@/lib/team/workspaceAccess";
import { assertWorkspaceReadProject, workspaceDenied } from "@/lib/team/workspaceRoute";
import { LIVE_FRAME, LIVE_SANDBOX, liveFrameHeaders, liveFrameRefusal } from "./framePolicy";
import { LIVE_ID, LIVE_LIMITS, livePrototypeSchema, prototypeFileType } from "./input";
import { liveAssetPath, liveRoot, liveTaskExpired, publishLivePrototype, readLiveMeta, readLiveRevision } from "./store";

const noStore = { "cache-control": "private, no-store" };
const frames = { state: "pending" as const, dir: null };

export async function publishLivePOST(request: NextRequest, world: PrototypeWorld = prototypeWorld,
  sendFirst = postPrototypeReviewToTelegram): Promise<NextResponse> {
  const rejection = rejectCrossOrigin(request) ?? refuseAnonymous(teamActor(request));
  if (rejection) return rejection;
  try {
    const body = await readRequestBody(request, MCP_MAX_REQUEST_BODY_BYTES);
    if (body.tooLarge) throw new PrototypeError("prototype request exceeds the body limit", 413);
    let value: unknown;
    try { value = JSON.parse(body.text); }
    catch { throw new PrototypeError("invalid prototype JSON"); }
    const input = livePrototypeSchema.safeParse(value);
    if (!input.success) throw new PrototypeError(input.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; ").slice(0, 1000),
      input.error.issues.some(issue => issue.message === "inline files exceed 1 MiB") ? 413 : 400);
    const resolve = () => publicationTarget(request, input.data.taskId, world, true);
    const { taskId, stage, caller } = await withPrototypeState(resolve);
    if (!taskId || !caller.project) throw new PrototypeError("prototype task is required", 403);
    const assertCurrent = () => {
      const current = resolve();
      if (current.taskId !== taskId || current.caller.conversationId !== caller.conversationId
        || current.caller.project !== caller.project || JSON.stringify(current.stage) !== JSON.stringify(stage))
        throw new PrototypeError("prototype publication authority changed", 403);
    };
    const result = await publishLivePrototype(input.data, { taskId, project: caller.project,
      source: stage?.source ?? { conversationId: caller.conversationId } }, assertCurrent, Date.now(), request.signal);
    const round = await withPrototypeState(() => {
      assertCurrent();
      return findPrototypeRound(taskId, result.reviewId);
    });
    if (result.revision === 1 && round?.telegramPost?.state === "pending") {
      // The review transport's stable key reconciles retries of this call.
      await sendFirst(round).catch(() => console.warn("live prototype Telegram delivery deferred"));
      await withPrototypeState(assertCurrent);
    }
    const url = prototypeTelegramLink({ id: result.reviewId, project: caller.project, taskId });
    return NextResponse.json({ ...result, url, frames }, { headers: noStore });
  } catch (error) { return prototypeFailure(error, "POST /api/live-prototypes"); }
}

async function liveReadTarget(request: NextRequest, id: string, world: PrototypeWorld) {
  if (!LIVE_ID.test(id)) throw new PrototypeError("live prototype not found", 404);
  const directory = path.join(await liveRoot(), id);
  const meta = await readLiveMeta(directory);
  if (!meta) throw new PrototypeError("live prototype not found", 404);
  const assertCurrent = () => {
    const task = taskForPrototype(meta.taskId, world.caller(request));
    assertWorkspaceReadProject(request, task.project);
    if (canonicalProject(task.project) !== canonicalProject(meta.project) || runsElsewhere(task) || liveTaskExpired(task, Date.now()))
      throw new PrototypeError("live prototype is no longer available", 404);
  };
  assertCurrent();
  return { directory, meta, assertCurrent };
}

export async function liveGET(request: NextRequest, id: string, world: PrototypeWorld = prototypeWorld) {
  const rejection = rejectCrossOrigin(request) ?? refuseAnonymous(teamActor(request));
  if (rejection) return rejection;
  try {
    const { meta } = await liveReadTarget(request, id, world);
    const etag = `"${meta.prototypeId}-r${meta.revision}"`;
    const headers = { ...noStore, etag };
    if (request.headers.get("if-none-match") === etag) return new NextResponse(null, { status: 304, headers });
    return NextResponse.json({ prototypeId: id, revision: meta.revision, reviewId: meta.reviewId, ...meta.declaration, frames: { ...frames, list: [] } }, { headers });
  } catch (error) { return prototypeFailure(error, "GET /api/live-prototypes/[id]"); }
}

function escapeAttribute(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** A trusted frame host for the review link. Its CSP also fences in-frame navigations. */
export async function openLive(request: NextRequest, id: string, world: PrototypeWorld = prototypeWorld) {
  const rejection = rejectCrossOrigin(request) ?? refuseAnonymous(teamActor(request));
  if (rejection) return rejection;
  try {
    const actor = teamActor(request);
    if (actor.kind !== "member" && (actor.kind !== "operator" || !operatorBrowserRequest(request)))
      return workspaceDenied("prototype-frame-reader");
    const { directory, meta, assertCurrent } = await liveReadTarget(request, id, world);
    const { searchParams } = request.nextUrl;
    const asked = searchParams.get("revision") ?? String(meta.revision);
    const number = Number(asked);
    if (!/^[1-9]\d*$/.test(asked) || !meta.revisions.some(r => r.revision === number)) throw new PrototypeError("prototype revision not found", 404);
    const revision = await readLiveRevision(directory, number);
    if (!revision) throw new PrototypeError("prototype revision not found", 404);
    const variantNo = searchParams.get("variant");
    const variant = variantNo === null ? undefined : revision.declaration.variants.find(item => String(item.number) === variantNo);
    if (variantNo !== null && !variant) throw new PrototypeError("prototype variant not found", 404);
    assertCurrent();
    const session = requestSession(request);
    if (actor.kind === "member" && session?.member.id !== actor.memberId) return workspaceDenied("prototype-frame-session");
    const origin = frameOrigin(request);
    // Browsers do not enforce path-bearing host sources on literal IPv6.
    if (!origin || new URL(origin).hostname.includes(":")) throw new PrototypeError("open the prototype using the installation's hostname", 403);
    const scope = mintFrameScope(id, Date.now(), session?.session.id ?? null, "prototype", meta.project);
    const base = `${LIVE_FRAME}${scope}/r${number}/`;
    const target = new URL(revision.declaration.entry, origin + base);
    const open = variant?.url ? new URL(variant.url, variant.url.startsWith("?") || variant.url.startsWith("#") ? target : origin + base) : target;
    if (["en", "uk"].includes(searchParams.get("lang") ?? "")) open.searchParams.set("lang", searchParams.get("lang")!);
    const url = open.pathname + open.search + open.hash;
    if (request.method === "POST") return NextResponse.json({ url, expiresIn: FRAME_SCOPE_TTL_MS / 1000 }, { headers: noStore });
    const title = searchParams.get("lang") === "uk" ? "Чернетка · без візуальної перевірки" : "Draft · no visual critic";
    return new NextResponse(`<!doctype html><meta charset="utf-8"><title>${title} · Delegatus</title>
<style>body{margin:0}iframe{display:block;width:100%;height:100dvh;border:0}</style>
<iframe src="${escapeAttribute(url)}" title="${title}" sandbox="${LIVE_SANDBOX}" referrerpolicy="no-referrer"></iframe>`, {
      headers: { ...noStore, "content-type": "text/html; charset=utf-8", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
        "content-security-policy": `default-src 'none'; base-uri 'none'; style-src 'unsafe-inline'; frame-src ${origin}${LIVE_FRAME}${scope}/; frame-ancestors 'none'` },
    });
  } catch (error) { return prototypeFailure(error, "POST /api/live-prototypes/[id]/open"); }
}

function frameOrigin(request: NextRequest) {
  try {
    const protocol = request.headers.get("x-forwarded-proto")?.split(",", 1)[0]?.trim() === "https" ? "https:" : request.nextUrl.protocol;
    return new URL(`${protocol}//${request.headers.get("host")}`).origin;
  } catch { return null; }
}

function frameSegments(request: NextRequest): string[] | null {
  const pathname = request.nextUrl.pathname;
  if (!pathname.startsWith(LIVE_FRAME)) return null;
  try {
    const [scope, rev, ...segments] = pathname.slice(LIVE_FRAME.length).split("/").map(segment => decodeURIComponent(segment));
    if (segments.length === 1 && segments[0] === "") segments.pop();
    if (!scope || scope.length > 1024 || !/^[A-Za-z0-9_.-]+$/.test(scope) || !rev || !/^r[1-9][0-9]*$/.test(rev)
      || segments.some(segment => !/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/.test(segment))) return null;
    return [scope, rev, ...segments];
  } catch { return null; }
}

export async function liveFrameGET(request: NextRequest): Promise<Response> {
  if (rejectForeignHost(request) || request.headers.get("sec-fetch-dest") === "document") return liveFrameRefusal(403);
  const segments = frameSegments(request);
  if (!segments) return liveFrameRefusal(404);
  const [scope, rev, ...parts] = segments as [string, string, ...string[]];
  const grant = verifyFrameScope(scope);
  const origin = frameOrigin(request);
  if (grant?.kind !== "prototype" || !origin || new URL(origin).hostname.includes(":")) return liveFrameRefusal(403);
  const inside = parts.join("/") || "index.html";
  const type = prototypeFileType(inside);
  if (!type) return liveFrameRefusal(404);
  const revision = Number(rev.slice(1));
  let handle;
  try {
    const directory = path.join(await liveRoot(), grant.directory);
    const meta = await readLiveMeta(directory);
    if (!meta || canonicalProject(grant.workspaceProject ?? "") !== canonicalProject(meta.project)) return liveFrameRefusal(403);
    const allowed = () => {
      try {
        if (!verifyFrameScope(scope)) return false;
        const task = taskForPrototype(meta.taskId, { conversationId: null, project: null });
        if (runsElsewhere(task) || liveTaskExpired(task, Date.now()) || canonicalProject(task.project) !== canonicalProject(meta.project)) return false;
        if (!grant.sessionId) return true;
        const store = existingTeamStore();
        const session = store?.session(grant.sessionId);
        return Boolean(store && session && workspaceScope(store, session.memberId).access(task.project) !== "none");
      } catch { return false; }
    };
    if (!allowed()) return liveFrameRefusal(403);
    if (!meta.revisions.some(item => item.revision === revision)) return liveFrameRefusal(404);
    const manifest = await readLiveRevision(directory, revision);
    const file = manifest && Object.hasOwn(manifest.files, inside) ? manifest.files[inside] : null;
    if (!file || file.type !== type || file.bytes < 0 || file.bytes > LIVE_LIMITS.fileBytes) return liveFrameRefusal(404);
    handle = await openAdmitted(liveAssetPath(directory, revision, inside));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== file.bytes) return liveFrameRefusal(404);
    if (!allowed()) return liveFrameRefusal(403);
    const headers = liveFrameHeaders(`${origin}${LIVE_FRAME}${scope}/`);
    headers.set("content-type", type.startsWith("text/") ? `${type}; charset=utf-8` : type);
    headers.set("accept-ranges", "bytes");
    const range = parseByteRange(request.headers.get("range"), stat.size);
    if (range === "unsatisfiable") {
      headers.set("content-range", `bytes */${stat.size}`);
      return new Response(null, { status: 416, headers });
    }
    const { start, end } = range ?? { start: 0, end: stat.size - 1 };
    const status = range ? 206 : 200;
    headers.set("content-length", String(end - start + 1));
    if (range) headers.set("content-range", `bytes ${start}-${end}/${stat.size}`);
    if (request.method === "HEAD" || !stat.size) return new Response(null, { status, headers });
    const stream = streamWindow(handle, start, end, request.signal, 30_000);
    handle = undefined;
    return new Response(stream, { status, headers });
  } catch { return liveFrameRefusal(404); }
  finally { await handle?.close().catch(() => {}); }
}
