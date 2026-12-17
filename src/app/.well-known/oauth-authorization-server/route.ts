import { oauthPreflight } from "@/lib/oauth/config";
import { authorizationServerMetadata } from "@/lib/oauth/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** RFC 8414 metadata of the observer endpoint's authorization server. */
export function GET(request: Request): Response {
  return authorizationServerMetadata(request);
}

export function OPTIONS(): Response {
  return oauthPreflight();
}
