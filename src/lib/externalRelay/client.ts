import { noteRelayHttpRefusal, relayHttpRefusal, type RelayHttpRefusal } from "./httpDiagnostics";
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { Readable } from "node:stream";
import {
  descriptorSchema,
  ownerMediaPreparingSchema,
  targetsSchema,
  type ExternalRelayDescriptor,
  type ExternalRelayTarget,
} from "./protocol";
import type { PairedRelay } from "./store";
import { waitForStateLock } from "@/lib/state/lockWait";
import { recordPublishedRelayReference } from "./publishedReferences";
import { arePublicNetworkAddresses } from "./pageUrlPolicy";

import { ExternalRelayError } from "./errors";
export { ExternalRelayError } from "./errors";
export function isUnknownFeatureRefusal(error: unknown): error is ExternalRelayError {
  return error instanceof ExternalRelayError && error.status >= 400 && error.status < 500 &&
    /^(?:(?:unknown|unsupported)(?:_[a-z]+)*_features?|features?_(?:unknown|unsupported))$/.test(error.code);
}
const bare = (host: string) => host.replace(/^\[|\]$/g, "");
const loopback = (address: string) =>
  address === "::1" || (net.isIP(address) === 4 && address.startsWith("127."));
async function target(input: string, options: { query?: boolean; detailedErrors?: boolean; pairedOrigin?: string } = {}): Promise<{ url: URL; address: string }> {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new ExternalRelayError("invalid_address");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    (url.search && !options.query) ||
    url.hash
  )
    throw new ExternalRelayError("invalid_address");
  const externalMedia = options.pairedOrigin !== undefined && url.origin !== options.pairedOrigin;
  if (externalMedia && url.protocol !== "https:") throw new ExternalRelayError("invalid_address");
  let addresses: string[];
  try {
    addresses = net.isIP(bare(url.hostname))
      ? [bare(url.hostname)]
      : (await dns.lookup(bare(url.hostname), { all: true })).map(
          (item) => item.address,
        );
  } catch {
    throw new ExternalRelayError(options.detailedErrors ? "dns_error" : "unreachable");
  }
  if (
    !addresses.length ||
    (url.protocol === "http:" && !addresses.every(loopback))
  )
    throw new ExternalRelayError("http_public");
  if (externalMedia && !arePublicNetworkAddresses(addresses)) throw new ExternalRelayError("invalid_address");
  return { url, address: addresses[0]! };
}
/** A publication deadline covers name resolution as well as the socket. Late
 * DNS completion cannot prepare a body or start an HTTP request. */
