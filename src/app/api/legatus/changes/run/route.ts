import type { NextRequest } from "next/server";
import { keysJson, readBoundedJson } from "@/lib/keys/access";
import { finishLegatusChange } from "@/lib/orchestrator/legatusChanges";
import { currentLegatusExecution, LegatusRefusal } from "@/lib/orchestrator/legatusExecution";
import { legatusHandoff, withLegatusHandoff } from "@/lib/orchestrator/legatusHandoff";
import { readLegatusSubject, type LegatusStep } from "@/lib/orchestrator/legatusSubjects";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { LegatusStepError, runLegatusStep } from "../steps";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Runs the one writer request an admitted Legatus change consists of, and answers the value on either side of it. */
async function run(request: NextRequest) {
  const rejected = rejectCrossOrigin(request);
  if (rejected) return rejected;
  const held = currentLegatusExecution()?.change;
  if (!held) return keysJson({ error: "legatus_only", message: "only an admitted Legatus change runs here" }, 403);
  const { subject } = legatusHandoff(request)!.change;
  const body = await readBoundedJson(request, 16_000);
  const step = body?.step as LegatusStep | undefined;
  if (!step || typeof step.route !== "string" || typeof step.method !== "string") return keysJson({ error: "invalid step" }, 400);
  const before = readLegatusSubject(subject);
  try {
    const result = await runLegatusStep(request, step);
    const after = readLegatusSubject(subject);
    /* Settled beside the write. When the answer is lost, the same key reads this
       record, so a repeat never writes over what somebody set in between. A
       record that cannot be written here is settled by the call or reconciled. */
    await finishLegatusChange(held.id, held.token, { phase: "accepted", outcome: typeof result.outcome === "string" ? result.outcome : "done", note: { before, after } })
      .catch(error => console.error("[legatus] a change could not be settled yet", error instanceof Error ? error.message : String(error)));
    return keysJson({ before, after, result });
  } catch (error) {
    if (error instanceof LegatusStepError) return keysJson({ ...error.body, error: error.message, code: error.body.code ?? "refused" }, error.status);
    if (error instanceof LegatusRefusal) return keysJson({ error: error.message, code: error.code }, 403);
    throw error;
  }
}

export const POST = withLegatusHandoff(run);
