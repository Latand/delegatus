import { exchangeTelegramPublications, telegramPublicationAvailable } from "@/lib/links/telegramPublication";
import { NextRequest, NextResponse } from "next/server";

import { authorizePeer, currentGrant, incomingSync, markGrantSync, pairIncoming, probePair, revokeGrant, sharedDigest } from "@/lib/links/protocol";
import { supportsLinkedLegatus } from "@/lib/links/taskWire";
import { drainSeatMessages, replyExclusions, seatMessagesPart, SeatMessageRefusal } from "@/lib/links/seatMessages";
import { permissionExchange } from "@/lib/links/boardLinks";
import { linkedPeer, permissionRevision } from "@/lib/links/linked";
import { readSelf } from "@/lib/links/self";
import { projectsFor, usedGrant } from "@/lib/links/state";
import { unauthorizedPeer } from "@/lib/links/peerResponse";
import { linkStoreBusy, linkStoreStep, SYNC_BODY_BYTES, SYNC_LIMIT_HEADER, syncCause, syncDetail } from "@/lib/links/syncFailure";
import { claimLinkRequest, createLinkRequest } from "@/lib/links/linkRequests";
import { browserOriginForRequest, rejectCrossOrigin } from "@/lib/sameOrigin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{ path: string[] }> };
const answer = (body: object, status = 200) => {
  return NextResponse.json(body, { status, headers: { "cache-control": "no-store" } });
};
const unauthorized = unauthorizedPeer;

/** `limit` names the check the body failed. */
class BodyRefusal extends Error { constructor(readonly limit: string) { super("malformed"); } }
async function json(req: NextRequest): Promise<unknown> {
  if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") throw new BodyRefusal("content-type");
  if (Number(req.headers.get("content-length") ?? 0) > SYNC_BODY_BYTES) throw new BodyRefusal("request-bytes");
  const reader = req.body?.getReader();
  if (!reader) throw new BodyRefusal("json");
  let length = 0;
  const chunks: Uint8Array[] = [];
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    length += part.value.byteLength;
    if (length > SYNC_BODY_BYTES) { await reader.cancel(); throw new BodyRefusal("request-bytes"); }
    chunks.push(part.value);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new BodyRefusal("json"); }
}
/** Records what a sync of this grant ended with, and says why in the log. */
function served(grant: Parameters<typeof markGrantSync>[0], error: string | null, detail?: string): void {
  if (error) console.warn(`[linked boards] sync serve failed: ${error}${detail ? ` (${detail})` : ""}`);
  markGrantSync(grant, error, detail ?? null);
}
/** A page that failed a check, with the check's name for the caller. */
function refusedPage(limit: string): NextResponse {
  const response = answer({ error: "malformed" }, 400);
  const name = syncDetail(limit);
  if (name) response.headers.set(SYNC_LIMIT_HEADER, name);
  return response;
}

