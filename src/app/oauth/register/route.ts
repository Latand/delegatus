import { oauthPreflight } from "@/lib/oauth/config";
import { registerEndpoint } from "@/lib/oauth/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Dynamic client registration (RFC 7591). */
export function POST(request: Request): Promise<Response> {
  return registerEndpoint(request);
}

export function OPTIONS(): Response {
  return oauthPreflight();
}
