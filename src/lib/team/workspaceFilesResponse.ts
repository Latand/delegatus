import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gunzip, gunzipSync } from "node:zlib";
import { MeasuredCache } from "@/lib/cacheTelemetry";

import { acceptsGzip, gzipBody } from "@/lib/http/gzipBody";
import { byteStream, gzipResponse } from "@/lib/http/gzipResponse";
import { filesAuthorityStamp, memberAuthoritySignature, SOLO_AUTHORITY } from "@/lib/filesAuthority";

import { existingTeamStore } from "./store";
import { managedWorkspaceIds, projectReach, type workspaceScope } from "./workspaceAccess";
import { workspaceFiles } from "./workspaceProjection";
import { workspaceDenied } from "./workspaceRoute";

type Scope = ReturnType<typeof workspaceScope>;
type AfterResponse = (work: () => Promise<void>) => void;
/** A member's body, held only as gzip: about a fifth of it, and what nearly
    every reader is sent. A caller that takes no gzip has it inflated. */
type Entry = { sourceEtag: string; etag: string; gzip: Uint8Array; warning: string | null; stale: boolean; refreshing?: boolean };
const inflate = promisify(gunzip);
const nextTurn = () => new Promise<void>(resolve => { setImmediate(resolve); });
const MAX_ENTRIES = 16;
const MAX_BYTES = 32 * 1024 * 1024;

/** The stamp of the scope a catalog was served under. It is the one the
    browser computes from `GET /api/team` and `GET /api/team/workspaces` for the
    same member. A caller a team install serves without a member (an operator
    token, an internal service) gets a stamp no browser view produces. */
export function filesAuthorityFor(scope: Scope | null): string {
  if (!scope) {
    const owner = existingTeamStore()?.hasActiveOwner() ? "operator" : SOLO_AUTHORITY;
    return filesAuthorityStamp(owner, owner);
  }
  return filesAuthorityStamp(scope.memberId, memberAuthoritySignature({
    memberId: scope.memberId, role: scope.owner ? "owner" : "member", canManage: scope.owner,
    managedWorkspaceIds: managedWorkspaceIds(scope), workspaces: scope.workspaces, reach: projectReach(scope),
  }));
}

const unavailable = () => Response.json({ error: "board unavailable" }, { status: 503 });

/** Each authenticated member has an independent LRU, released after five idle minutes. */
export function createWorkspaceFilesResponder(
  sourceResponse: (request: Request, after: AfterResponse) => Promise<Response>,
  refresh: (request: Request) => Scope | null,
) {
  const members = new Map<string, { respond: ReturnType<typeof memberResponder>; idle: NodeJS.Timeout }>();
  return (request: Request, scope: Scope, after: AfterResponse) => {
    const id = scope.memberId;
    let member = members.get(id);
    if (!member) {
      const idle = setTimeout(() => members.delete(id), 300_000);
      idle.unref();
      member = { respond: memberResponder(sourceResponse, refresh), idle };
      members.set(id, member);
    } else member.idle.refresh();
    return member.respond(request, scope, after);
  };
}

