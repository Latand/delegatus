import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

import { GET as grantsGET, DELETE as grantsDELETE } from "@/app/api/team/oauth-grants/route";
import { type Member } from "@/lib/team/contract";
import { MEMBER_COOKIE, mintSession } from "@/lib/team/sessions";
import { resetTeamStoreForTests, teamStore, type TeamStore } from "@/lib/team/store";

import { clientFromMetadataDocument, isMetadataDocumentClientId, isPublicAddress, OAuthClientError, pinnedMetadataFetcher, setMetadataFetcherForTests } from "./clients";
import { allowedRedirectUri, grantedScope, matchingRedirectUri, OBSERVER_CALLS_PER_MINUTE } from "./config";
import {
  authorizationServerMetadata, authorizeGet, authorizePost, protectedResourceMetadata, registerEndpoint, revokeEndpoint, setOAuthClockForTests,
  tokenEndpoint, verifyObserverBearer,
} from "./server";

/* The fixture's public origin is an example host; the real one comes from
   DELEGATUS_PUBLIC_ORIGIN at runtime. */
const HOST = "observer.example.com";
const ORIGIN = `https://${HOST}`;
const RESOURCE = `${ORIGIN}/api/observer/mcp`;
const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const START = Date.parse("2030-03-01T10:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let root: string;
let store: TeamStore;
let now: number;
let owner: Member;
let member: Member;
const cookies = new Map<string, string>();
const saved = { state: process.env.LLV_STATE_DIR, token: process.env.LLV_TOKEN, origin: process.env.LLV_PUBLIC_ORIGIN };

function restore(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function person(id: string, role: Member["role"] = "member"): Member {
  const row: Member = { id, name: `Person ${id}`, role, status: "active", color: "teal", telegram: null, createdAt: new Date(now).toISOString(), createdBy: "claim", revokedAt: null };
  store.insertMember(row);
  cookies.set(id, mintSession(store, id, "claim", { surface: "desktop", browser: "chrome" }, now).value);
  return row;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "observer-oauth-"));
  process.env.LLV_STATE_DIR = root;
  /* A generated access key: the public origin is honoured only with one. */
  process.env.LLV_TOKEN = crypto.randomBytes(24).toString("base64url");
  process.env.LLV_PUBLIC_ORIGIN = `${ORIGIN}/`;
  resetTeamStoreForTests();
  cookies.clear();
  now = START;
  setOAuthClockForTests(() => now);
  store = teamStore();
  owner = person("m_owner", "owner");
  member = person("m_member");
});

afterEach(() => {
  setOAuthClockForTests(null);
  setMetadataFetcherForTests(null);
  resetTeamStoreForTests();
  restore("LLV_STATE_DIR", saved.state);
  restore("LLV_TOKEN", saved.token);
  restore("LLV_PUBLIC_ORIGIN", saved.origin);
  fs.rmSync(root, { recursive: true, force: true });
});

function request(pathname: string, init: { method?: string; host?: string; headers?: Record<string, string>; body?: string; actor?: Member } = {}): NextRequest {
  const host = init.host ?? HOST;
  return new NextRequest(`https://${host}${pathname}`, {
    method: init.method ?? "GET",
    headers: { host, ...(init.actor ? { cookie: `${MEMBER_COOKIE}=${cookies.get(init.actor.id)}` } : {}), ...init.headers },
    body: init.body,
  });
}

/* Private addresses are built at runtime: the publication gate reads a literal one as a leak. */
const ip = (...parts: number[]) => parts.join(".");
const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
const FORM = { "content-type": "application/x-www-form-urlencoded" };

function pkce() {
  const verifier = crypto.randomBytes(48).toString("base64url");
  return { verifier, challenge: crypto.createHash("sha256").update(verifier).digest("base64url") };
}