export async function POST(req: NextRequest, context: Context): Promise<NextResponse> {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return rejection;
  const path = (await context.params).path.join("/");
  if (path === "pair/probe") {
    try { const result = probePair((await json(req) as { id?: unknown }).id, req.headers.get("authorization")); return answer(result.body, result.status); }
    catch { return unauthorized(); }
  }
  // One-click linking (M.14): filed and collected before any grant exists.
  if (path === "link/request" || path === "link/claim") {
    let input: unknown;
    try { input = await json(req); } catch { return unauthorized(); }
    try {
      const origin = browserOriginForRequest(req);
      const result = path === "link/request" ? createLinkRequest(input, Date.now(), origin) : await claimLinkRequest(input, Date.now, origin);
      const response = answer(result.body, result.status);
      if (result.status === 429) response.headers.set("retry-after", "60");
      return response;
    } catch (error) {
      console.warn(`[linked installs] ${path} failed: ${syncCause(error)}`);
      return answer({ error: "busy" }, 503);
    }
  }
  if (path === "pair") {
    try { const result = await pairIncoming(await json(req), browserOriginForRequest(req)); const response = answer(result.body, result.status); if (result.status === 429) response.headers.set("retry-after", "60"); return response; }
    catch { return unauthorized(); }
  }
  const header = req.headers.get("x-delegatus-peer");
  const grant = path === "boards/sync" ? currentGrant(header, "board:sync") : await authorizePeer(header, browserOriginForRequest(req));
  if (!grant) return unauthorized();
  if (path === "boards/sync") {
    let input: unknown;
    let refusal: string | null = null;
    try { input = await json(req); } catch (error) { refusal = error instanceof BodyRefusal ? error.limit : "json"; }
    // A body can arrive long after the headers; a grant revoked meanwhile
    // gets the same 401 as any stranger and writes nothing.
    const current = await authorizePeer(header, browserOriginForRequest(req), "board:sync");
    if (current?.id !== grant.id) return unauthorized();
    if (refusal) { served(current, "malformed", refusal); return refusedPage(refusal); }
    try {
      const result = await incomingSync(current, input);
      if (currentGrant(req.headers.get("x-delegatus-peer"), "board:sync")?.id !== current.id) return unauthorized();
      const link = linkedPeer("grant", current.id);
      if (result.status === 200 && link) {
        if (result.agreed) await drainSeatMessages(link);
        // A revocation while the delivery awaited a host never sends more data.
        if (currentGrant(req.headers.get("x-delegatus-peer"), "board:sync")?.id !== current.id) return unauthorized();
        const freshLink = linkedPeer("grant", current.id);
        if (!freshLink || freshLink.install !== link.install) return unauthorized();
        const liveGrant = currentGrant(header, "board:sync");
        if (!liveGrant) return unauthorized();
        const local = projectsFor(liveGrant);
        const digest = sharedDigest(local);
        const body = result.body as Record<string, unknown>;
        if (body.s !== digest || link.projects.size !== freshLink.projects.size || [...link.projects].some(project => !freshLink.projects.has(project))) {
          // Every project-bearing part was built before delivery awaited. A
          // changed boundary starts a fresh handshake; no old page is exported.
          result.agreed = false;
          result.body = { v: 1, now: Date.now(), store: body.store, s: digest, taskWireVersion: body.taskWireVersion,
            shared: local.slice(0, 100), index: 0, total: local.length, need: true, tasks: { wait: true } };
        }
        if (result.agreed && telegramPublicationAvailable((input as { tp?: unknown }).tp)) {
          (result.body as Record<string, unknown>).tp = await exchangeTelegramPublications(freshLink, (input as { tp?: unknown }).tp, undefined, () => {
            if (currentGrant(req.headers.get("x-delegatus-peer"), "board:sync")?.id !== current.id) throw Error("Telegram publication link revoked");
          });
          if (currentGrant(req.headers.get("x-delegatus-peer"), "board:sync")?.id !== current.id) return unauthorized();
          const finalLink = linkedPeer("grant", current.id);
          if (!finalLink || finalLink.install !== freshLink.install || finalLink.projects.size !== freshLink.projects.size
            || [...freshLink.projects].some(project => !finalLink.projects.has(project))) return unauthorized();
        }
        const seatExchange = result.agreed ? await linkStoreStep("seat-part", () => {
          const live = linkedPeer("grant", current.id);
          const direct = supportsLinkedLegatus(body.taskWireVersion);
          return seatMessagesPart(live?.install === freshLink.install ? live : null, direct, direct ? replyExclusions(input) : undefined);
        }) : { sm: { v: 1 } };
        Object.assign(result.body, seatExchange);
        if (supportsLinkedLegatus(body.taskWireVersion)) {
          const live = linkedPeer("grant", current.id);
          if (!live) return unauthorized();
          const remote = (input as { lg?: unknown }).lg;
          const local = permissionRevision(live);
          if (local || remote) Object.assign(result.body, permissionExchange(live.key, local, remote));
        }
        // A wait for the store yields: the answer leaves only while the grant
        // and the sharing it was built under still hold.
        const finalGrant = currentGrant(header, "board:sync");
        if (!finalGrant) return unauthorized();
        if ((result.body as { s?: unknown }).s !== sharedDigest(projectsFor(finalGrant))) {
          served(finalGrant, "sharing-changed");
          return answer({ error: "sharing-changed" }, 409);
        }
      }
      if (result.status === 200) served(current, null);
      else served(current, (result.body as { error?: string }).error ?? "unavailable", result.limit);
      return result.limit ? refusedPage(result.limit) : answer(result.body, result.status);
    } catch (error) {
      if (error instanceof SeatMessageRefusal) { served(current, error.code); return answer({ error: error.code }, error.code === "quota" ? 429 : 400); }
      // A writer that outlasted the wait is the caller's to try again; anything
      // else is this machine's failure, said by its fixed cause.
      if (linkStoreBusy(error)) { served(current, "busy"); const busy = answer({ error: "busy" }, 503); busy.headers.set("retry-after", "2"); return busy; }
      const cause = syncCause(error);
      served(current, "peer-failed", cause);
      return answer({ error: "peer-failed", cause }, 500);
    }
  }
  usedGrant(grant, false);
  return answer({ error: "not found" }, 404);
}

export async function GET(req: NextRequest, context: Context): Promise<NextResponse> {
  const path = (await context.params).path.join("/");
  const grant = await authorizePeer(req.headers.get("x-delegatus-peer"), browserOriginForRequest(req));
  if (!grant) return unauthorized();
  if (path === "info") {
    usedGrant(grant, false);
    const self = readSelf();
    return answer({ v: 1, install: self ? { id: self.installId, label: self.label } : null, version: 1, scopes: grant.scopes, feeds: { boards: 1 } });
  }
  usedGrant(grant, false);
  return answer({ error: "not found" }, 404);
}

export async function DELETE(req: NextRequest, context: Context): Promise<NextResponse> {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return rejection;
  const path = (await context.params).path.join("/");
  const grant = await authorizePeer(req.headers.get("x-delegatus-peer"), browserOriginForRequest(req));
  if (!grant) return unauthorized();
  if (path === "grant") { revokeGrant(grant.id); return answer({ removed: true }); }
  return answer({ error: "not found" }, 404);
}

export async function OPTIONS(req: NextRequest, context: Context): Promise<NextResponse> {
  const path = (await context.params).path.join("/");
  return await authorizePeer(req.headers.get("x-delegatus-peer"), browserOriginForRequest(req), path === "boards/sync" ? "board:sync" : undefined)
    ? answer({ error: "not found" }, 404) : unauthorized();
}
export const PUT = OPTIONS;
export const PATCH = OPTIONS;
export const HEAD = OPTIONS;