async function targetWithSignal(input: string, signal?: AbortSignal, detailedErrors = false, query = false, pairedOrigin?: string) {
  const options = { detailedErrors, query, pairedOrigin };
  if (!signal) return target(input, options);
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([target(input, options), new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    })]);
  } finally { if (onAbort) signal.removeEventListener("abort", onAbort); }
}
export async function relayOrigin(value: string): Promise<string> {
  const { url } = await target(value);
  if (url.pathname !== "/") throw new ExternalRelayError("invalid_address");
  return url.origin;
}
export async function relayCall<T = unknown>(
  apiBase: string,
  route: string,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  body?: unknown,
  credential?: string,
  options: { timeoutMs?: number; maxBytes?: number; signal?: AbortSignal;
    /** Preserve DNS failures for readers that report transport causes. */
    detailedErrors?: boolean;
    onResponseStatus?: (status: number) => void;
    /** Lease helper forwards safe refusal records to the Viewer journal. */
    onHttpRefusal?: (record: RelayHttpRefusal) => void;
    headers?: Record<string, string>;
    /** Trusted caller rechecks its body after DNS, immediately before emission. */
    prepareBody?: () => unknown;
    binary?: { bytes: Buffer; headers: Record<string, string> };
    upload?: { byteLength: number; contentType: string; body: () => AsyncIterable<Uint8Array> };
    /** Trusted request authority is rechecked after DNS, before every send. */
    beforeSend?: () => void | Promise<void>;
  } = {},
): Promise<{ status: number; body: T | null }> {
  const { url, address } = await targetWithSignal(apiBase, options.signal, options.detailedErrors);
  options.signal?.throwIfAborted();
  await options.beforeSend?.();
  options.signal?.throwIfAborted();
  if (!url.pathname.endsWith("/v1") || !route.startsWith("/"))
    throw new ExternalRelayError("invalid_address");
  const outgoing = options.prepareBody ? options.prepareBody() : body;
  options.signal?.throwIfAborted();
  const encoded = options.binary?.bytes ?? (outgoing === undefined ? null : Buffer.from(JSON.stringify(outgoing)));
  const transport = url.protocol === "https:" ? https : http;
  return await new Promise((resolve, reject) => {
    // A front end can refuse an upload while its body is still being written
    // and close the connection: the status is the answer even if the refusal
    // body is cut short or the socket resets afterwards. An answer that came
    // before the upload source ended was given without the whole body.
    let refusalStatus = 0, bodyEnded = false, beforeBodyEnd = false;
    const refusal = (code: string, status: number, retry: number | null = null, payload?: unknown) =>
      new ExternalRelayError(code, status, retry, payload, beforeBodyEnd && status >= 400);
    const uploadRefusal = () => options.upload && refusalStatus >= 400 ? refusal("truncated_refusal", refusalStatus) : null;
    const request = transport.request(
      {
        hostname: address,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        servername: net.isIP(bare(url.hostname))
          ? undefined
          : bare(url.hostname),
        path: url.pathname + route,
        method,
        agent: false,
        signal: options.signal,
        headers: {
          ...options.headers,
          host: url.host,
          "Delegatus-Relay-Version": "1",
          ...(encoded
            ? {
                "Content-Type": "application/json",
                "Content-Length": String(encoded.length),
              }
            : {}),
          ...options.binary?.headers,
          ...(options.upload ? { "Content-Type": options.upload.contentType, "Content-Length": String(options.upload.byteLength) } : {}),
          ...(credential ? { Authorization: `Bearer ${credential}` } : {}),
        },
      },
      (response) => {
        refusalStatus = response.statusCode ?? 0;
        beforeBodyEnd = !!options.upload && !bodyEnded;
        let refusalReported = false;
        const reportRefusal = (payload?: unknown) => {
          if (refusalReported) return;
          const record = relayHttpRefusal(route, response.statusCode ?? 0, payload);
          if (!record) return;
          refusalReported = true;
          if (options.onHttpRefusal) options.onHttpRefusal(record);
          // Claim counters and reasons have their own poll-loop journal.
          else if (record.path !== "/requests/claim") noteRelayHttpRefusal(record);
        };
        options.onResponseStatus?.(response.statusCode ?? 0);
        response.on("error", error => { reportRefusal(); reject(uploadRefusal() ?? error); });
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > (options.maxBytes ?? 1_048_576)) {
            reportRefusal();
            response.destroy(new ExternalRelayError("too_large", options.detailedErrors ? response.statusCode : 0));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", async () => {
          // A binary refusal can arrive before the body has drained. Close
          // that owned upload before a retry starts another transfer.
          if (options.binary || options.upload) request.destroy();
          if (!response.complete) {
            reportRefusal();
            reject(uploadRefusal() ?? new ExternalRelayError("unreachable"));
            return;
          }
          const status = response.statusCode ?? 0;
          let parsed: unknown = null;
          try {
            if (size)
              parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            reportRefusal();
            reject(refusal("malformed", status));
            return;
          }
          if (status >= 300 && status < 400) {
            reportRefusal(parsed);
            reject(new ExternalRelayError("unreachable", status, null, parsed));
            return;
          }
          if (status >= 400) {
            reportRefusal(parsed);
            const error = parsed as {
              error?: { code?: unknown; retry_after_s?: number; retry_after?: number } | { code?: unknown; retry_after?: number }[];
              parameters?: { retry_after?: number };
            } | null;
            const wireError = Array.isArray(error?.error) ? error.error[0] : error?.error;
            const code = wireError?.code;
            const retry =
              (Array.isArray(error?.error) ? error.error[0]?.retry_after : error?.error?.retry_after_s) ??
              (status === 429 && code === "rate_limited" ? wireError?.retry_after ?? error?.parameters?.retry_after : undefined) ??
              Number(response.headers["retry-after"]);
            const fallbackCode = status === 401 ? "unauthorized" : status === 426 ? "unsupported_version" : "unreachable";
            reject(refusal(typeof code === "string" ? code : fallbackCode, status, Number.isFinite(retry) ? retry : null, parsed));
            return;
          }
          try { if (!options.binary && !options.upload) await waitForStateLock("relay.publication-reference", () => recordPublishedRelayReference(apiBase, route, method, outgoing, status, parsed), { waitMs: 5000 }); }
          catch { reject(new ExternalRelayError("publication_context_unavailable")); return; }
          resolve({ status, body: parsed as T });
        });
      },
    );
    request.on("error", error => reject(uploadRefusal() ?? error));
    request.setTimeout(options.timeoutMs ?? 5_000, () =>
      request.destroy(new ExternalRelayError(options.detailedErrors ? "timeout" : "unreachable")),
    );
    if (options.upload) {
      const source = Readable.from(options.upload.body());
      source.once("end", () => { bodyEnded = true; });
      request.once("close", () => source.destroy());
      source.on("error", error => request.destroy(error));
      source.pipe(request);
    } else if (options.binary && encoded) {
      const bytes = encoded;
      const source = Readable.from((function* () { for (let offset = 0; offset < bytes.length; offset += 65536) yield bytes.subarray(offset, offset + 65536); })());
      request.once("close", () => source.destroy());
      source.on("error", error => request.destroy(error));
      source.pipe(request);
    } else request.end(encoded ?? undefined);
  });
}
/** Originals have exactly one authenticated route. A caller consumes the body
 * as a stream; redirects and arbitrary ref paths never reach a second host. */
