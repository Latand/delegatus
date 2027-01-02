import type { FilesTiming } from "@/lib/filesTiming";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gunzip, gunzipSync } from "node:zlib";
import { MeasuredCache } from "@/lib/cacheTelemetry";

import { acceptsGzip, gzipBody } from "@/lib/http/gzipBody";
import { byteStream, gzipResponse, sizedJson } from "@/lib/http/gzipResponse";
import { filesAuthorityStamp, memberAuthoritySignature, SOLO_AUTHORITY } from "@/lib/filesAuthority";

import { existingTeamStore } from "./store";
import { managedWorkspaceIds, projectReach, type workspaceScope } from "./workspaceAccess";
import { memberAccountsRevision } from "./memberAccounts";
import { workspaceFilesInSlices } from "./workspaceProjection";
import { workspaceDenied } from "./workspaceRoute";

type Scope = ReturnType<typeof workspaceScope>;
type AfterResponse = (work: () => Promise<void>) => void;
/** A member's body, held only as gzip: about a fifth of it, and what nearly
    every reader is sent. A caller that takes no gzip has it inflated. */
type Entry = { sourceEtag: string; etag: string; gzip: Uint8Array };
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

function unavailable() {
  const body = { error: "board unavailable" };
  return sizedJson(Response.json(body, { status: 503 }), body);
}

/** One bounded cache per route module. Its key includes the freshly verified
 * authority; a validator from another scope never certifies this response. */
export function createWorkspaceFilesResponder(
  sourceResponse: (request: Request, after: AfterResponse, timing?: FilesTiming) => Promise<Response>,
  refresh: (request: Request) => Scope | null,
) {
  const cache = new MeasuredCache<string, Entry>("responses", "team/workspaceFilesResponse", entry => entry.gzip.byteLength, "gzip-json");
  /* Readers of one authority that miss on the same source share its projection. */
  const building = new Map<string, Promise<Entry | null>>();
  let retainedBytes = 0;
  // A manager can still read an unplaced project after it leaves the
  // workspace. Placement affects the fallback catalog even then.
  const signature = (scope: Scope | null) => JSON.stringify(scope && [
    scope.memberId, scope.owner, scope.projectFilter, scope.workspaces.map(workspace => [workspace.id, workspace.projects]),
    memberAccountsRevision(scope.workspaces.map(workspace => workspace.id)),
  ]);
  return async (request: Request, scope: Scope, after: AfterResponse, timing?: FilesTiming): Promise<Response> => {
    const authority = signature(scope);
    const key = JSON.stringify([request.url, authority]);
    const cached = cache.get(key);
    if (cached) { cache.delete(key); cache.set(key, cached); }
    const headers = new Headers(request.headers);
    // Operator deltas and board encodings cannot be projected as member JSON.
    for (const name of [...headers.keys()]) {
      if (/^(?:if-|accept-encoding|x-llv-|x-board-)/i.test(name)
        && !/^x-llv-files-(?:revision|generation)$/i.test(name)) headers.delete(name);
    }
    if (cached) headers.set("if-none-match", cached.sourceEtag);
    const source = await sourceResponse(new Request(request.url, { headers, signal: request.signal }), after, timing);
    if (timing) timing.saved = false;
    let entry = cached;
    if (source.status === 200) {
      const sourceEtag = source.headers.get("etag") ?? "";
      if (cached && sourceEtag && sourceEtag === cached.sourceEtag) await source.body?.cancel();
      else {
        const build = async (): Promise<Entry | null> => {
          const started = performance.now();
          const data = await source.json();
          if (timing) timing.assembleMs = (timing.assembleMs ?? 0) + performance.now() - started;
          // Each step below takes tens of milliseconds on a full board, so each gets its own turn.
          await nextTurn();
          const latest = refresh(request);
          if (!latest || signature(latest) !== authority) return null;
          const projecting = performance.now();
          const scoped = await workspaceFilesInSlices(latest, data);
          await nextTurn();
          const encoding = performance.now();
          const text = JSON.stringify(scoped);
          if (timing) {
            timing.assembleMs = (timing.assembleMs ?? 0) + encoding - projecting;
            timing.jsonMs = (timing.jsonMs ?? 0) + performance.now() - encoding;
          }
          await nextTurn();
          const hashing = performance.now();
          const bytes = new TextEncoder().encode(text);
          const etag = `"${createHash("sha256").update(authority).update(bytes).digest("hex")}"`;
          // Compression runs on the zlib pool, once for every reader of this body.
          const compressing = performance.now();
          if (timing) timing.jsonMs = (timing.jsonMs ?? 0) + compressing - hashing;
          const made = { sourceEtag, etag, gzip: etag === cached?.etag ? cached.gzip : await gzipBody(bytes) };
          if (timing && made.gzip !== cached?.gzip) timing.gzipMs = (timing.gzipMs ?? 0) + performance.now() - compressing;
          // Another request may have replaced or evicted our starting entry
          // while this one was pending. Account only for what is held now.
          const previous = cache.get(key);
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
    if (!entry || signature(refresh(request)) !== authority) return workspaceDenied();
    if (timing) timing.saved = entry.gzip === cached?.gzip;
    const responseHeaders = new Headers({
      "cache-control": "private, no-cache",
      "content-type": "application/json",
      vary: "cookie, authorization, accept-encoding",
      etag: entry.etag,
    });
    for (const name of ["x-llv-files-generation", "x-llv-files-target-generation", "x-llv-files-built"]) {
      const value = source.headers.get(name);
      if (value) responseHeaders.set(name, value);
    }
    // Only the two known cap names and cache states pass; nothing else from the
    // scanner's diagnostics reaches a member's response.
    const reported = source.headers.get("x-llv-files-warning");
    const warning = reported === "memory-cap" || reported === "time-cap" ? reported : null;
    if (warning) responseHeaders.set("x-llv-files-warning", warning);
    if (warning && source.headers.get("x-llv-files-cache") === "stale") responseHeaders.set("x-llv-files-cache", "stale");
    if (request.headers.get("if-none-match") === entry.etag) return new Response(null, { status: 304, headers: responseHeaders });
    const { gzip } = entry;
    const plain = acceptsGzip(request) ? null : await inflate(gzip);
    if (signature(refresh(request)) !== authority) return workspaceDenied();
    return plain ? new Response(byteStream(() => plain), { headers: responseHeaders })
      : gzipResponse(gzip, () => gunzipSync(gzip), responseHeaders);
  };
}
