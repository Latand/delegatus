import type { NextRequest } from "next/server";
import { operatorBrowserRequest } from "@/lib/agent/operatorAuthority";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/capabilityHeader";
import { keysJson, keysOwnerGate, keysOwnerRequest, readBoundedJson } from "@/lib/keys/access";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { isStagingMode } from "@/lib/staging";
import { PlanError } from "@/lib/chatgptPlan/errors";
import { PASTE_LIMIT, PASTE_REFUSALS } from "@/lib/chatgptPlan/public";
import { configuredClientId, credentialStorageSupported, planEnabled } from "@/lib/chatgptPlan/constants";
import { chatgptPlan } from "@/lib/chatgptPlan/session";
import { LIVE_BACKEND_MODEL } from "@/lib/voiceCompanion/sessionConfig";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/*
 * The browser may run on another computer (a phone, a laptop on the public
 * address), and a proxy can rewrite Host to 127.0.0.1, so no write here
 * depends on Host. Such a browser reaches the loopback redirect on its own
 * computer; the owner then pastes that page's address with
 * `{ action: "paste", address }`, which passes the same owner gate.
 */
function writeGate(req: NextRequest) {
  return keysOwnerGate(req) ?? (!planEnabled() ? keysJson({ state: "off" }, 409)
    : isStagingMode() ? keysJson({ state: "off_staging" }, 409)
    : !credentialStorageSupported() ? keysJson({ state: "off_unsupported_platform" }, 409) : null);
}

export async function GET(req: NextRequest) {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return rejection;
  const browser = () => !req.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER) && operatorBrowserRequest(req);
  if (!browser()) return keysJson({ code: "operator_only" }, 403);
  const owner = keysOwnerRequest(req);
  const status = await chatgptPlan().status(LIVE_BACKEND_MODEL, owner);
  if (!browser()) return keysJson({ code: "operator_only" }, 403);
  return keysJson(owner && keysOwnerRequest(req) ? status : { state: status.state });
}

function failure(error: unknown) {
  const reason = error instanceof PlanError ? error.reason : "retry_later";
  const refusal = PASTE_REFUSALS.find(candidate => candidate === reason);
  if (refusal) console.info("[chatgpt-plan] address-refused", refusal);
  return keysJson({ reason }, reason === "busy" || reason === "paste_no_attempt" ? 409
    : reason === "invalid_request" || refusal ? 400 : 503);
}

export async function POST(req: NextRequest) {
  const refusal = writeGate(req);
  if (refusal) return refusal;
  const body = await readBoundedJson(req, PASTE_LIMIT + 1_024);
  const recheck = writeGate(req);
  if (recheck) return recheck;
  if (!body) return keysJson({ reason: "invalid_request" }, 400);
  const fields = Object.keys(body).sort().join(",");
  if (fields !== "action" && !(fields === "action,address" && body.action === "paste")) return keysJson({ reason: "invalid_request" }, 400);
  const session = chatgptPlan();
  const guard = () => !writeGate(req);
  try {
    switch (body.action) {
      case "sign-in": case "enable-plan": {
        const authorizeUrl = await session.start(body.action === "enable-plan", guard);
        const denied = writeGate(req);
        if (denied) return denied;
        // The port lets a remote browser's page show its SSH tunnel before the tab opens.
        return keysJson({ authorizeUrl, callbackPort: session.oauth.callbackPort });
      }
      case "paste":
        // The answer never carries the address; the page reads the outcome from GET.
        await session.paste(body.address, guard);
        return writeGate(req) ?? keysJson({ ok: true });
      case "cancel": {
        const revocationConfirmed = await session.oauth.cancel();
        return keysJson({ ok: true, revocationConfirmed });
      }
      case "replace-registration":
        await session.replaceRejectedRegistration(configuredClientId() ?? "", guard);
        return writeGate(req) ?? keysJson({ ok: true });
      case "acknowledge":
        await session.acknowledge(guard);
        return writeGate(req) ?? keysJson({ ok: true });
      default: return keysJson({ reason: "invalid_request" }, 400);
    }
  } catch (error) { return failure(error); }
}

export async function DELETE(req: NextRequest) {
  const refusal = writeGate(req);
  if (refusal) return refusal;
  try {
    const revocationConfirmed = await chatgptPlan().signOut(() => !writeGate(req));
    return writeGate(req) ?? keysJson({ revocationConfirmed });
  } catch (error) { return failure(error); }
}