export async function relayDownloadMedia<T>(apiBase: string, requestId: string, leaseId: string, mediaRef: string,
  credential: string, consume: (response: http.IncomingMessage) => Promise<T>,
  options: { signal: AbortSignal; beforeSend: () => void; preparing?: boolean }) {
  if (![requestId, mediaRef].every(id => /^[A-Za-z0-9_-]{1,64}$/.test(id)) || !credential || !/^[A-Za-z0-9_-]{22,64}$/.test(leaseId))
    throw new ExternalRelayError("malformed", 400);
  const { url, address } = await targetWithSignal(apiBase, options.signal);
  options.signal.throwIfAborted(); options.beforeSend();
  if (!url.pathname.endsWith("/v1")) throw new ExternalRelayError("invalid_address");
  return new Promise<T>((resolve, reject) => {
    let largeBody: http.IncomingMessage | undefined;
    const request = (url.protocol === "https:" ? https : http).request({
      hostname: address, port: url.port || (url.protocol === "https:" ? 443 : 80),
      servername: net.isIP(bare(url.hostname)) ? undefined : bare(url.hostname),
      path: `${url.pathname}/requests/${requestId}/media/${mediaRef}`, method: "GET", agent: false, signal: options.signal,
      headers: { host: url.host, "Delegatus-Relay-Version": "1", "Delegatus-Relay-Lease": leaseId, Authorization: `Bearer ${credential}` },
    }, response => {
      response.on("error", () => { /* The consumer/pipeline observes the error. */ });
      void (async () => {
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400) throw new ExternalRelayError("malformed", status);
        if (status !== 200) {
          const chunks: Buffer[] = []; let size = 0;
          for await (const chunk of response) {
            size += chunk.length;
            if (size > 65536) throw new ExternalRelayError("malformed", status);
            chunks.push(Buffer.from(chunk));
          }
          let body: { error?: { code?: unknown; retry_after_s?: unknown } };
          try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new ExternalRelayError("malformed", status); }
          // Large media: the service is still preparing the file (TDLib). Only a
          // caller that negotiated it may wait; the shape is the owner media fetch's.
          if (status === 202) {
            const preparing = options.preparing ? ownerMediaPreparingSchema.safeParse(body) : null;
            if (preparing?.success) throw new ExternalRelayError("preparing", 202, preparing.data.retry_after_s);
            throw new ExternalRelayError("malformed", status);
          }
          const code = body.error?.code;
          const retry = body.error?.retry_after_s;
          // A complete service refusal can close the lease. Local checks and
          // incomplete responses carry no proof that the service ended it.
          const leaseLoss = response.complete && status === 409 && code === "lease_lost" ? body : undefined;
          throw new ExternalRelayError(typeof code === "string" && /^[a-z_]{1,64}$/.test(code) ? code : "malformed", status,
            typeof retry === "number" && Number.isFinite(retry) ? retry : null, leaseLoss);
        }
        options.signal.throwIfAborted(); options.beforeSend();
        if (options.preparing) largeBody = response;
        const result = await consume(response);
        options.signal.throwIfAborted(); options.beforeSend();
        if (!response.complete) throw largeBody ? new ExternalRelayError("incomplete", 200) : new ExternalRelayError("malformed", 400);
        return result;
      })().then(resolve, error => {
        response.destroy();
        if (error instanceof ExternalRelayError || options.signal.aborted) reject(error);
        else if (largeBody && !response.complete) reject(new ExternalRelayError("incomplete", 200));
        else reject(new ExternalRelayError("malformed", 400));
      });
    });
    request.on("error", error => {
      // After 200 headers the consumer must finish closing the partial file
      // before the caller removes it and returns its disk reservation.
      if (largeBody) largeBody.destroy(error);
      else reject(options.signal.aborted ? error : new ExternalRelayError("malformed", 400));
    });
    request.setTimeout(30000, () => request.destroy(largeBody
      ? new ExternalRelayError("incomplete", 200) : new ExternalRelayError("malformed", 400)));
    request.end();
  });
}