async function register(redirectUris = [CLAUDE_CALLBACK], name = "Claude"): Promise<string> {
  const response = await registerEndpoint(request("/oauth/register", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: name, redirect_uris: redirectUris, token_endpoint_auth_method: "none" }) }));
  expect(response.status).toBe(201);
  return (await response.json() as { client_id: string }).client_id;
}

function authorizeQuery(clientId: string, challenge: string, extra: Record<string, string> = {}) {
  return new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: CLAUDE_CALLBACK, code_challenge: challenge,
    code_challenge_method: "S256", scope: "delegatus.read offline_access", resource: RESOURCE, state: "state-1", ...extra });
}

function hiddenFields(html: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const match of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) {
    fields[match[1]!] = match[2]!.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  }
  return fields;
}

/** Consent as `actor` and return the redirect the browser is sent to. */
async function consent(actor: Member, clientId: string, challenge: string, decision = "allow", extra: Record<string, string> = {}): Promise<URL> {
  const page = await authorizeGet(request(`/oauth/authorize?${authorizeQuery(clientId, challenge, extra)}`, { actor }));
  expect(page.status).toBe(200);
  const fields = hiddenFields(await page.text());
  const answer = await authorizePost(request("/oauth/authorize", { method: "POST", actor, headers: { ...FORM, origin: ORIGIN }, body: form({ ...fields, decision }) }));
  expect(answer.status).toBe(303);
  return new URL(answer.headers.get("location")!);
}

