import type { NextRequest } from "next/server";

import { installActorGate, installJson, installOwner, installPageGate } from "@/lib/agentInstall/access";
import { agentInstaller } from "@/lib/agentInstall/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const OPERATION_ID = /^[A-Za-z0-9-]{8,64}$/;
const unknown = () => installJson({ error: "no such install", code: "not_found" }, 404);

/** The poll: one install's state, step and elapsed time; its details for the owner alone. */
export async function GET(req: NextRequest, ctx: { params: Promise<{ operationId: string }> }) {
  const refusal = installPageGate(req);
  if (refusal) return refusal;
  const { operationId } = await ctx.params;
  const install = OPERATION_ID.test(operationId) ? agentInstaller().get(operationId, installOwner(req)) : null;
  return install ? installJson({ install }) : unknown();
}

/** Cancel: stops the process group the job started, by the identity it recorded. */
export async function DELETE(req: NextRequest, ctx: { params: Promise<{ operationId: string }> }) {
  const refusal = installActorGate(req);
  if (refusal) return refusal;
  const { operationId } = await ctx.params;
  const install = OPERATION_ID.test(operationId) ? await agentInstaller().cancel(operationId) : null;
  return install ? installJson({ install }) : unknown();
}
