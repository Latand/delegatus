import crypto from "node:crypto";

import type { NextRequest } from "next/server";

import { rejectCrossOrigin } from "@/lib/sameOrigin";
import type { Member } from "@/lib/team/contract";
import type { OAuthGrant, OAuthRecords, OAuthToken } from "@/lib/team/oauthStore";
import { randomToken, requestSession, sha256Hex, type LiveSession } from "@/lib/team/sessions";
import { existingTeamStore, type TeamStore } from "@/lib/team/store";

import { OAuthClientError, registerClient, resolveClient, storedClient } from "./clients";
import {
  ACCESS_TOKEN_MS, AUTHORIZATION_CODE_MS, GRANT_ABSOLUTE_MS, OAUTH_AUTHORIZE_PATH, OAUTH_REGISTER_PATH, OAUTH_REVOKE_PATH, OAUTH_TOKEN_PATH,
  ACT_SCOPE, MANAGE_SCOPE, OBSERVER_SCOPE, REFRESH_IDLE_MS, REQUESTED_SCOPE, SUPPORTED_SCOPES, grantedScope, scopeIncludes, matchingRedirectUri, oauthNotFound, oauthOrigin, observerResource, protectedResourceMetadataUrl,
  withOAuthCors,
} from "./config";
import { CONSENT_HEADERS, consentLocale, consentPage, errorPage, type ConsentLocale } from "./consentPage";

/*
 * The authorization server (docs/design/observer-mcp-oauth.md §2). Public
 * clients with PKCE (S256) only; opaque tokens stored as their sha256; the
 * principal is the member who consented, read again on every use.
 */

let clockForTests: (() => number) | null = null;
/** Test seam: the clock every OAuth decision reads. */
export function setOAuthClockForTests(clock: (() => number) | null): void {
  clockForTests = clock;
}
export function oauthNow(): number {
  return clockForTests ? clockForTests() : Date.now();
}

const NO_STORE = { "cache-control": "no-store", pragma: "no-cache" };
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
const FORM_MAX_BYTES = 16 * 1024;

function oauthStore(): TeamStore | null {
  try {
    const store = existingTeamStore();
    return store?.hasActiveOwner() ? store : null;
  } catch {
    return null;
  }
}

function jsonAnswer(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return withOAuthCors(Response.json(body, { status, headers: { ...NO_STORE, ...headers } }));
}

function oauthError(error: string, description: string, status = 400, headers: Record<string, string> = {}): Response {
  return jsonAnswer({ error, error_description: description }, status, headers);
}

function unavailable(): Response {
  return oauthError("temporarily_unavailable", "sign-in is not set up on this Delegatus, or its team store cannot be read", 503);
}

async function boundedText(request: Request): Promise<string | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > FORM_MAX_BYTES) return null;
  const text = await request.text();
  return Buffer.byteLength(text) > FORM_MAX_BYTES ? null : text;
}

async function formBody(request: Request): Promise<URLSearchParams | null> {
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded")) return null;
  const text = await boundedText(request);
  return text === null ? null : new URLSearchParams(text);
}

/* ---- discovery ----------------------------------------------------------- */

export function authorizationServerMetadata(request: Request): Response {
  const origin = oauthOrigin(request);
  if (!origin) return oauthNotFound();
  return withOAuthCors(Response.json({
    issuer: origin,
    authorization_endpoint: `${origin}${OAUTH_AUTHORIZE_PATH}`,
    token_endpoint: `${origin}${OAUTH_TOKEN_PATH}`,
    registration_endpoint: `${origin}${OAUTH_REGISTER_PATH}`,
    revocation_endpoint: `${origin}${OAUTH_REVOKE_PATH}`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    // Clients may request the whole advertised set. The older registry
    // grant remains available only by explicit request.
    scopes_supported: SUPPORTED_SCOPES.filter(scope => scope !== MANAGE_SCOPE),
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  }, { headers: { "cache-control": "public, max-age=300" } }));
}