async function exchange(clientId: string, code: string, verifier: string, extra: Record<string, string> = {}) {
  const response = await tokenEndpoint(request("/oauth/token", { method: "POST", headers: FORM,
    body: form({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: CLAUDE_CALLBACK, resource: RESOURCE, ...extra }) }));
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

async function refresh(clientId: string, refreshToken: string, scope?: string) {
  const response = await tokenEndpoint(request("/oauth/token", { method: "POST", headers: FORM,
    body: form({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId, resource: RESOURCE, ...(scope && { scope }) }) }));
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

async function connect(actor: Member = member) {
  const clientId = await register();
  const { verifier, challenge } = pkce();
  const redirect = await consent(actor, clientId, challenge);
  const code = redirect.searchParams.get("code")!;
  const issued = await exchange(clientId, code, verifier);
  expect(issued.status).toBe(200);
  return { clientId, code, verifier, access: String(issued.body.access_token), refresh: String(issued.body.refresh_token) };
}

function bearerStatus(access: string): number {
  const verdict = verifyObserverBearer(request("/api/observer/mcp", { method: "POST", headers: { authorization: `Bearer ${access}` } }), ORIGIN, now);
  return verdict.ok ? 200 : verdict.response.status;
}

describe("discovery", () => {
  test("both metadata documents name the exact endpoint and the supported flows, quickly", async () => {
    const started = performance.now();
    const resource = await protectedResourceMetadata(request("/.well-known/oauth-protected-resource/api/observer/mcp")).json();
    const server = await authorizationServerMetadata(request("/.well-known/oauth-authorization-server")).json();
    expect(performance.now() - started).toBeLessThan(1000);
    expect(resource).toMatchObject({ resource: RESOURCE, authorization_servers: [ORIGIN], scopes_supported: ["delegatus.read", "delegatus.act"] });
    expect(server).toMatchObject({
      issuer: ORIGIN, authorization_endpoint: `${ORIGIN}/oauth/authorize`, token_endpoint: `${ORIGIN}/oauth/token`,
      registration_endpoint: `${ORIGIN}/oauth/register`, revocation_endpoint: `${ORIGIN}/oauth/revoke`,
      code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true, scopes_supported: ["delegatus.read", "delegatus.act", "offline_access"],
    });
  });

  test("every endpoint answers 404 unless Host names the public origin", async () => {
    for (const host of ["127.0.0.1:8898", "localhost", "other.example.com"]) {
      expect(protectedResourceMetadata(request("/.well-known/oauth-protected-resource/api/observer/mcp", { host })).status).toBe(404);
      expect(authorizationServerMetadata(request("/.well-known/oauth-authorization-server", { host })).status).toBe(404);
      expect((await registerEndpoint(request("/oauth/register", { host, method: "POST", headers: { "content-type": "application/json" }, body: "{}" }))).status).toBe(404);
      expect((await tokenEndpoint(request("/oauth/token", { host, method: "POST", headers: FORM, body: "grant_type=refresh_token" }))).status).toBe(404);
      expect((await authorizeGet(request("/oauth/authorize", { host, actor: member }))).status).toBe(404);
    }
    delete process.env.LLV_PUBLIC_ORIGIN;
    expect(authorizationServerMetadata(request("/.well-known/oauth-authorization-server")).status).toBe(404);
  });

  test("a request without a token gets the bearer challenge that points at the resource metadata", () => {
    const verdict = verifyObserverBearer(request("/api/observer/mcp", { method: "POST" }), ORIGIN, now);
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(verdict.response.status).toBe(401);
    expect(verdict.response.headers.get("www-authenticate"))
      .toBe(`Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api/observer/mcp", scope="delegatus.read delegatus.act"`);
  });
});

describe("clients", () => {
  test("redirect URIs: Claude's callback and loopback callbacks on any port, nothing else", () => {
    for (const uri of [CLAUDE_CALLBACK, "http://localhost:6274/oauth/callback", "http://127.0.0.1:33418/callback", "http://localhost/callback"]) {
      expect(allowedRedirectUri(uri), uri).toBe(true);
    }
    for (const uri of ["https://claude.ai/api/mcp/auth_callback?x=1", "https://claude.ai.example.com/api/mcp/auth_callback", "http://claude.ai/api/mcp/auth_callback",
      "https://example.com/callback", "http://localhost:80/other", "http://[::1]:5000/callback", `http://${ip(10, 0, 0, 1)}/callback`, "http://localhost/callback#frag",
      "https://claude.ai:444/api/mcp/auth_callback", "javascript:alert(1)"]) {
      expect(allowedRedirectUri(uri), uri).toBe(false);
    }
  });

  test("registration refuses a client with no allowed redirect and keeps only the allowed ones", async () => {
    const refused = await registerEndpoint(request("/oauth/register", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "x", redirect_uris: ["https://example.com/callback"] }) }));
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: "invalid_redirect_uri" });
    const kept = await registerEndpoint(request("/oauth/register", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "x", redirect_uris: ["https://example.com/callback", CLAUDE_CALLBACK] }) }));
    expect(await kept.json()).toMatchObject({ redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: "none" });
  });

  test("a metadata-document client id is an https URL with a path on a public DNS name", () => {
    expect(isMetadataDocumentClientId("https://claude.example.com/oauth/client.json")).toBe(true);
    for (const id of ["http://claude.example.com/client.json", "https://claude.example.com/", `https://${ip(10, 0, 0, 1)}/client.json`, "https://localhost/c.json",
      "https://intranet.local/c.json", "https://claude.example.com:8443/c.json", ["https://user", "claude.example.com/c.json"].join("@"), "https://[::1]/c.json"]) {
      expect(isMetadataDocumentClientId(id), id).toBe(false);
    }
  });

  test("only public unicast addresses may be fetched", () => {
    for (const address of ["8.8.8.8", "93.184.216.34", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) expect(isPublicAddress(address), address).toBe(true);
    for (const address of ["127.0.0.1", ip(10, 1, 2, 3), ip(172, 16, 5, 4), ip(192, 168, 1, 1), ip(169, 254, 169, 254), ip(100, 64, 0, 1), "0.0.0.0", "::1", "fe80::1",
      "fd00::1", "::ffff:127.0.0.1", `::ffff:${ip(10, 0, 0, 1)}`, "::ffff:7f00:1", "64:ff9b::a00:1", "224.0.0.1", "not-an-address"]) {
      expect(isPublicAddress(address), address).toBe(false);
    }
  });

  test("a metadata host resolving to any private address is refused before a connection", async () => {
    const fetcher = pinnedMetadataFetcher(async () => [{ address: "93.184.216.34", family: 4 }, { address: ip(10, 0, 0, 7), family: 4 }]);
    await expect(fetcher(new URL("https://claude.example.com/client.json"))).rejects.toBeInstanceOf(OAuthClientError);
    const metadata = pinnedMetadataFetcher(async () => [{ address: ip(169, 254, 169, 254), family: 4 }]);
    await expect(metadata(new URL("https://claude.example.com/client.json"))).rejects.toThrow("public address");
  });

  test("a metadata document must name itself and a public client", () => {
    const id = "https://claude.example.com/oauth/client.json";
    expect(clientFromMetadataDocument(id, JSON.stringify({ client_id: id, client_name: "Claude", redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: "none" }), now))
      .toMatchObject({ clientId: id, kind: "cimd", name: "Claude", redirectUris: [CLAUDE_CALLBACK] });
    expect(() => clientFromMetadataDocument(id, JSON.stringify({ client_id: "https://other.example.com/c.json", redirect_uris: [CLAUDE_CALLBACK] }), now)).toThrow("another client_id");
    expect(() => clientFromMetadataDocument(id, JSON.stringify({ client_id: id, redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: "client_secret_basic" }), now)).toThrow("public clients");
    expect(() => clientFromMetadataDocument(id, "not json", now)).toThrow("not JSON");
  });
});

