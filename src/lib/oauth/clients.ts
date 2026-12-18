import dns from "node:dns";
import https from "node:https";
import net from "node:net";

import { arePublicNetworkAddresses } from "@/lib/externalRelay/pageUrlPolicy";
import { randomToken } from "@/lib/team/sessions";
import type { OAuthClient, OAuthRecords } from "@/lib/team/oauthStore";

import { allowedRedirectUri } from "./config";

/*
 * The two ways a client names itself (docs/design/observer-mcp-oauth.md §3):
 *
 * - Dynamic Client Registration (RFC 7591): a POST to /oauth/register stores
 *   a public client with an opaque id and its allowed redirect URIs.
 * - A Client ID Metadata Document: the client_id is an https URL, and the
 *   document it serves names the client and its redirect URIs. It is fetched
 *   only for a signed-in member on the consent page, never from an address in
 *   a private, loopback, link-local or otherwise non-public range, and the
 *   connection goes to the address that was checked.
 */

export class OAuthClientError extends Error {
  constructor(readonly code: "invalid_client_metadata" | "invalid_redirect_uri" | "invalid_client", message: string) {
    super(message);
  }
}

const CLIENT_NAME_MAX = 80;
const CIMD_MAX_BYTES = 64 * 1024;
const CIMD_TIMEOUT_MS = 5_000;
/** A fetched document is reused for this long before it is fetched again. */
export const CIMD_REFRESH_MS = 24 * 3_600_000;

function clientName(value: unknown, fallback: string): string {
  // eslint-disable-next-line no-control-regex
  const text = typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim() : "";
  return (text || fallback).slice(0, CLIENT_NAME_MAX);
}

/** The allowed subset of a client's redirect URIs; refuses a list with none. */
function redirectUris(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 10) throw new OAuthClientError("invalid_redirect_uri", "redirect_uris must list one to ten URIs");
  const allowed = [...new Set(value.filter(allowedRedirectUri))];
  if (!allowed.length) throw new OAuthClientError("invalid_redirect_uri", "no redirect URI is allowed on this server");
  return allowed;
}

/** RFC 7591 registration of a public client. The answer is the registration response body. */
export function registerClient(records: OAuthRecords, body: Record<string, unknown>, nowMs: number): Record<string, unknown> {
  const uris = redirectUris(body.redirect_uris);
  const grantTypes = body.grant_types === undefined ? ["authorization_code", "refresh_token"] : body.grant_types;
  if (!Array.isArray(grantTypes) || !grantTypes.includes("authorization_code") || grantTypes.some((type) => type !== "authorization_code" && type !== "refresh_token")) {
    throw new OAuthClientError("invalid_client_metadata", "grant_types may name authorization_code and refresh_token only");
  }
  const responseTypes = body.response_types === undefined ? ["code"] : body.response_types;
  if (!Array.isArray(responseTypes) || responseTypes.some((type) => type !== "code")) throw new OAuthClientError("invalid_client_metadata", "response_types may name code only");
  const client: OAuthClient = { clientId: `dcr_${randomToken(24)}`, kind: "dcr", name: clientName(body.client_name, "MCP client"),
    redirectUris: uris, createdAt: nowMs, fetchedAt: nowMs };
  records.pruneUnboundClients(nowMs);
  records.saveClient(client);
  /* Every client here is public: whatever method was asked for, the server
     answers with the one it uses (RFC 7591 §3.2.1), and issues no secret. */
  return { client_id: client.clientId, client_id_issued_at: Math.floor(nowMs / 1000), client_name: client.name, redirect_uris: client.redirectUris,
    grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
}

/** A client_id that is a metadata document URL: https, a DNS name, the default port and a path. */
export function isMetadataDocumentClientId(clientId: string): boolean {
  if (!clientId.startsWith("https://") || clientId.length > 512) return false;
  let url: URL;
  try { url = new URL(clientId); } catch { return false; }
  return url.protocol === "https:" && !url.username && !url.password && !url.hash && !clientId.includes("#") && url.port === ""
    && url.pathname !== "/" && net.isIP(url.hostname.replace(/^\[|\]$/g, "")) === 0 && url.hostname.includes(".")
    && !/\.(?:localhost|local|internal|home|lan|arpa)$/i.test(url.hostname) && url.hostname.toLowerCase() !== "localhost";
}

/**
 * Whether an address is a public unicast address a metadata fetch may reach:
 * the external relay's page policy (`arePublicNetworkAddresses`), which also
 * refuses this installation's own addresses. An IPv4-mapped IPv6 address is
 * judged as the IPv4 address it carries.
 */
export function isPublicAddress(address: string): boolean {
  if (net.isIP(address) === 0) return false;
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address)?.[1];
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
  const carried = dotted ?? (hex ? [parseInt(hex[1]!, 16) >> 8, parseInt(hex[1]!, 16) & 255, parseInt(hex[2]!, 16) >> 8, parseInt(hex[2]!, 16) & 255].join(".") : null);
  return arePublicNetworkAddresses([carried ?? address]);
}

