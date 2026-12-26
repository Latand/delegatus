import { readableDoneAnswer } from "@/lib/team/workspaceDone";
import { restricted, workspaceRecords } from "@/lib/team/workspaceRecords";
import { workspaceRoute } from "@/lib/team/workspaceRoute";
import type { NextRequest } from "next/server";

import { productionDoneWorld } from "@/lib/done/world";

import { doneAcknowledgeHandler, doneReadHandler } from "./handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const read = doneReadHandler({ world: productionDoneWorld, now: Date.now, deferProjection: true });
const acknowledge = doneAcknowledgeHandler({ now: Date.now });

/** A row is projected once for the installation; each caller reads their own copy of it. */
async function answered(request: NextRequest, response: Response): Promise<Response> {
  const records = workspaceRecords(request);
  return restricted(records) ? readableDoneAnswer(records, response) : response;
}

async function workspaceGET(request: NextRequest): Promise<Response> {
  return answered(request, await read());
}

async function workspacePOST(request: NextRequest): Promise<Response> {
  return answered(request, await acknowledge(request));
}

export const GET = workspaceRoute("/api/attention/done", workspaceGET, true);

export const POST = workspaceRoute("/api/attention/done", workspacePOST);
