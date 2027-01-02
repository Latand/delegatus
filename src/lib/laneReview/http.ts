import { NextRequest, NextResponse } from "next/server";

import { laneChangeSummary, laneFileDiff, type LaneChangeError } from "@/lib/pipelines/laneChanges";
import type { Pipeline } from "@/lib/pipelines/types";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { activeDeliveryActor, teamActor } from "@/lib/team/actor";
import type { ExecPort } from "@/lib/workflows/provision";
import { SHA_RE } from "./model";

/* The lane review route (docs/design/lane-diff-comments.md §1): a lane's
   changes, read by a person. An agent, a Viewer service or an anonymous caller
   is refused before anything is read. */

export type LaneReviewDependencies = {
  pipeline: (id: string) => Pipeline | null;
  exec: ExecPort;
};

type Refusal = NextResponse<{ error: string; code?: string }>;
const refuse = (status: number, code: string, error: string): Refusal => NextResponse.json({ error, code }, { status });

/** The authority rule: a person, never a conversation capability, a service
    claim or an anonymous team caller. Null lets the caller in. */
function refusedReader(req: NextRequest): Refusal | null {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return rejection as Refusal;
  const actor = teamActor(req);
  if ((actor.kind === "operator" || actor.kind === "member") && activeDeliveryActor(actor)) return null;
  return refuse(403, "operator_only", "only the operator reviews a lane's changes; an agent, a service or a signed-out caller may not");
}

function changeError(result: LaneChangeError): Refusal {
  if (result.code === "path_not_changed") return refuse(404, result.code, result.error);
  if (result.code === "git_failed") return refuse(500, result.code, result.error);
  return refuse(409, result.code, result.error);
}

/** GET …/changes, and GET …/changes?base&head&path for one file. */
export async function laneChangesGET(req: NextRequest, id: string, deps: LaneReviewDependencies): Promise<NextResponse> {
  const refusal = refusedReader(req);
  if (refusal) return refusal;
  const pipeline = deps.pipeline(id);
  if (!pipeline) return refuse(404, "pipeline_not_found", "pipeline not found");
  const params = req.nextUrl.searchParams;
  const base = params.get("base");
  const head = params.get("head");
  const path = params.get("path");
  if (base !== null || head !== null || path !== null) {
    if (!base || !head || path === null) return refuse(400, "invalid_request", "base, head and path are read together");
    if (!SHA_RE.test(base) || !SHA_RE.test(head)) return refuse(400, "invalid_request", "base and head must be full commit ids");
    const file = await laneFileDiff(pipeline, base, head, path, deps.exec);
    if ("error" in file) return changeError(file);
    return NextResponse.json({ ok: true, base, head, file });
  }
  const summary = await laneChangeSummary(pipeline, deps.exec);
  if ("error" in summary) return changeError(summary);
  return NextResponse.json({ ok: true, summary });
}
