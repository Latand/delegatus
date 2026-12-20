import type { NextRequest } from "next/server";

import { installActorGate, installHostGate, installJson, installOwner, installPageGate } from "@/lib/agentInstall/access";
import { agentInstaller, installOffer } from "@/lib/agentInstall/service";
import { parseInstallProgram } from "@/lib/agentInstall/sources";
import { readBoundedJson } from "@/lib/keys/access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** How this host offers an install to the caller, and each program's newest job. A team member reads the state alone. */
export async function GET(req: NextRequest) {
  const refusal = installPageGate(req);
  if (refusal) return refusal;
  const owner = installOwner(req);
  return installJson({ offer: installOffer(owner), jobs: agentInstaller().current(owner) });
}

/** Starts one install of the named program, or joins the one that runs. The body names the program and nothing else:
    the address, the flags and the folder come from the table compiled into the product. */
export async function POST(req: NextRequest) {
  const early = installActorGate(req);
  if (early) return early;
  const body = await readBoundedJson(req, 256);
  /* The caller is read again after the body: a session that ended meanwhile starts nothing. */
  const refusal = installActorGate(req);
  if (refusal) return refusal;
  const program = body && Object.keys(body).length === 1 ? parseInstallProgram(body.program) : null;
  const host = installHostGate(program);
  if (host) return host;
  if (!program) return installJson({ error: "name one program to install", code: "invalid_request" }, 400);
  return installJson({ install: agentInstaller().start(program) }, 202);
}
