import type { NextRequest } from "next/server";

import { postAgent } from "@/lib/selfUpdate/routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(request: NextRequest) {
  return postAgent(request);
}
