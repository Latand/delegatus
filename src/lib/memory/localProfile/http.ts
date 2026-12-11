import type { NextRequest } from "next/server";
import { INTERNAL_SERVICE_HEADER } from "@/lib/agent/callerClaims";
import { keysJson, keysOwnerGate, readBoundedJson } from "@/lib/keys/access";
import { hostNamesAddress, readSelf } from "@/lib/links/self";
import { publicOriginForRequest } from "@/lib/publicOrigin";
import { ProfileError, profileName, ruleId } from "./format";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";

function ownerPageOrigin(req: NextRequest) {
  const configured = publicOriginForRequest(req);
  if (configured) return configured.origin;
  const host = req.headers.get("host");
  if (!host) return null;
  const backend = new URL(req.nextUrl.protocol + "//" + host);
  if (process.env.LLV_TOKEN && backend.hostname === process.env.LLV_PUBLIC_HOST?.toLowerCase()) {
    const address = readSelf()?.publicUrl;
    if (address) {
      try {
        const saved = new URL(address);
        if (saved.hostname === backend.hostname) return hostNamesAddress(host, saved) ? saved.origin : null;
      } catch { return null; }
    }
  }
  return backend.origin;
}

export function profileOwnerRefusal(req: NextRequest) {
  const refused = keysOwnerGate(req);
  if (refused) return refused;
  const origin = req.headers.get("origin");
  const page = ownerPageOrigin(req);
  if (!page || (origin !== null && origin !== page)) return keysJson({ code: "cross_origin" }, 403);
  if (req.headers.has(INTERNAL_SERVICE_HEADER)) return keysJson({ code: "operator_only" }, 403);
  return null;
}

export async function owner(req: NextRequest, run: (service: typeof import("./service")) => Promise<Response>) {
  const refused = profileOwnerRefusal(req);
  if (refused) return refused;
  try { return await withViewerOperation("memory.local-profile", async () => run(await import("./service"))); }
  catch (error) {
    if (error instanceof ProfileError) return keysJson({ code: error.code, ...(error.file ? { file: error.file } : {}) }, error.status);
    return keysJson({ code: "profile_unavailable" }, 503);
  }
}
export const getPanel = (req: NextRequest) => owner(req, async ({ profilePanel }) => keysJson(await profilePanel()));
export const getHistory = (req: NextRequest) => owner(req, async ({ profileHistory }) => keysJson(await profileHistory(req.nextUrl.searchParams.get("cursor"))));
export const getRules = (req: NextRequest) => owner(req, async ({ listedRules }) => {
  const kind = req.nextUrl.searchParams.get("kind");
  if (kind !== "excluded" && kind !== "heldBack") return keysJson({ code: "bad_request" }, 400);
  return keysJson(await listedRules(kind, req.nextUrl.searchParams.get("cursor")));
});
export const download = (req: NextRequest) => owner(req, ({ exportProfile }) => exportProfile());
export const postAction = (req: NextRequest) => owner(req, async ({ acknowledgeRule, createProfile, recordChanges, setExclusion, bindRemote, syncProfile, unbindRemote }) => {
  const body = await readBoundedJson(req, 256 * 1024);
  const only = (...keys: string[]) => body && Object.keys(body).every(key => key === "action" || keys.includes(key));
  if (body?.action === "create" && only("name", "language", "excluded") && profileName(body.name)
    && (body.language === "en" || body.language === "uk") && (body.excluded === undefined
      || (Array.isArray(body.excluded) && body.excluded.every(id => typeof id === "string" && ruleId.test(id))))) {
    return keysJson(await createProfile(body.name, body.language, body.excluded ?? []), 201);
  }
  if (body?.action === "bind" && only("url", "confirmAccess") && typeof body.url === "string"
    && (body.confirmAccess === undefined || typeof body.confirmAccess === "boolean"))
    return keysJson(await bindRemote(body.url, body.confirmAccess === true));
  if (body?.action === "sync" && only()) return keysJson(await syncProfile());
  if (body?.action === "unbind" && only()) return keysJson(await unbindRemote());
  if (body?.action === "record" && only()) return keysJson(await recordChanges());
  if (body?.action === "acknowledge" && only("id", "review") && typeof body.id === "string" && ruleId.test(body.id)
    && typeof body.review === "string" && /^[a-f0-9]{64}$/u.test(body.review)) return keysJson(await acknowledgeRule(body.id, body.review));
  if (body?.action === "exclude" && only("id", "excluded") && typeof body.id === "string" && ruleId.test(body.id)
    && typeof body.excluded === "boolean") return keysJson(await setExclusion(body.id, body.excluded));
  return keysJson({ code: "bad_request" }, 400);
});

export const getConflicts = (req: NextRequest) => owner(req, async () => {
  const { profileConflicts } = await import("./sync");
  return keysJson({ items: await profileConflicts() });
});
export const resolveConflict = (req: NextRequest) => owner(req, async () => {
  const body = await readBoundedJson(req, 2048);
  if (!body || Object.keys(body).some(key => !["id", "choice", "review"].includes(key))
    || typeof body.id !== "string" || !ruleId.test(body.id)
    || typeof body.review !== "string" || !/^[a-f0-9]{64}$/u.test(body.review)
    || !(body.choice === "local" || body.choice === "remote" || body.choice === "both" || body.choice === "keep" || body.choice === "delete")) {
    return keysJson({ code: "bad_request" }, 400);
  }
  const { resolveProfileConflict } = await import("./sync");
  return keysJson(await resolveProfileConflict(body.id, body.choice, body.review));
});
