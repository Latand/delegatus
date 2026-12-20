import type { NextRequest } from "next/server";
import { issueReportOperatorProof, readIssueReportPolicy, setIssueReportPolicy } from "@/lib/issueReports/policy";
import { keysJson, keysOwnerGate, readBoundedJson } from "@/lib/keys/access";
import { withLegatusDecisionSetting } from "@/lib/operator/settings";
import { waitForStateLock } from "@/lib/state/lockWait";
import { teamActor } from "@/lib/team";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: NextRequest) {
  return keysOwnerGate(request) ?? keysJson({ policy: readIssueReportPolicy() });
}

function policyWriter(request: NextRequest) {
  const refused = keysOwnerGate(request);
  if (refused) return { refused };
  const actor = teamActor(request);
  if ((actor.kind === "member" || actor.kind === "operator") && issueReportOperatorProof(request)) return { actor };
  return { refused: keysJson({ error: "Changing this policy requires independent operator proof. Sign in as the paired Telegram owner or present the separately configured operator token." }, 403) };
}

export async function PUT(request: NextRequest) {
  const { refused } = policyWriter(request);
  if (refused) return refused;
  const enabled = (await readBoundedJson(request, 1024))?.enabled;
  if (typeof enabled !== "boolean") return keysJson({ error: "enabled must be a boolean" }, 400);
  return waitForStateLock("issue-report.policy", () => withLegatusDecisionSetting(() => {
    const { refused, actor } = policyWriter(request);
    if (refused) return refused;
    return keysJson({ policy: setIssueReportPolicy(enabled, actor) });
  }), { signal: request.signal });
}
