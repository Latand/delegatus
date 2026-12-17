import type { NextRequest } from "next/server";

import { authorizeGet, authorizePost } from "@/lib/oauth/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The consent page over the member's session (`llv_member`): GET shows it, POST answers it. */
export function GET(request: NextRequest): Promise<Response> {
  return authorizeGet(request);
}

export function POST(request: NextRequest): Promise<Response> {
  return authorizePost(request);
}