function memberResponder(
  sourceResponse: (request: Request, after: AfterResponse) => Promise<Response>,
  refresh: (request: Request) => Scope | null,
) {
  const cache = new MeasuredCache<string, Entry>("responses", "team/workspaceFilesResponse", entry => entry.gzip.byteLength, "gzip-json");
  /* Readers of one authority that miss on the same source share its projection. */
  const building = new Map<string, Promise<Entry | null>>();
  let retainedBytes = 0;
  const signature = (scope: Scope | null) => JSON.stringify(scope && [scope.memberId, scope.owner, scope.projectFilter]);
  async function load(request: Request, after: AfterResponse, key: string, authority: string, cached?: Entry, signal = request.signal): Promise<Entry | Response> {
    const headers = new Headers(request.headers);
    // Operator deltas and board encodings cannot be projected as member JSON.
    for (const name of [...headers.keys()]) {
      if (/^(?:if-|accept-encoding|x-llv-|x-board-)/i.test(name)
        && !/^x-llv-files-(?:revision|generation)$/i.test(name)) headers.delete(name);
    }
    if (cached) headers.set("if-none-match", cached.sourceEtag);
    const source = await sourceResponse(new Request(request.url, { headers, signal }), after);
    const reported = source.headers.get("x-llv-files-warning");
    const warning = reported === "memory-cap" || reported === "time-cap" ? reported : null;
    const stale = Boolean(warning && source.headers.get("x-llv-files-cache") === "stale");
    let entry = cached;
    if (source.status === 200) {
      const sourceEtag = source.headers.get("etag") ?? "";
      if (cached && sourceEtag && sourceEtag === cached.sourceEtag) await source.body?.cancel();
      else {
        const build = async (): Promise<Entry | null> => {
          const data = await source.json();
          // Each step below takes tens of milliseconds on a full board, so each gets its own turn.
          await nextTurn();
          const latest = refresh(request);
          if (signal.aborted || !latest || signature(latest) !== authority) return null;
          const text = JSON.stringify(workspaceFiles(latest, data));
          await nextTurn();
          const bytes = new TextEncoder().encode(text);
          const etag = `"${createHash("sha256").update(authority).update(bytes).digest("hex")}"`;
          // Compression runs on the zlib pool, once for every reader of this body.
          const made = { sourceEtag, etag, warning, stale, gzip: etag === cached?.etag ? cached.gzip : await gzipBody(bytes) };
          if (signal.aborted || signature(refresh(request)) !== authority) return null;
          // Another request may have replaced or evicted our starting entry
          // while this one was pending. Account only for what is held now.
          const previous = cache.get(key);
          if (previous && previous !== cached) return previous;
          if (previous) { cache.delete(key); retainedBytes -= previous.gzip.byteLength; }
          // An oversized response is served once without retaining it.
          if (sourceEtag && made.gzip.byteLength <= MAX_BYTES) {
            cache.set(key, made);
            retainedBytes += made.gzip.byteLength;
            while (cache.size > MAX_ENTRIES || retainedBytes > MAX_BYTES) {
              const oldest = cache.keys().next().value!;
              retainedBytes -= cache.get(oldest)!.gzip.byteLength;
              cache.delete(oldest);
            }
          }
          return made;
        };
        const buildKey = `${sourceEtag} ${key}`;
        const joined = sourceEtag ? building.get(buildKey) : undefined;
        const made = joined ?? build();
        if (joined) await source.body?.cancel();
        else {
          if (sourceEtag) {
            building.set(buildKey, made);
            void made.catch(() => undefined).finally(() => building.delete(buildKey));
          }
        }
        const projected = await made;
        // The refusal belongs to the session that was building; this reader's own is checked below.
        if (!projected) return joined && signature(refresh(request)) === authority ? unavailable() : workspaceDenied();
        entry = projected;
      }
    } else if (source.status !== 304 || !cached) {
      await source.body?.cancel();
      return unavailable();
    }
    if (!entry) return unavailable();
    if (entry === cached) Object.assign(entry, { warning, stale });
    return entry;
  }

  return async (request: Request, scope: Scope, after: AfterResponse): Promise<Response> => {
    const authority = signature(scope);
    const params = new URL(request.url).searchParams;
    const key = JSON.stringify([authority, params.get("view") === "summary",
      params.get("project")?.trim() || "", params.get("path")?.trim() || ""]);
    const cached = cache.get(key);
    if (cached) cache.touch(key);
    // A hit always has the same cost, even when the source has changed.
    // Only a subsequent poll can observe the completed projection.
    let entry: Entry;
    if (cached) {
      entry = cached;
      after(async () => {
        if (cached.refreshing || cache.get(key) !== cached) return;
        cached.refreshing = true;
        try {
          if (signature(refresh(request)) !== authority) return;
          // The original connection can be gone by the time Next runs after().
          await load(request, after, key, authority, cached, AbortSignal.timeout(4_000));
        } catch {
          // Keep the last good body. The next poll retries the refresh.
        } finally {
          cached.refreshing = false;
        }
      });
    } else {
      const loaded = await load(request, after, key, authority, cached);
      if (loaded instanceof Response) return loaded;
      entry = loaded;
    }
    if (signature(refresh(request)) !== authority) return workspaceDenied();
    const responseHeaders = new Headers({
      "cache-control": "private, no-cache",
      "content-type": "application/json",
      vary: "cookie, authorization, accept-encoding",
      etag: entry.etag,
    });
    // Only the projected ETag validates this board. Installation generation
    // and build counters can advance for changes outside the workspace.
    if (entry.warning) responseHeaders.set("x-llv-files-warning", entry.warning);
    if (entry.stale) responseHeaders.set("x-llv-files-cache", "stale");
    if (request.headers.get("if-none-match") === entry.etag) return new Response(null, { status: 304, headers: responseHeaders });
    const { gzip } = entry;
    const plain = acceptsGzip(request) ? null : await inflate(gzip);
    if (signature(refresh(request)) !== authority) return workspaceDenied();
    return plain ? new Response(byteStream(() => plain), { headers: responseHeaders })
      : gzipResponse(gzip, () => gunzipSync(gzip), responseHeaders);
  };
}
