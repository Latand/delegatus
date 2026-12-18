import { oauthPreflight } from "@/lib/oauth/config";
import { tokenEndpoint } from "@/lib/oauth/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The token endpoint: authorization_code with PKCE, and refresh_token with rotation. */
export function POST(request: Request): Promise<Response> {
  return tokenEndpoint(request);
}

export function OPTIONS(): Response {
  return oauthPreflight();
}