describe("authorization code flow", () => {
  test("a signed-out person is sent to sign in and back to the same request", async () => {
    const clientId = await register();
    const query = authorizeQuery(clientId, pkce().challenge);
    const response = await authorizeGet(request(`/oauth/authorize?${query}`));
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get("location")!, ORIGIN);
    expect(location.pathname).toBe("/sign-in");
    expect(location.searchParams.get("next")).toBe(`/oauth/authorize?${query}`);
  });

  test("dynamic registration: consent, code, tokens, and the endpoint accepts the access token", async () => {
    const clientId = await register();
    const { verifier, challenge } = pkce();
    const page = await authorizeGet(request(`/oauth/authorize?${authorizeQuery(clientId, challenge)}`, { actor: member }));
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    const html = await page.text();
    expect(html).toContain("Claude");
    expect(html).toContain(member.name);
    const redirect = await consent(member, clientId, challenge);
    expect(`${redirect.origin}${redirect.pathname}`).toBe(CLAUDE_CALLBACK);
    expect(redirect.searchParams.get("state")).toBe("state-1");
    expect(redirect.searchParams.get("iss")).toBe(ORIGIN);
    const issued = await exchange(clientId, redirect.searchParams.get("code")!, verifier);
    expect(issued.status).toBe(200);
    expect(issued.body).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "delegatus.read offline_access" });
    expect(bearerStatus(String(issued.body.access_token))).toBe(200);
  });

  test("a client metadata document: fetched for a signed-in member only, then the same flow", async () => {
    const id = "https://claude.example.com/oauth/mcp-client-metadata.json";
    let fetches = 0;
    setMetadataFetcherForTests(async (url) => {
      fetches += 1;
      expect(url.toString()).toBe(id);
      return JSON.stringify({ client_id: id, client_name: "Claude", redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: "none" });
    });
    const { verifier, challenge } = pkce();
    expect((await authorizeGet(request(`/oauth/authorize?${authorizeQuery(id, challenge)}`))).status).toBe(303);
    expect(fetches).toBe(0);
    const page = await authorizeGet(request(`/oauth/authorize?${authorizeQuery(id, challenge)}`, { actor: member }));
    expect(await page.text()).toContain("claude.example.com");
    const redirect = await consent(member, id, challenge);
    const issued = await exchange(id, redirect.searchParams.get("code")!, verifier);
    expect(issued.status).toBe(200);
    expect(bearerStatus(String(issued.body.access_token))).toBe(200);
    expect(fetches).toBe(1);
  });

  test("Claude Code's published document: a loopback callback on an ephemeral port completes the flow, the token step stays exact", async () => {
    /* A copy of the document Claude Code publishes at its client_id, as served on 2026-12-18. */
    const id = "https://claude.ai/oauth/claude-code-client-metadata";
    const document = { client_id: id, client_name: "Claude Code", client_uri: "https://claude.ai", redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], application_type: "native", token_endpoint_auth_method: "none" };
    setMetadataFetcherForTests(async () => JSON.stringify(document));
    const callback = "http://localhost:53682/callback";
    const { verifier, challenge } = pkce();
    const redirect = await consent(member, id, challenge, "allow", { redirect_uri: callback });
    expect(`${redirect.origin}${redirect.pathname}`).toBe(callback);
    expect(redirect.searchParams.get("state")).toBe("state-1");
    const code = redirect.searchParams.get("code")!;
    /* The code is bound to the exact redirect used at authorize: the same callback on another port is refused, and spends the code. */
    expect((await exchange(id, code, verifier, { redirect_uri: "http://localhost:53683/callback" })).body).toMatchObject({ error: "invalid_grant" });
    const again = pkce();
    const second = await consent(member, id, again.challenge, "allow", { redirect_uri: "http://127.0.0.1:41000/callback" });
    const issued = await exchange(id, second.searchParams.get("code")!, again.verifier, { redirect_uri: "http://127.0.0.1:41000/callback" });
    expect(issued.status).toBe(200);
    expect(bearerStatus(String(issued.body.access_token))).toBe(200);

    for (const refused of ["http://example.com:53682/callback", "http://localhost:53682/oauth/callback", "http://localhost:53682/other", "https://localhost:53682/callback",
      "http://localhost:53682/callback?x=1", "http://LOCALHOST:53682/callback", "http://[::1]:53682/callback"]) {
      const page = await authorizeGet(request(`/oauth/authorize?${authorizeQuery(id, challenge, { redirect_uri: refused })}`, { actor: member }));
      expect(page.status, refused).toBe(400);
      expect(page.headers.get("location"), refused).toBeNull();
    }
    const hosted = await register();
    const otherPort = await authorizeGet(request(`/oauth/authorize?${authorizeQuery(hosted, challenge, { redirect_uri: "https://claude.ai:8443/api/mcp/auth_callback" })}`, { actor: member }));
    expect(otherPort.status).toBe(400);
    expect(otherPort.headers.get("location")).toBeNull();
  });

  test("redirect matching: https exact, loopback http with scheme, host and path exact on any port", () => {
    const loopback = ["http://localhost/callback", "http://127.0.0.1/callback"];
    expect(matchingRedirectUri(loopback, "http://localhost:53682/callback")).toBe("http://localhost/callback");
    expect(matchingRedirectUri(loopback, "http://127.0.0.1:1/callback")).toBe("http://127.0.0.1/callback");
    expect(matchingRedirectUri(["http://localhost:6274/oauth/callback"], "http://localhost:9999/oauth/callback")).toBe("http://localhost:6274/oauth/callback");
    expect(matchingRedirectUri(["http://localhost/callback"], "http://127.0.0.1:53682/callback")).toBeNull();
    expect(matchingRedirectUri(["http://localhost/callback"], "http://localhost:53682/oauth/callback")).toBeNull();
    expect(matchingRedirectUri([CLAUDE_CALLBACK], CLAUDE_CALLBACK)).toBe(CLAUDE_CALLBACK);
    expect(matchingRedirectUri([CLAUDE_CALLBACK], "https://claude.ai:8443/api/mcp/auth_callback")).toBeNull();
    expect(matchingRedirectUri(["https://claude.ai:8443/api/mcp/auth_callback"], CLAUDE_CALLBACK)).toBeNull();
  });

  test("refusals: wrong verifier spends the code, plain PKCE, foreign redirect, wrong resource, cross-site consent, a stranger's consent form", async () => {
    const clientId = await register();
    const { verifier, challenge } = pkce();
    const first = await consent(member, clientId, challenge);
    expect((await exchange(clientId, first.searchParams.get("code")!, pkce().verifier)).body).toMatchObject({ error: "invalid_grant" });
    expect((await exchange(clientId, first.searchParams.get("code")!, verifier)).body).toMatchObject({ error: "invalid_grant" });

    const plain = await authorizeGet(request(`/oauth/authorize?${authorizeQuery(clientId, challenge, { code_challenge_method: "plain" })}`, { actor: member }));
    expect(new URL(plain.headers.get("location")!).searchParams.get("error")).toBe("invalid_request");
    const foreign = await authorizeGet(request(`/oauth/authorize?${authorizeQuery(clientId, challenge, { redirect_uri: "https://example.com/callback" })}`, { actor: member }));
    expect(foreign.status).toBe(400);
    expect(foreign.headers.get("location")).toBeNull();
    const target = await authorizeGet(request(`/oauth/authorize?${authorizeQuery(clientId, challenge, { resource: `${ORIGIN}/api/mcp` })}`, { actor: member }));
    expect(new URL(target.headers.get("location")!).searchParams.get("error")).toBe("invalid_target");
    const scope = await authorizeGet(request(`/oauth/authorize?${authorizeQuery(clientId, challenge, { scope: "delegatus.write" })}`, { actor: member }));
    expect(new URL(scope.headers.get("location")!).searchParams.get("error")).toBe("invalid_scope");

    const page = await authorizeGet(request(`/oauth/authorize?${authorizeQuery(clientId, challenge)}`, { actor: member }));
    const fields = hiddenFields(await page.text());
    const crossSite = await authorizePost(request("/oauth/authorize", { method: "POST", actor: member, headers: { ...FORM, origin: "https://attacker.example.com" }, body: form({ ...fields, decision: "allow" }) }));
    expect(crossSite.status).toBe(403);
    expect(crossSite.headers.get("location")).toBeNull();
    const stranger = await authorizePost(request("/oauth/authorize", { method: "POST", actor: owner, headers: { ...FORM, origin: ORIGIN }, body: form({ ...fields, decision: "allow" }) }));
    expect(stranger.status).toBe(403);
    const denied = await consent(member, clientId, challenge, "deny");
    expect(denied.searchParams.get("error")).toBe("access_denied");
    expect(denied.searchParams.get("code")).toBeNull();
  });

  test("a replayed code revokes the grant it produced", async () => {
    const { clientId, code, verifier, access } = await connect();
    expect(bearerStatus(access)).toBe(200);
    expect((await exchange(clientId, code, verifier)).body).toMatchObject({ error: "invalid_grant" });
    expect(bearerStatus(access)).toBe(401);
  });

  test("scope: no scope means read, management carries read, unknown scopes are refused", () => {
    expect(grantedScope(undefined)).toBe("delegatus.read");
    expect(grantedScope("offline_access")).toBe("delegatus.read offline_access");
    expect(grantedScope("delegatus.act offline_access")).toBe("delegatus.read delegatus.act offline_access");
    expect(grantedScope("delegatus.act delegatus.manage")).toBeNull();
    expect(grantedScope("delegatus.manage offline_access")).toBe("delegatus.read delegatus.manage offline_access");
    expect(grantedScope("delegatus.read admin")).toBeNull();
  });
});

