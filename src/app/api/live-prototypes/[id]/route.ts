import type { NextRequest } from "next/server";
import { liveGET } from "@/lib/livePrototype/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  return liveGET(request, (await context.params).id);
}
