import { workspaceRoute } from "@/lib/team/workspaceRoute";
import type { NextRequest } from "next/server";
import { publishLivePOST } from "@/lib/livePrototype/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function workspacePOST(request: NextRequest) { return publishLivePOST(request); }

export const POST = workspaceRoute("/api/live-prototypes", workspacePOST);
