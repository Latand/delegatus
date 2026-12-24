import type { NextRequest } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const { workQueueGet } = await import("@/lib/workQueue/http");
  return workQueueGet(request);
}

export async function POST(request: NextRequest) {
  const { workQueuePost } = await import("@/lib/workQueue/http");
  return workQueuePost(request);
}