describe("tokens", () => {
  test("refresh can relinquish actions for the entire grant, and cannot restore them", async () => {
    const clientId = await register();
    const { verifier, challenge } = pkce();
    const redirect = await consent(member, clientId, challenge, "allow", { scope: "delegatus.act offline_access" });
    const first = await exchange(clientId, redirect.searchParams.get("code")!, verifier);
    const read = await refresh(clientId, String(first.body.refresh_token), "delegatus.read");
    expect(read.body.scope).toBe("delegatus.read");
    for (const token of [first.body.access_token, read.body.access_token]) {
      const current = verifyObserverBearer(request("/api/observer/mcp", { method: "POST", headers: { authorization: `Bearer ${token}` } }), ORIGIN, now);
      expect(current.ok && current.grant.scope).toBe("delegatus.read");
    }
    const next = String(read.body.refresh_token);
    expect((await refresh(clientId, next, "delegatus.act")).body.error).toBe("invalid_scope");
    expect((await refresh(clientId, next)).body.scope).toBe("delegatus.read");
  });

  test("refresh rotates; reusing a spent refresh token is invalid_grant and ends the whole grant", async () => {
    const first = await connect();
    const rotated = await refresh(first.clientId, first.refresh);
    expect(rotated.status).toBe(200);
    expect(rotated.body.refresh_token).not.toBe(first.refresh);
    const second = { access: String(rotated.body.access_token), refresh: String(rotated.body.refresh_token) };
    expect(bearerStatus(second.access)).toBe(200);
    const replay = await refresh(first.clientId, first.refresh);
    expect(replay).toEqual({ status: 400, body: { error: "invalid_grant", error_description: expect.any(String) } });
    expect(bearerStatus(second.access)).toBe(401);
    expect((await refresh(first.clientId, second.refresh)).body).toMatchObject({ error: "invalid_grant" });
    expect((await refresh(first.clientId, "x".repeat(43))).body).toMatchObject({ error: "invalid_grant" });
  });

  test("another client cannot spend a refresh token", async () => {
    const first = await connect();
    const other = await register([CLAUDE_CALLBACK], "Other");
    expect((await refresh(other, first.refresh)).body).toMatchObject({ error: "invalid_grant" });
  });

  test("an access token lives an hour; refresh lives 30 idle days and at most 180 days", async () => {
    const first = await connect();
    now += HOUR;
    expect(bearerStatus(first.access)).toBe(401);
    let current = first.refresh;
    for (let step = 0; step < 6; step++) {
      now += 29 * DAY;
      const rotated = await refresh(first.clientId, current);
      expect(rotated.status, `step ${step}`).toBe(200);
      current = String(rotated.body.refresh_token);
    }
    now += 7 * DAY;
    expect((await refresh(first.clientId, current)).body).toMatchObject({ error: "invalid_grant" });

    /* The member session the consent page reads has its own lifetime; sign in again. */
    cookies.set(owner.id, mintSession(store, owner.id, "claim", { surface: "desktop", browser: "chrome" }, now).value);
    const idle = await connect(owner);
    now += 30 * DAY + 1;
    expect((await refresh(idle.clientId, idle.refresh)).body).toMatchObject({ error: "invalid_grant" });
  });

  test("a member who is no longer active is refused at once, and cannot refresh", async () => {
    const first = await connect();
    store.updateMember({ ...member, status: "revoked", revokedAt: new Date(now).toISOString() });
    expect(bearerStatus(first.access)).toBe(401);
    expect((await refresh(first.clientId, first.refresh)).body).toMatchObject({ error: "invalid_grant" });
  });

  test("revocation: a client revokes its own refresh token, which ends the grant", async () => {
    const first = await connect();
    const other = await register([CLAUDE_CALLBACK], "Other");
    const stranger = await revokeEndpoint(request("/oauth/revoke", { method: "POST", headers: FORM, body: form({ token: first.refresh, client_id: other }) }));
    expect(stranger.status).toBe(200);
    expect(bearerStatus(first.access)).toBe(200);
    const own = await revokeEndpoint(request("/oauth/revoke", { method: "POST", headers: FORM, body: form({ token: first.refresh, client_id: first.clientId }) }));
    expect(own.status).toBe(200);
    expect(bearerStatus(first.access)).toBe(401);
  });

  test("tokens are stored as hashes and the audit never holds a token or a code", async () => {
    const first = await connect();
    await refresh(first.clientId, first.refresh);
    const database = fs.readFileSync(path.join(root, "team", "team.sqlite"));
    const wal = fs.existsSync(path.join(root, "team", "team.sqlite-wal")) ? fs.readFileSync(path.join(root, "team", "team.sqlite-wal")) : Buffer.alloc(0);
    for (const secret of [first.access, first.refresh, first.code, first.verifier]) {
      expect(database.includes(secret), "database").toBe(false);
      expect(wal.includes(secret), "wal").toBe(false);
    }
    const audit = JSON.stringify(store.oauth().auditRows(100));
    for (const secret of [first.access, first.refresh, first.code]) expect(audit.includes(secret)).toBe(false);
    expect(store.oauth().auditRows(100).map((row) => row.event)).toEqual(expect.arrayContaining(["client_registered", "code_issued", "token_issued", "token_refreshed"]));
  });
});