export function protectedResourceMetadata(request: Request): Response {
  const origin = oauthOrigin(request);
  if (!origin) return oauthNotFound();
  return withOAuthCors(Response.json({
    resource: observerResource(origin),
    authorization_servers: [origin],
    scopes_supported: [OBSERVER_SCOPE, ACT_SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "Delegatus",
  }, { headers: { "cache-control": "public, max-age=300" } }));
}

/* ---- registration -------------------------------------------------------- */

export async function registerEndpoint(request: Request): Promise<Response> {
  if (!oauthOrigin(request)) return oauthNotFound();
  const store = oauthStore();
  if (!store) return unavailable();
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return oauthError("invalid_client_metadata", "send the client metadata as application/json");
  }
  const text = await boundedText(request);
  let body: unknown;
  try { body = text === null ? null : JSON.parse(text); } catch { body = null; }
  if (!body || typeof body !== "object" || Array.isArray(body)) return oauthError("invalid_client_metadata", "the body must be a JSON object");
  const now = oauthNow();
  try {
    const records = store.oauth();
    const registered = registerClient(records, body as Record<string, unknown>, now);
    records.audit("client_registered", now, { clientId: String(registered.client_id), detail: { name: registered.client_name } });
    return jsonAnswer(registered, 201);
  } catch (error) {
    if (error instanceof OAuthClientError) return oauthError(error.code === "invalid_client" ? "invalid_client_metadata" : error.code, error.message);
    throw error;
  }
}

/* ---- authorization ------------------------------------------------------- */

interface AuthorizationParams {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  resource: string;
  state: string | null;
}

type AuthorizationCheck =
  | { kind: "page"; status: number; message: string }
  | { kind: "redirect"; redirectUri: string; state: string | null; error: string; description: string }
  | { kind: "ok"; params: AuthorizationParams; clientName: string; clientHost: string | null };

function value(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  return values.length === 1 ? values[0]! : values.length ? "\u0000" : null;
}

async function checkAuthorization(records: OAuthRecords, params: URLSearchParams, origin: string, now: number): Promise<AuthorizationCheck> {
  const clientId = value(params, "client_id");
  let client;
  try { client = await resolveClient(records, clientId, now); }
  catch (error) {
    return { kind: "page", status: 400, message: error instanceof OAuthClientError ? error.message : "the client could not be identified" };
  }
  const redirectUri = value(params, "redirect_uri");
  if (!redirectUri || !matchingRedirectUri(client.redirectUris, redirectUri)) {
    return { kind: "page", status: 400, message: "redirect_uri is missing or is not one this client registered" };
  }
  const state = value(params, "state");
  const fail = (error: string, description: string): AuthorizationCheck => ({ kind: "redirect", redirectUri, state, error, description });
  if (state !== null && (state === "\u0000" || state.length > 1024)) return fail("invalid_request", "state is malformed");
  if (value(params, "response_type") !== "code") return fail("unsupported_response_type", "response_type must be code");
  const challenge = value(params, "code_challenge");
  if (!challenge || !CHALLENGE_PATTERN.test(challenge) || value(params, "code_challenge_method") !== "S256") {
    return fail("invalid_request", "PKCE with code_challenge_method S256 is required");
  }
  const scope = grantedScope(value(params, "scope"));
  if (!scope) return fail("invalid_scope", `the scopes offered are ${SUPPORTED_SCOPES.join(" and ")}`);
  const resource = value(params, "resource");
  const expected = observerResource(origin);
  if (resource !== null && resource !== expected) return fail("invalid_target", `resource must be ${expected}`);
  return { kind: "ok", params: { clientId: client.clientId, redirectUri, codeChallenge: challenge, scope, resource: expected, state },
    clientName: client.name, clientHost: client.kind === "cimd" ? new URL(client.clientId).host : null };
}

function redirectWith(redirectUri: string, origin: string, fields: Record<string, string | null>): Response {
  const target = new URL(redirectUri);
  for (const [name, entry] of Object.entries(fields)) if (entry !== null) target.searchParams.set(name, entry);
  target.searchParams.set("iss", origin);
  return new Response(null, { status: 303, headers: { location: target.toString(), ...NO_STORE, "referrer-policy": "no-referrer" } });
}

function htmlAnswer(body: string, status = 200): Response {
  return new Response(body, { status, headers: CONSENT_HEADERS });
}

function consentToken(session: LiveSession, params: AuthorizationParams): string {
  return sha256Hex(JSON.stringify(["delegatus-oauth-consent", session.session.id, params.clientId, params.redirectUri,
    params.codeChallenge, params.scope, params.resource, params.state]));
}

function tokensEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function signInRedirect(request: NextRequest): Response {
  const next = `${request.nextUrl.pathname}${request.nextUrl.search}`;
  const url = new URL("/sign-in", request.nextUrl.origin);
  url.searchParams.set("next", next);
  return new Response(null, { status: 303, headers: { location: `${url.pathname}${url.search}`, ...NO_STORE } });
}

export async function authorizeGet(request: NextRequest): Promise<Response> {
  const origin = oauthOrigin(request);
  if (!origin) return oauthNotFound();
  const locale = consentLocale(request.headers.get("accept-language"));
  const store = oauthStore();
  if (!store) return htmlAnswer(errorPage(locale, "Team sign-in is not set up on this Delegatus, so no one can approve a connection."), 503);
  const session = requestSession(request, oauthNow());
  /* Sign in first: the client metadata document is fetched only for a person
     who is signed in, never for whoever can reach the address. */
  if (!session) return signInRedirect(request);
  return await renderConsent(request, store, session, request.nextUrl.searchParams, origin, locale);
}

async function renderConsent(request: NextRequest, store: TeamStore, session: LiveSession, params: URLSearchParams, origin: string, locale: ConsentLocale): Promise<Response> {
  const check = await checkAuthorization(store.oauth(), params, origin, oauthNow());
  if (check.kind === "page") return htmlAnswer(errorPage(locale, check.message), check.status);
  if (check.kind === "redirect") return redirectWith(check.redirectUri, origin, { error: check.error, error_description: check.description, state: check.state });
  const { params: checked } = check;
  const fields: Record<string, string> = {
    client_id: checked.clientId, redirect_uri: checked.redirectUri, response_type: "code", code_challenge: checked.codeChallenge,
    code_challenge_method: "S256", scope: checked.scope, resource: checked.resource, consent: consentToken(session, checked),
    ...(checked.state !== null ? { state: checked.state } : {}),
  };
  const redirect = new URL(checked.redirectUri);
  return htmlAnswer(consentPage({ locale, clientName: check.clientName, clientHost: check.clientHost, redirectTarget: `${redirect.protocol}//${redirect.host}`,
    memberName: session.member.name, owner: session.member.role === "owner", manage: scopeIncludes(checked.scope, MANAGE_SCOPE),
    act: scopeIncludes(checked.scope, ACT_SCOPE), fields }));
}

export async function authorizePost(request: NextRequest): Promise<Response> {
  const origin = oauthOrigin(request);
  if (!origin) return oauthNotFound();
  /* The consent form is a cookie-authenticated write: only this page may post it. */
  const crossSite = rejectCrossOrigin(request);
  if (crossSite) return crossSite;
  const locale = consentLocale(request.headers.get("accept-language"));
  const store = oauthStore();
  if (!store) return htmlAnswer(errorPage(locale, "Team sign-in is not set up on this Delegatus."), 503);
  const now = oauthNow();
  const session = requestSession(request, now);
  if (!session) return htmlAnswer(errorPage(locale, "Your session ended. Start connecting again from the application."), 401);
  const params = await formBody(request);
  if (!params) return htmlAnswer(errorPage(locale, "The consent form could not be read."), 400);
  const records = store.oauth();
  const check = await checkAuthorization(records, params, origin, now);
  if (check.kind === "page") return htmlAnswer(errorPage(locale, check.message), check.status);
  if (check.kind === "redirect") return redirectWith(check.redirectUri, origin, { error: check.error, error_description: check.description, state: check.state });
  const supplied = value(params, "consent") ?? "";
  if (!tokensEqual(supplied, consentToken(session, check.params))) {
    return htmlAnswer(errorPage(locale, "This consent form was not issued to your session. Start connecting again from the application."), 403);
  }
  const { params: checked } = check;
  if (value(params, "decision") !== "allow") {
    records.audit("consent_denied", now, { clientId: checked.clientId, memberId: session.member.id });
    return redirectWith(checked.redirectUri, origin, { error: "access_denied", error_description: "the person declined", state: checked.state });
  }
  const code = randomToken(32);
  records.pruneExpired(now);
  records.insertCode({ codeHash: sha256Hex(code), clientId: checked.clientId, memberId: session.member.id, redirectUri: checked.redirectUri,
    codeChallenge: checked.codeChallenge, scope: checked.scope, resource: checked.resource, createdAt: now, expiresAt: now + AUTHORIZATION_CODE_MS,
    consumedAt: null, grantId: null });
  records.audit("code_issued", now, { clientId: checked.clientId, memberId: session.member.id, detail: { scope: checked.scope } });
  return redirectWith(checked.redirectUri, origin, { code, state: checked.state });
}