export interface MetadataFetcher {
  /** The document body at `url`, or a thrown error. */
  (url: URL): Promise<string>;
}

type Resolver = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

const systemResolver: Resolver = (hostname) => dns.promises.lookup(hostname, { all: true, verbatim: true });

/** Fetch a metadata document over a connection pinned to a checked public address. */
export function pinnedMetadataFetcher(resolve: Resolver = systemResolver): MetadataFetcher {
  return async (url) => {
    const addresses = await resolve(url.hostname);
    if (!addresses.length || addresses.some((entry) => !isPublicAddress(entry.address))) {
      throw new OAuthClientError("invalid_client", "the client metadata host does not resolve to a public address");
    }
    const pinned = addresses[0]!;
    return await new Promise<string>((resolveBody, reject) => {
      const request = https.request({
        protocol: "https:", hostname: url.hostname, port: 443, path: `${url.pathname}${url.search}`, method: "GET",
        servername: url.hostname, headers: { accept: "application/json", "user-agent": "Delegatus-OAuth" },
        timeout: CIMD_TIMEOUT_MS,
        lookup: ((_hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
          if (options?.all) callback(null, [{ address: pinned.address, family: pinned.family }]);
          else callback(null, pinned.address, pinned.family);
        }) as never,
      }, (response) => {
        if (response.statusCode !== 200) {
          response.resume();
          reject(new OAuthClientError("invalid_client", `the client metadata document answered ${response.statusCode}`));
          return;
        }
        const remote = response.socket?.remoteAddress;
        if (remote && !isPublicAddress(remote.replace(/^::ffff:/i, ""))) {
          response.destroy();
          reject(new OAuthClientError("invalid_client", "the client metadata host is not public"));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > CIMD_MAX_BYTES) {
            response.destroy();
            reject(new OAuthClientError("invalid_client", "the client metadata document is too large"));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
        response.on("error", reject);
      });
      request.on("timeout", () => request.destroy(new OAuthClientError("invalid_client", "the client metadata document did not answer in time")));
      request.on("error", (error) => reject(error instanceof OAuthClientError ? error : new OAuthClientError("invalid_client", "the client metadata document could not be fetched")));
      request.end();
    });
  };
}

let testFetcher: MetadataFetcher | null = null;
/** Test seam: the fetch a client metadata document resolution uses. */
export function setMetadataFetcherForTests(fetcher: MetadataFetcher | null): void {
  testFetcher = fetcher;
}

/** Parse and check a fetched document against the URL it was fetched from. */
export function clientFromMetadataDocument(clientId: string, body: string, nowMs: number, createdAt = nowMs): OAuthClient {
  let document: unknown;
  try { document = JSON.parse(body); } catch { throw new OAuthClientError("invalid_client", "the client metadata document is not JSON"); }
  if (!document || typeof document !== "object" || Array.isArray(document)) throw new OAuthClientError("invalid_client", "the client metadata document is not an object");
  const record = document as Record<string, unknown>;
  if (record.client_id !== clientId) throw new OAuthClientError("invalid_client", "the client metadata document names another client_id");
  const method = record.token_endpoint_auth_method;
  if (method !== undefined && method !== "none") throw new OAuthClientError("invalid_client", "only public clients (token_endpoint_auth_method none) are supported");
  let uris: string[];
  try { uris = redirectUris(record.redirect_uris); } catch (error) { throw new OAuthClientError("invalid_client", (error as Error).message); }
  return { clientId, kind: "cimd", name: clientName(record.client_name, new URL(clientId).hostname), redirectUris: uris, createdAt, fetchedAt: nowMs };
}

/**
 * The client a request names: a registered one, or a metadata document,
 * fetched again when the stored copy is older than a day. A document that
 * cannot be fetched again keeps its stored copy for that day only.
 */
export async function resolveClient(records: OAuthRecords, clientId: unknown, nowMs: number): Promise<OAuthClient> {
  if (typeof clientId !== "string" || !clientId || clientId.length > 512) throw new OAuthClientError("invalid_client", "client_id is required");
  const stored = records.client(clientId);
  if (!isMetadataDocumentClientId(clientId)) {
    if (!stored || stored.kind !== "dcr") throw new OAuthClientError("invalid_client", "this client is not registered");
    return stored;
  }
  if (stored && stored.kind === "cimd" && nowMs - stored.fetchedAt < CIMD_REFRESH_MS) return stored;
  const body = await (testFetcher ?? pinnedMetadataFetcher())(new URL(clientId));
  const client = clientFromMetadataDocument(clientId, body, nowMs, stored?.createdAt ?? nowMs);
  records.saveClient(client);
  records.audit("client_fetched", nowMs, { clientId });
  return client;
}

/** The client a token request names, without fetching: it must have been resolved at consent. */
export function storedClient(records: OAuthRecords, clientId: unknown): OAuthClient | null {
  return typeof clientId === "string" && clientId ? records.client(clientId) : null;
}