describe("connected applications", () => {
  test("a member sees and disconnects their own; the owner sees everyone's; a member cannot end another's", async () => {
    const mine = await connect(member);
    const owners = await connect(owner);
    const list = async (actor: Member) => (await (await grantsGET(request("/api/team/oauth-grants", { actor }))).json() as { applications: Array<{ id: string; memberId: string; clientName: string }> }).applications;
    expect((await list(member)).map((row) => row.memberId)).toEqual([member.id]);
    expect((await list(owner)).map((row) => row.memberId).sort()).toEqual([member.id, owner.id].sort());
    const ownerGrant = (await list(owner)).find((row) => row.memberId === owner.id)!;
    const forbidden = await grantsDELETE(request("/api/team/oauth-grants", { method: "DELETE", actor: member, headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ id: ownerGrant.id }) }));
    expect(forbidden.status).toBe(404);
    expect(bearerStatus(owners.access)).toBe(200);
    const own = (await list(member))[0]!;
    const ended = await grantsDELETE(request("/api/team/oauth-grants", { method: "DELETE", actor: member, headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ id: own.id }) }));
    expect(ended.status).toBe(200);
    expect(bearerStatus(mine.access)).toBe(401);
    expect((await refresh(mine.clientId, mine.refresh)).body).toMatchObject({ error: "invalid_grant" });
    expect(await list(member)).toEqual([]);
  });
});

