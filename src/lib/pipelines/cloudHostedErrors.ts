import { redactBounded } from "@/lib/monitor/redact";

export type HostedCloudFailure = "unavailable" | "cloud-limit" | "account-limit" | "invalid";

/** Keep provider bodies, headers and credentials inside the transport.
 * `diagnostic` marks a message this module already scrubbed for the record. */
export class HostedCloudError extends Error {
  constructor(message: string, readonly category: HostedCloudFailure, readonly diagnostic = false) { super(message); }
}

/** A mismatched checkout cannot supply a snapshot of this turn. */
export class HostedHeadChanged extends HostedCloudError {
  constructor() { super("Codex Cloud reviewed head changed during export", "invalid", true); }
}

/** A collection read found the turn running again, or in a state that does not
 * say it ended. The earlier terminal answer no longer holds, and this is no
 * refusal of the export. */
export class HostedTurnNotTerminal extends HostedCloudError {
  constructor() { super("Codex Cloud turn is not completed", "unavailable", true); }
}

/** A local session deadline is decisive even when a receipt RPC is pending. */
export class HostedSessionTimeout extends HostedCloudError {
  constructor() { super("Codex Cloud session deadline expired", "invalid"); }
}

/** The provider asked this account to slow down (429). `category` stays what each
 * transport already reported, so the engine's own polling reads it as before. */
export class HostedRateLimit extends HostedCloudError {
  constructor(message: string, category: HostedCloudFailure, readonly retryAfterMs: number | null) { super(message, category, true); }
}

/** The account is signed in as somebody else than when the task was submitted.
 * `sender` is the digest of whom the provider itself named, where it did. */
export class HostedLoginChanged extends HostedCloudError {
  constructor(label: string, readonly sender?: string) { super(`${label} login changed since the task was submitted`, "account-limit", true); }
}

/** Nothing records which user of the account submitted the task, so no login can be shown to be theirs. */
export class HostedSubmitterUnknown extends HostedCloudError {
  constructor(label: string) { super(`${label} task has no record of the login that submitted it`, "account-limit", true); }
}

/** Nobody is signed in to the account now, or its sign-in has expired. */
export class HostedSignedOut extends HostedCloudError {
  constructor(label: string) { super(`${label} account is signed out`, "account-limit", true); }
}

/** The provider answers that the session is not there. Its message and category stay what a refused read already had. */
export class HostedSessionGone extends HostedCloudError {}

/** One reply was larger than the transport reads; a smaller page may fit. */
export class HostedReplyTooLarge extends HostedCloudError {
  constructor(label: string) { super(`${label} reply exceeded its byte limit`, "unavailable", true); }
}

/** The longest delay a timer holds (24.8 days); a longer one would fire at once. */
const LONGEST_WAIT_MS = 2 ** 31 - 1;
const boundedWait = (wait: number): number | null => Number.isFinite(wait) ? Math.min(LONGEST_WAIT_MS, Math.max(1_000, Math.ceil(wait))) : null;

/** `Retry-After` as seconds or an HTTP date, at least one second and never shortened. */
export function retryAfterMs(header: unknown, now: number): number | null {
  if (typeof header !== "string" || !header.trim()) return null;
  return boundedWait(/^\d+$/.test(header.trim()) ? Number(header) * 1000 : Date.parse(header) - now);
}

/** How a provider refusal reads: a known limit, a proven error in the stage's
 * own configuration, or an unknown cause that proves nothing about the stage. */
export type HostedRefusalKind = "account-limit" | "cloud-limit" | "configuration" | "unknown";
export class HostedRpcRefusal extends HostedCloudError {
  /** Set when the refusal is a slow-down by its own code: how long it asked for, if it said. */
  throttle?: { retryAfterMs: number | null };
  constructor(message: string, category: HostedCloudFailure, readonly refusal: HostedRefusalKind) { super(message, category, true); }
}

/** A registry connect refusal is distinct from an executed command's exit. */
export class HostedRegistryConnectRefusal extends HostedRpcRefusal {
  constructor(readonly offline: boolean) {
    super(`Codex Cloud environment registry connect returned 409 Conflict${offline ? " (environment_offline)" : ""}`, "cloud-limit", "cloud-limit");
  }
}
/** Only the provider's explicit offline cause proves the command was not dispatched. */
export class HostedEnvironmentOffline extends HostedRegistryConnectRefusal {
  constructor() { super(true); }
}

