import { oauthPreflight } from "@/lib/oauth/config";
import { protectedResourceMetadata } from "@/lib/oauth/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** RFC 9728 metadata of the observer MCP endpoint. */
export function GET(request: Request): Response {
  return protectedResourceMetadata(request);
}

export function OPTIONS(): Response {
  return oauthPreflight();
}
