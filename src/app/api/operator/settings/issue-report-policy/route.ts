import type { NextRequest } from "next/server";
import { readIssueReportPolicy, setIssueReportPolicy } from "@/lib/issueReports/policy";
import { keysJson, keysOwnerGate, readBoundedJson } from "@/lib/keys/access";
import { withLegatusDecisionSetting } from "@/lib/operator/settings";
import { waitForStateLock } from "@/lib/state/lockWait";
import { teamActor } from "@/lib/team";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: NextRequest) {
  return keysOwnerGate(request) ?? keysJson({ policy: readIssueReportPolicy() });
}

export async function PUT(request: NextRequest) {
  const refused = keysOwnerGate(request);
  if (refused) return refused;
  const enabled = (await readBoundedJson(request, 1024))?.enabled;
  if (typeof enabled !== "boolean") return keysJson({ error: "enabled must be a boolean" }, 400);
  return waitForStateLock("issue-report.policy", () => withLegatusDecisionSetting(() => {
    const refused = keysOwnerGate(request);
    if (refused) return refused;
    const actor = teamActor(request);
    if (actor.kind !== "member" && actor.kind !== "operator") return keysJson({ error: "operator_only" }, 403);
    return keysJson({ policy: setIssueReportPolicy(enabled, actor) });
  }), { signal: request.signal });
}