type Secrets = readonly (string | undefined)[];
const AUTHORIZATION_VALUE = /\b(?:Bearer|Basic)\s+[A-Za-z0-9+/._=-]+/gi;
const CREDENTIAL_ASSIGNMENT = /(["']?[\w.-]*(?:api[_-]?key|token|authorization|cookie|secret|password|passwd|pwd)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s,;}]+)/gi;

/** Every spelling of the session's own credentials, removed. */
export function withoutSecrets(value: string, secrets: Secrets): string {
  let clean = value;
  for (const secret of secrets) if (secret) {
    for (const form of new Set([secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)])) {
      clean = clean.replaceAll(form, "[redacted]");
    }
  }
  return clean;
}

/** Authorization values and quoted or bare credential assignments. */
export function withoutCredentials(value: string): string {
  return value.replace(AUTHORIZATION_VALUE, "[redacted]").replace(CREDENTIAL_ASSIGNMENT, "$1[redacted]");
}

/** Remove the session's own credentials, URLs, header values and quoted
 * credential assignments as well as the shared redactor's token families. */
export function scrubCloudText(value: string, secrets: Secrets, limit: number): string {
  const clean = withoutSecrets(value, secrets).replace(AUTHORIZATION_VALUE, "[redacted]")
    .replace(/https?:\/\/[^\s<>"']+/gi, "[redacted-url]")
    .replace(CREDENTIAL_ASSIGNMENT, "$1[redacted]");
  return redactBounded(clean, limit).replace(/\p{Cc}+/gu, " ").trim();
}

/** Only the prose before a payload or header block is a diagnostic. An opening
 * markup delimiter also ends it, even in truncated HTML/XML. Discard that block
 * and everything after it, including folded headers and plain-text bodies.
 * Do this before flattening lines or selecting a bounded stderr tail,
 * which would lose the boundary and make payload bytes look like prose. */
export function cloudDiagnosticText(value: unknown, secrets: Secrets, limit: number): string {
  if (typeof value !== "string") return "";
  const boundary = value.search(/[\[{<]|\bHTTP\/\d(?:\.\d)?\b|\bheaders?\s*[:=]|(?:^|[\r\n]|[:;,])[ \t]*(?!(?:fatal|error|warning|hint)\s*:)[\w!#$%&'*+.^`|~-]+\s*:/im);
  const prose = (boundary < 0 ? value : value.slice(0, boundary)).trimEnd().replace(/[:;,]\s*$/, "");
  return scrubCloudText(prose, secrets, limit);
}

const ACCOUNT_LIMIT_CODES = ["usageLimitExceeded", "rateLimitExceeded", "accountLimitExceeded", "insufficientQuota", "sessionBudgetExceeded", "unauthorized"];
const CLOUD_LIMIT_CODES = ["cloudCapacityExceeded", "environmentTimeLimitExceeded", "environmentUnavailable", "serverOverloaded"];
// Only thread/start carries the stage's own model, effort and environment, so
// only its bad-request refusal proves a stage configuration error.
const CONFIGURATION_CODES: Record<string, string[]> = { "thread/start": ["badRequest"] };

type RpcError = { code?: unknown; message?: unknown; data?: { code?: unknown; codexErrorInfo?: unknown; retryAfterMs?: unknown; retryAfter?: unknown; retry_after?: unknown } };

/** Only an explicit slow-down counts; a spent quota is not one. */
function rpcThrottle(error: RpcError): HostedRpcRefusal["throttle"] {
  const info = error.data?.codexErrorInfo, nested = info && typeof info === "object" ? Object.values(info) : [];
  const codes = [error.code, error.data?.code, info, ...(info && typeof info === "object" ? Object.keys(info) : []),
    ...nested.map(value => value && typeof value === "object" ? (value as { httpStatusCode?: unknown }).httpStatusCode : undefined)];
  if (!codes.some(code => ["429", "rateLimitExceeded", "rate_limit_exceeded"].includes(String(code)))) return undefined;
  const { retryAfterMs: milliseconds, retryAfter, retry_after } = error.data ?? {}, seconds = retryAfter ?? retry_after;
  return { retryAfterMs: typeof milliseconds === "number" ? boundedWait(milliseconds)
    : typeof seconds === "number" ? boundedWait(seconds * 1000) : retryAfterMs(seconds, Date.now()) };
}

export function hostedRpcFailure(error: RpcError,
  context: { method?: string; secrets?: Secrets } = {}): HostedRpcRefusal {
  const info = error.data?.codexErrorInfo;
  const raw = error.data?.code ?? (info && typeof info === "object" && Object.keys(info).length === 1 ? Object.keys(info)[0] : info) ?? error.code;
  const code = raw === undefined || raw === null ? "" : String(raw);
  const identified = ACCOUNT_LIMIT_CODES.includes(code) || CLOUD_LIMIT_CODES.includes(code);
  if (!identified && context.method === "command/exec" && error.code === -32602 && typeof error.message === "string"
    && /^environment registry connect returned 409 Conflict: environment_offline(?:[:\s]|$)/.test(error.message.trim())) {
    return new HostedEnvironmentOffline();
  }
  if (!identified && context.method === "command/exec" && typeof error.message === "string"
    && /^environment registry connect returned 409 Conflict(?:$|:)/.test(error.message.trim())) {
    return new HostedRegistryConnectRefusal(false);
  }
  const refusal: HostedRefusalKind = ACCOUNT_LIMIT_CODES.includes(code) ? "account-limit"
    : CLOUD_LIMIT_CODES.includes(code) ? "cloud-limit"
    : context.method && CONFIGURATION_CODES[context.method]?.includes(code) ? "configuration"
    : "unknown";
  const category = refusal === "account-limit" || refusal === "cloud-limit" ? refusal : "invalid";
  // Codes and the method name are recorded only in a plain identifier form.
  const plain = (value: string) => /^-?[A-Za-z0-9_./-]{1,80}$/.test(value) && scrubCloudText(value, context.secrets ?? [], 80) === value;
  const rpc = typeof error.code === "number" && Number.isSafeInteger(error.code) ? String(error.code) : "";
  const summary = [context.method && plain(context.method) ? context.method : "",
    `code ${!code ? "none" : plain(code) ? code : "unrecognised"}`, rpc && rpc !== code ? `rpc ${rpc}` : "", `category ${refusal}`].filter(Boolean).join(", ");
  const message = cloudDiagnosticText(error.message, context.secrets ?? [], 600);
  const failure = new HostedRpcRefusal(`Codex Cloud RPC refused (${summary})${message ? `: ${message}` : ""}`, category, refusal);
  failure.throttle = rpcThrottle(error);
  return failure;
}

/** A non-zero exit of the pre-model lane branch fetch/checkout. The provider
 * accepted the command, so this is a Cloud preparation failure. */
export function hostedPreparationFailure(exitCode: unknown, stderr: unknown, secrets: Secrets): HostedCloudError {
  const exit = Number.isSafeInteger(exitCode) ? String(exitCode) : "unknown";
  // Keep payload boundaries and scrub credentials before cutting the tail.
  const scrubbed = cloudDiagnosticText(stderr, secrets, 65_536);
  const tail = scrubbed.length > 400 ? scrubbed.slice(-400).replace(/^\S*\s*/, "") : scrubbed;
  return new HostedCloudError(`Codex Cloud lane branch preparation failed (exit ${exit}, category preparation)${tail ? `: ${tail}` : ""}`, "cloud-limit", true);
}

export function hostedHttpFailure(status: number, retryAfter?: unknown): HostedCloudError {
  if (status === 429) return new HostedRateLimit("Codex Cloud handshake refused", "account-limit", retryAfterMs(retryAfter, Date.now()));
  return new HostedCloudError("Codex Cloud handshake refused",
    [401, 403, 429].includes(status) ? "account-limit"
      : [500, 502, 503, 504].includes(status) ? "unavailable" : "invalid");
}

/** A positive transport cause is required for retry. TLS, malformed payloads,
 * redirects, unknown failures and explicit refusals remain decisive. */
export function hostedNetworkFailure(error: unknown): HostedCloudError {
  if (error instanceof HostedCloudError) return error;
  const seen = new Set<unknown>();
  while (error && typeof error === "object" && !seen.has(error) && seen.size < 8) {
    seen.add(error);
    const cause = error as { code?: unknown; cause?: unknown };
    if (["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "EPIPE",
      "ConnectionClosed", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"].includes(String(cause.code))) {
      return new HostedCloudError("Codex Cloud catalogue transport unavailable", "unavailable");
    }
    error = cause.cause;
  }
  return new HostedCloudError("Codex Cloud catalogue refused", "invalid");
}