/** H4: pairing-authenticated stream, with the same pinned destination as relayCall.
 * Only the fixed caller constructs route; no redirect or provider URL is followed. */
export async function relayStreamGet<T>(apiBase: string, route: string, credential: string,
  consume: (response: http.IncomingMessage, signal: AbortSignal) => Promise<T>,
  options: { signal: AbortSignal; beforeSend: () => void; headerMs?: number; idleMs?: number },
): Promise<{ status: 200; value: T } | { status: 202; body: unknown }> {
  const controller = new AbortController();
  const signal = AbortSignal.any([options.signal, controller.signal]);
  const headerTimer = setTimeout(() => controller.abort(new ExternalRelayError("deadline_exceeded")), options.headerMs ?? 30_000);
  try {
    const { url, address } = await targetWithSignal(apiBase, signal, true);
    signal.throwIfAborted(); options.beforeSend();
    if (!url.pathname.endsWith("/v1") || !/^\/targets\/[^/?#]+\/owner\/groups\/-[1-9][0-9]*\/messages\/[1-9][0-9]*\/media$/.test(route))
      throw new ExternalRelayError("invalid_address");
    const transport = url.protocol === "https:" ? https : http;
    return await new Promise((resolve, reject) => {
      let activeResponse: http.IncomingMessage | undefined;
      const request = transport.request({ hostname: address, port: url.port || (url.protocol === "https:" ? 443 : 80),
        servername: net.isIP(bare(url.hostname)) ? undefined : bare(url.hostname), path: url.pathname + route,
        method: "GET", agent: false, signal, headers: { host: url.host, Authorization: `Bearer ${credential}`, "Delegatus-Relay-Version": "1" } }, response => {
        clearTimeout(headerTimer);
        activeResponse = response;
        response.on("error", error => { controller.abort(error); });
        void (async () => {
          signal.throwIfAborted(); options.beforeSend();
          const status = response.statusCode ?? 0;
          if (status >= 300 && status < 400) throw new ExternalRelayError("http_error", status);
          if (status === 200) {
            const value = await consume(response, signal);
            signal.throwIfAborted(); options.beforeSend();
            if (!response.complete) throw new ExternalRelayError("incomplete", status);
            return { status: 200 as const, value };
          }
          const chunks: Buffer[] = []; let size = 0;
          for await (const chunk of response) {
            size += chunk.length;
            if (size > 65_536) throw new ExternalRelayError("malformed_response", status);
            chunks.push(Buffer.from(chunk));
          }
          if (!response.complete) throw new ExternalRelayError("incomplete", status);
          let body: unknown;
          try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
          catch { throw new ExternalRelayError("malformed_response", status); }
          signal.throwIfAborted(); options.beforeSend();
          if (status === 202) return { status: 202 as const, body };
          const error = body as { error?: { code?: unknown; retry_after_s?: unknown } };
          const code = error?.error?.code, retry = error?.error?.retry_after_s ?? Number(response.headers["retry-after"]);
          throw new ExternalRelayError(typeof code === "string" && /^[a-z_]{1,64}$/.test(code) ? code : "http_error", status,
            typeof retry === "number" && Number.isFinite(retry) ? retry : null, body);
        })().then(resolve, error => { response.destroy(); reject(error); });
      });
      request.on("error", error => {
        // A consumer may still own a part. Let it finish its cleanup before
        // returning a transport verdict or releasing a registry slot.
        if (activeResponse) { controller.abort(error); activeResponse.destroy(error); }
        else reject(signal.aborted ? signal.reason : error);
      });
      request.setTimeout(options.idleMs ?? 60_000, () => request.destroy(new ExternalRelayError("deadline_exceeded")));
      request.end();
    });
  } finally { clearTimeout(headerTimer); }
}
/**
 * Bounded GET with DNS pinning and redirect refusal, without credentials.
 * `query` admits and sends a query string, for an image the relay hands out
 * as a signed or parameterized URL; the relay's own documents are read without.
 * With `pairedOrigin`, downloads from other origins require public HTTPS.
 */
export async function readRelayBytesUrl(urlInput: string, maxBytes = 1_048_576,
  options: { query?: boolean; signal?: AbortSignal; pairedOrigin?: string } = {},
): Promise<Buffer> {
  const { url, address } = await targetWithSignal(urlInput, options.signal, false, options.query, options.pairedOrigin);
  options.signal?.throwIfAborted();
  const transport = url.protocol === "https:" ? https : http;
  return await new Promise<Buffer>((resolve, reject) => {
    const request = transport.request(
      {
        hostname: address,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        servername: net.isIP(bare(url.hostname))
          ? undefined
          : bare(url.hostname),
        path: url.pathname + (options.query ? url.search : ""),
        method: "GET",
        agent: false,
        signal: options.signal,
        headers: { host: url.host, "Delegatus-Relay-Version": "1" },
      },
      (response) => {
        response.on("error", reject);
        if (response.statusCode !== 200) {
          response.resume();
          reject(new ExternalRelayError("unreachable", response.statusCode));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes)
            response.destroy(new ExternalRelayError("too_large"));
          else chunks.push(chunk);
        });
        response.on("end", () => resolve(Buffer.concat(chunks)));
      },
    );
    request.on("error", reject);
    request.setTimeout(5000, () =>
      request.destroy(new ExternalRelayError("unreachable")),
    );
    request.end();
  });
}
/** Bounded JSON transport with DNS pinning and redirect refusal, without credentials. */
export async function readRelayJsonUrl(urlInput: string, options: { signal?: AbortSignal } = {}): Promise<unknown> {
  const bytes = await readRelayBytesUrl(urlInput, 1_048_576, options);
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new ExternalRelayError("malformed");
  }
}
export async function readRelayDescriptor(originInput: string): Promise<{ origin: string; descriptor: ExternalRelayDescriptor }> {
  const origin = await relayOrigin(originInput);
  const descriptor = await readRelayJsonUrl(`${origin}/.well-known/delegatus-relay.json`);
  const parsed = descriptorSchema.safeParse(descriptor);
  if (!parsed.success) throw new ExternalRelayError("malformed");
  return { origin, descriptor: parsed.data };
}
/**
 * The refusals a descriptor's `api_base` earns against the origin it was read
 * from. A service that advertises its own host over http:// is not offering a
 * secure connection yet, which is a different thing from pointing elsewhere.
 */
