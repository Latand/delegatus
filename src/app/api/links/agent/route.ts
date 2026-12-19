import type { NextRequest } from "next/server";

import { agentLinksPOST } from "@/lib/links/agentLinksHttp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export function POST(req: NextRequest) { return agentLinksPOST(req); }