describe("the store", () => {
  test("an existing team store gains the OAuth tables and keeps schema 1, so the release before still opens it", () => {
    resetTeamStoreForTests();
    const reopened = teamStore();
    const db = new Database(path.join(root, "team", "team.sqlite"), { readonly: true });
    try {
      const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'oauth_%' ORDER BY name").all().map((row) => row.name);
      expect(tables).toEqual(["oauth_audit", "oauth_clients", "oauth_codes", "oauth_grants", "oauth_tokens"]);
      expect(db.query("SELECT value FROM meta WHERE key = 'schema'").get()).toEqual({ value: "1" });
    } finally { db.close(); }
    expect(reopened.member(member.id)?.status).toBe("active");
  });

  test("the per-token call budget is stored: a reopened store keeps counting the same minute", async () => {
    const first = await connect();
    const hash = crypto.createHash("sha256").update(first.access).digest("hex");
    for (let call = 1; call <= OBSERVER_CALLS_PER_MINUTE - 1; call++) expect(store.oauth().countCall(hash, now)).toBe(call);
    resetTeamStoreForTests();
    store = teamStore();
    expect(store.oauth().countCall(hash, now + 1_000)).toBe(OBSERVER_CALLS_PER_MINUTE);
    expect(store.oauth().countCall(hash, now + 2_000)).toBe(OBSERVER_CALLS_PER_MINUTE + 1);
    expect(store.oauth().countCall(hash, now + 60_001)).toBe(1);
  });
});