export function checkApiBase(origin: string, apiBase: string): void {
  const base = new URL(origin);
  const api = new URL(apiBase);
  if (api.protocol === "http:" && base.protocol === "https:" && api.host === base.host)
    throw new ExternalRelayError("http_public");
  if (api.origin !== origin) throw new ExternalRelayError("cross_origin");
  if (!api.pathname.endsWith("/v1"))
    throw new ExternalRelayError("invalid_api_path");
  if (api.search || api.hash) throw new ExternalRelayError("invalid_address");
}
export async function discoverRelay(
  originInput: string,
): Promise<{ origin: string; descriptor: ExternalRelayDescriptor }> {
  const { origin, descriptor } = await readRelayDescriptor(originInput);
  if (!descriptor.versions.includes(1))
    throw new ExternalRelayError("unsupported_version", 426);
  checkApiBase(origin, descriptor.api_base);
  return { origin, descriptor };
}
/** Endpoint 6: the targets the service lists for this pairing now. A body
 * that fails the schema is `malformed`, so the caller keeps what it stored. */
export async function fetchRelayTargets(
  relay: Pick<PairedRelay, "api_base" | "credential" | "limits">,
): Promise<ExternalRelayTarget[]> {
  const result = await relayCall(
    relay.api_base,
    "/targets",
    "GET",
    undefined,
    relay.credential,
    { maxBytes: relay.limits.max_response_bytes },
  );
  const parsed = targetsSchema.safeParse(result.body);
  if (result.status !== 200 || !parsed.success)
    throw new ExternalRelayError("malformed", result.status);
  return parsed.data.targets;
}

/** Raw lease upload, sharing the JSON transport's DNS pin, redirect refusal,
 * response cap and error parser. It never records a publish-route receipt. */
export function relayPutBytes<T = unknown>(apiBase: string, route: string, bytes: Buffer, headers: Record<string, string>, credential?: string,
  options: { signal?: AbortSignal; maxBytes?: number; timeoutMs?: number; prepareBody?: () => unknown } = {}) {
  return relayCall<T>(apiBase, route, "PUT", undefined, credential, { ...options,
    binary: { bytes, headers: { ...headers, "Content-Length": String(bytes.length) } } });
}
