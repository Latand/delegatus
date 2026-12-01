import type { NextRequest } from "next/server";
import { INTERNAL_SERVICE_HEADER } from "@/lib/agent/callerClaims";
import { keysJson, keysOwnerGate, readBoundedJson } from "@/lib/keys/access";
import { publicOriginForRequest } from "@/lib/publicOrigin";
import { ProfileError, profileName, ruleId } from "./format";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";

async function owner(req: NextRequest, run: (service: typeof import("./service")) => Promise<Response>) {
  const refused = keysOwnerGate(req);
  if (refused) return refused;
  const origin = req.headers.get("origin");
  const pageOrigin = publicOriginForRequest(req)?.origin ?? new URL(req.nextUrl.protocol + "//" + req.headers.get("host")).origin;
  if (origin !== null && origin !== pageOrigin) return keysJson({ code: "cross_origin" }, 403);
  if (req.headers.has(INTERNAL_SERVICE_HEADER)) return keysJson({ code: "operator_only" }, 403);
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
export const postAction = (req: NextRequest) => owner(req, async ({ createProfile, recordChanges, setExclusion }) => {
  const body = await readBoundedJson(req, 256 * 1024);
  const only = (...keys: string[]) => body && Object.keys(body).every(key => key === "action" || keys.includes(key));
  if (body?.action === "create" && only("name", "language", "excluded") && profileName(body.name)
    && (body.language === "en" || body.language === "uk") && (body.excluded === undefined
      || (Array.isArray(body.excluded) && body.excluded.every(id => typeof id === "string" && ruleId.test(id))))) {
    return keysJson(await createProfile(body.name, body.language, body.excluded ?? []), 201);
  }
  if (body?.action === "record" && only()) return keysJson(await recordChanges());
  if (body?.action === "exclude" && only("id", "excluded") && typeof body.id === "string" && ruleId.test(body.id)
    && typeof body.excluded === "boolean") return keysJson(await setExclusion(body.id, body.excluded));
  return keysJson({ code: "bad_request" }, 400);
});