/* ---- tokens -------------------------------------------------------------- */

function pkceMatches(verifier: string, challenge: string): boolean {
  if (!VERIFIER_PATTERN.test(verifier)) return false;
  return tokensEqual(crypto.createHash("sha256").update(verifier).digest("base64url"), challenge);
}

function clientIdOf(request: Request, params: URLSearchParams): string | null {
  const basic = /^Basic\s+(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (basic) {
    try {
      const decoded = Buffer.from(basic, "base64").toString("utf8");
      return decodeURIComponent(decoded.slice(0, decoded.indexOf(":") === -1 ? undefined : decoded.indexOf(":"))) || null;
    } catch { return null; }
  }
  return value(params, "client_id");
}

function issuePair(grantId: string, now: number, grantExpiresAt: number): { access: string; refresh: string; tokens: OAuthToken[]; accessExpiresAt: number } {
  const access = randomToken(32);
  const refresh = randomToken(32);
  const accessExpiresAt = Math.min(now + ACCESS_TOKEN_MS, grantExpiresAt);
  const tokens: OAuthToken[] = [
    { tokenHash: sha256Hex(access), grantId, kind: "access", createdAt: now, expiresAt: accessExpiresAt, rotatedAt: null, revokedAt: null },
    { tokenHash: sha256Hex(refresh), grantId, kind: "refresh", createdAt: now, expiresAt: Math.min(now + REFRESH_IDLE_MS, grantExpiresAt), rotatedAt: null, revokedAt: null },
  ];
  return { access, refresh, tokens, accessExpiresAt };
}

/* RFC 6749 §5.1 names the field; kept apart from the value it carries. */
const ACCESS_TOKEN_FIELD = "access_token";

function tokenAnswer(pair: { access: string; refresh: string; accessExpiresAt: number }, scope: string, now: number): Response {
  return jsonAnswer({ [ACCESS_TOKEN_FIELD]: pair.access, token_type: "Bearer", expires_in: Math.max(1, Math.floor((pair.accessExpiresAt - now) / 1000)),
    refresh_token: pair.refresh, scope });
}

function memberActive(store: TeamStore, memberId: string): Member | null {
  const member = store.member(memberId);
  return member && member.status === "active" ? member : null;
}

export async function tokenEndpoint(request: Request): Promise<Response> {
  const origin = oauthOrigin(request);
  if (!origin) return oauthNotFound();
  const store = oauthStore();
  if (!store) return unavailable();
  const params = await formBody(request);
  if (!params) return oauthError("invalid_request", "send the token request as application/x-www-form-urlencoded");
  const now = oauthNow();
  const records = store.oauth();
  const clientId = clientIdOf(request, params);
  const client = storedClient(records, clientId);
  if (!client) return oauthError("invalid_client", "the client is unknown", 401);
  const resource = value(params, "resource");
  if (resource !== null && resource !== observerResource(origin)) return oauthError("invalid_target", "this server issues tokens for its observer endpoint only");
  const grantType = value(params, "grant_type");

  if (grantType === "authorization_code") {
    const code = value(params, "code");
    const verifier = value(params, "code_verifier");
    if (!code || !TOKEN_PATTERN.test(code) || !verifier) return oauthError("invalid_grant", "the authorization code or code_verifier is missing");
    const issued: { pair?: ReturnType<typeof issuePair>; scope: string } = { scope: OBSERVER_SCOPE };
    const result = records.exchangeCode(sha256Hex(code), now, (stored) => {
      if (stored.clientId !== client.clientId) return { refused: "client_mismatch" };
      if (stored.expiresAt <= now) return { refused: "expired" };
      if (stored.redirectUri !== value(params, "redirect_uri")) return { refused: "redirect_mismatch" };
      if (resource !== null && resource !== stored.resource) return { refused: "resource_mismatch" };
      if (!pkceMatches(verifier, stored.codeChallenge)) return { refused: "pkce_mismatch" };
      if (!memberActive(store, stored.memberId)) return { refused: "member_inactive" };
      const grant: OAuthGrant = { id: `g_${randomToken(16)}`, memberId: stored.memberId, clientId: client.clientId, clientName: client.name,
        clientKind: client.kind, scope: stored.scope, resource: stored.resource, createdAt: now, lastUsedAt: now, expiresAt: now + GRANT_ABSOLUTE_MS,
        revokedAt: null, revokedReason: null };
      issued.pair = issuePair(grant.id, now, grant.expiresAt);
      issued.scope = stored.scope;
      return { grant, tokens: issued.pair.tokens };
    });
    if (result.outcome === "issued" && issued.pair) {
      records.audit("token_issued", now, { grantId: result.grant.id, clientId: client.clientId, memberId: result.grant.memberId, detail: { grant_type: grantType } });
      return tokenAnswer(issued.pair, issued.scope, now);
    }
    if (result.outcome === "reused") records.audit("code_reused", now, { grantId: result.code.grantId, clientId: client.clientId, memberId: result.code.memberId });
    if (result.outcome === "refused") records.audit("token_refused", now, { clientId: client.clientId, memberId: result.code.memberId, detail: { grant_type: grantType, reason: result.reason } });
    return oauthError("invalid_grant", "the authorization code is invalid, expired or already used");
  }

  if (grantType === "refresh_token") {
    const refresh = value(params, "refresh_token");
    if (!refresh || !TOKEN_PATTERN.test(refresh)) return oauthError("invalid_grant", "the refresh token is invalid");
    const requestedScope = value(params, "scope");
    const issued: { pair?: ReturnType<typeof issuePair>; scope: string } = { scope: OBSERVER_SCOPE };
    const result = records.rotateRefresh(sha256Hex(refresh), now, (token, grant) => {
      if (token.revokedAt !== null || grant.revokedAt !== null) return { refused: "revoked" };
      if (token.expiresAt <= now || grant.expiresAt <= now) return { refused: "expired" };
      if (grant.clientId !== client.clientId) return { refused: "client_mismatch" };
      if (!memberActive(store, grant.memberId)) return { refused: "member_inactive" };
      const scope = requestedScope === null ? grant.scope : grantedScope(requestedScope);
      if (!scope || scope.split(" ").some(name => !scopeIncludes(grant.scope, name))) return { refused: "scope" };
      issued.pair = issuePair(grant.id, now, grant.expiresAt);
      issued.scope = scope;
      return { tokens: issued.pair.tokens, scope };
    });
    if (result.outcome === "rotated" && issued.pair) {
      records.audit("token_refreshed", now, { grantId: result.grant.id, clientId: client.clientId, memberId: result.grant.memberId });
      return tokenAnswer(issued.pair, issued.scope, now);
    }
    if (result.outcome === "refused") records.audit("token_refused", now, { grantId: result.grant?.id ?? null, clientId: client.clientId, memberId: result.grant?.memberId ?? null, detail: { grant_type: grantType, reason: result.reason } });
    if (result.outcome === "reused") records.audit("refresh_reused", now, { grantId: result.grant?.id ?? null, clientId: client.clientId, memberId: result.grant?.memberId ?? null });
    if (result.outcome === "refused" && result.reason === "scope") return oauthError("invalid_scope", "a refresh may only narrow the granted scope");
    return oauthError("invalid_grant", "the refresh token is invalid, expired, revoked or already used");
  }

  return oauthError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
}

/** RFC 7009: answers 200 whether or not the token was known. A refresh token
    ends its whole grant; an access token ends itself. */
export async function revokeEndpoint(request: Request): Promise<Response> {
  if (!oauthOrigin(request)) return oauthNotFound();
  const store = oauthStore();
  if (!store) return unavailable();
  const params = await formBody(request);
  const token = params ? value(params, "token") : null;
  if (!token) return oauthError("invalid_request", "token is required");
  if (!TOKEN_PATTERN.test(token)) return jsonAnswer({});
  const now = oauthNow();
  const records = store.oauth();
  const stored = records.token(sha256Hex(token));
  if (stored) {
    const grant = records.grant(stored.grantId);
    const clientId = params ? clientIdOf(request, params) : null;
    /* A client may revoke only its own tokens; a stranger's guess changes nothing. */
    if (grant && (!clientId || clientId === grant.clientId)) {
      if (stored.kind === "refresh") records.revokeGrant(grant.id, now, "client_revoked");
      else records.revokeToken(stored.tokenHash, now);
      records.audit(stored.kind === "refresh" ? "grant_revoked" : "token_revoked", now, { grantId: grant.id, clientId: grant.clientId, memberId: grant.memberId, detail: { by: "client" } });
    }
  }
  return jsonAnswer({});
}

/* ---- bearer verification ------------------------------------------------- */

export type ObserverBearer =
  | { ok: true; store: TeamStore; records: OAuthRecords; grant: OAuthGrant; member: Member; tokenHash: string }
  | { ok: false; response: Response };

export function bearerChallenge(origin: string, error?: "invalid_token" | "insufficient_scope", description?: string): string {
  return `Bearer resource_metadata="${protectedResourceMetadataUrl(origin)}", scope="${REQUESTED_SCOPE}"`
    + (error ? `, error="${error}"` : "") + (description ? `, error_description="${description.replace(/["\\]/g, "")}"` : "");
}

function unauthorized(origin: string, error?: "invalid_token", description?: string): { ok: false; response: Response } {
  return { ok: false, response: withOAuthCors(Response.json(
    { error: error ?? "unauthorized", error_description: description ?? "a bearer token from this server's OAuth flow is required" },
    { status: 401, headers: { ...NO_STORE, "www-authenticate": bearerChallenge(origin, error, description) } })) };
}

/** RFC 6750 §3.1, as the MCP authorization spec uses it for step-up: the token
    is valid, its grant lacks management, and connecting again grants it. */
export function insufficientScope(origin: string, message: string): Response {
  return withOAuthCors(Response.json({ jsonrpc: "2.0", error: { code: -32001, message }, id: null },
    { status: 403, headers: { ...NO_STORE, "www-authenticate": bearerChallenge(origin, "insufficient_scope", message) } }));
}

/**
 * The grant and member behind an observer request's access token, read
 * again on every call (as `verifySessionValue` reads a session): a revoked
 * grant, an expired token or a member who is no longer active answers 401.
 */
export function verifyObserverBearer(request: Request, origin: string, now = oauthNow()): ObserverBearer {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get("authorization") ?? "");
  if (!match) return unauthorized(origin);
  const token = match[1]!;
  if (!TOKEN_PATTERN.test(token)) return unauthorized(origin, "invalid_token", "the access token is malformed");
  const store = oauthStore();
  if (!store) return { ok: false, response: unavailable() };
  const records = store.oauth();
  const tokenHash = sha256Hex(token);
  const stored = records.token(tokenHash);
  if (!stored || stored.kind !== "access" || stored.revokedAt !== null || stored.expiresAt <= now) return unauthorized(origin, "invalid_token", "the access token is unknown, expired or revoked");
  const grant = records.grant(stored.grantId);
  if (!grant || grant.revokedAt !== null || grant.expiresAt <= now || grant.resource !== observerResource(origin)) {
    return unauthorized(origin, "invalid_token", "the access token's grant is revoked or expired");
  }
  const member = memberActive(store, grant.memberId);
  if (!member) return unauthorized(origin, "invalid_token", "the person who granted access is no longer a member");
  return { ok: true, store, records, grant, member, tokenHash };
}

/* ---- connected applications (Team → Sessions) ---------------------------- */

export interface ConnectedApplication {
  id: string;
  memberId: string;
  clientName: string;
  clientKind: "dcr" | "cimd";
  clientHost: string | null;
  scope: string;
  createdAt: string;
  lastUsedAt: string;
}

export function connectedApplications(store: TeamStore, memberId: string | null, now = oauthNow()): ConnectedApplication[] {
  const records = store.oauth();
  return records.grantsFor(memberId, now).filter((grant) => records.grantRefreshable(grant.id, now) || grant.lastUsedAt > now - ACCESS_TOKEN_MS)
    .map((grant) => ({ id: grant.id, memberId: grant.memberId, clientName: grant.clientName, clientKind: grant.clientKind,
      clientHost: grant.clientKind === "cimd" ? new URL(grant.clientId).host : null, scope: grant.scope,
      createdAt: new Date(grant.createdAt).toISOString(), lastUsedAt: new Date(grant.lastUsedAt).toISOString() }));
}
