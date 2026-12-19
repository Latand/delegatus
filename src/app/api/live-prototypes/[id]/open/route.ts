import type { NextRequest } from "next/server";
import { openLive } from "@/lib/livePrototype/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  return openLive(request, (await context.params).id);
}

export const POST = GET;
