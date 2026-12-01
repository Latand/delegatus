import type { NextRequest } from "next/server";
import { secretRequestsReadPOST } from "@/lib/secretRequests/agentHttp";
import { workspaceRoute } from "@/lib/team/workspaceRoute";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function workspacePOST(request: NextRequest) { return secretRequestsReadPOST(request); }

export const POST = workspaceRoute("/api/secret-requests/read", workspacePOST);
