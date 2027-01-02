import crypto from "node:crypto";
import { NextRequest } from "next/server";

import { MEMBER_COOKIE } from "@/lib/team/sessions";

import { authorizeGet, authorizePost, registerEndpoint, tokenEndpoint } from "./server";

/* One full OAuth connection through the real handlers, for suites that need
   an access token rather than the flow itself (the flow is `oauth.test.ts`). */

export const FIXTURE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";

export async function connectThroughOAuth(origin: string, sessionCookie: string, clientName = "Claude", scope = "delegatus.read offline_access"): Promise<{ clientId: string; access: string; refresh: string; scope: string; consentPage: string }> {
  const host = new URL(origin).host;
  const at = (pathname: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) =>
    new NextRequest(`${origin}${pathname}`, { method: init.method ?? "GET", headers: { host, cookie: `${MEMBER_COOKIE}=${sessionCookie}`, ...init.headers }, body: init.body });
  const registered = await registerEndpoint(at("/oauth/register", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: clientName, redirect_uris: [FIXTURE_CALLBACK] }) }));
  const clientId = (await registered.json() as { client_id: string }).client_id;
  const verifier = crypto.randomBytes(48).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const query = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: FIXTURE_CALLBACK, code_challenge: challenge,
    code_challenge_method: "S256", scope, resource: `${origin}/api/observer/mcp` });
  const page = await (await authorizeGet(at(`/oauth/authorize?${query}`))).text();
  const consent = /name="consent" value="([^"]+)"/.exec(page)?.[1];
  if (!consent) throw new Error("the consent page carried no consent field");
  const answer = await authorizePost(at("/oauth/authorize", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin },
    body: new URLSearchParams({ ...Object.fromEntries(query), consent, decision: "allow" }).toString() }));
  const code = new URL(answer.headers.get("location")!).searchParams.get("code");
  if (!code) throw new Error(`consent answered ${answer.status} without a code`);
  const token = await tokenEndpoint(at("/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: FIXTURE_CALLBACK }).toString() }));
  const body = await token.json() as { access_token: string; refresh_token: string; scope: string };
  return { clientId, access: body.access_token, refresh: body.refresh_token, scope: body.scope, consentPage: page };
}
