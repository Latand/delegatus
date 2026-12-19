import { oauthPreflight } from "@/lib/oauth/config";
import { revokeEndpoint } from "@/lib/oauth/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Token revocation (RFC 7009). */
export function POST(request: Request): Promise<Response> {
  return revokeEndpoint(request);
}

export function OPTIONS(): Response {
  return oauthPreflight();
}
