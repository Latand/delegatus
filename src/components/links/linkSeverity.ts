import type { TFunction } from "@/lib/i18n";

export type LinkSeverity = "ok" | "warning" | "blocking" | "error";

const BLOCKING = ["needs-access-key", "needs-remote-entry", "http-public", "open-to-internet", "host-rewritten", "tls-failure", "invalid-address"];
const REQUEST_ERRORS = ["save-conflict", "key-failed", "unavailable"];

/** Every code the address line can draw. Anything else is not a check state. */
export function isDrawnState(code: string | null | undefined): code is string {
  return code === "ok" || code === "unverified" || BLOCKING.includes(code ?? "") || REQUEST_ERRORS.includes(code ?? "");
}

export type HostSeen = { host: string | null; forwardedHost: string | null; forwardedProto: string | null; forwarded: string | null; unknown: string[] };

/** What a failed Host check recorded, when the saved check carries all of it. */
export function hostSeen(check: { code: string; expected?: unknown; seen?: unknown } | null | undefined): { expected: string; seen: HostSeen } | null {
  if (check?.code !== "host-rewritten" || typeof check.expected !== "string" || typeof check.seen !== "object" || check.seen === null) return null;
  const read = (key: keyof HostSeen) => { const value = (check.seen as Record<string, unknown>)[key]; return typeof value === "string" ? value : null; };
  const unknown = (check.seen as { unknown?: unknown }).unknown;
  return { expected: check.expected, seen: { host: read("host"), forwardedHost: read("forwardedHost"), forwardedProto: read("forwardedProto"), forwarded: read("forwarded"),
    unknown: Array.isArray(unknown) ? unknown.filter((key): key is string => typeof key === "string") : [] } };
}

/** Whether X-Forwarded-Host carries the address's name while Host carries
    another one. A Host with the right name and another port has lost nothing. */
export function forwardedNamesAddress(expected: string, seen: HostSeen): boolean {
  const name = (value: string) => value.trim().toLowerCase().replace(/:\d+$/, "");
  if (seen.forwardedHost === null || (seen.host !== null && name(seen.host) === name(expected))) return false;
  return name(seen.forwardedHost.split(",")[0]!) === name(expected);
}

/** How a check state reads. An unverified address only blocks linking when the
    local entry vouches for loopback callers (`localVouches`), which is the
    condition `mintCode` refuses it under; otherwise it is a warning. */
export function linkSeverity(code: string, localVouches: boolean | undefined): LinkSeverity {
  if (code === "ok") return "ok";
  if (code === "unverified") return localVouches === false ? "warning" : "blocking";
  if (BLOCKING.includes(code)) return "blocking";
  return "error";
}

/** Codes a first sync ends with, once the link itself was made. */
export const SYNC_ERRORS: ReadonlySet<string> = new Set(["malformed", "busy", "peer-failed", "local-busy", "local-failed", "sharing-changed"]);

/** The sentence for a link proposal that could not be made or did not end in a link. */
export function proposalErrorMessage(t: TFunction, error: string, detail?: string | null, ownLabel?: string | null): string {
  switch (error) {
    case "peer-old": return t("links.proposeError.peerOld");
    case "peer-not-ready": return t("links.proposeError.peerNotReady");
    case "rate-limited": return t("links.proposeError.rateLimited");
    case "cannot-share": return t("links.cannotShare");
    case "interrupted": return t("links.proposeError.interrupted");
    case "request-lost": return t("links.proposeError.requestLost");
    default: return connectErrorMessage(t, error, detail, ownLabel);
  }
}

/** The sentence for a failed connect. An unknown code is named, never swallowed.
    `ownLabel` is this machine's name, when the other one refused it. */
export function connectErrorMessage(t: TFunction, error: string, detail?: string | null, ownLabel?: string | null): string {
  switch (error) {
    case "label-taken": return t("links.error.labelTaken", { name: detail ?? "?" });
    case "own-label-taken": return t("links.error.ownLabelTaken", { own: ownLabel ?? "?", name: detail ?? "?" });
    case "invalid-code": return t("links.error.invalidCode");
    case "peer-open": return t("links.error.peerOpen");
    case "unreachable": return t("links.error.unreachable");
    case "version": return t("links.error.version");
    case "not-delegatus": return t("links.error.notDelegatus");
    case "already-linked": return t("links.error.alreadyLinked");
    case "code-spent": return t("links.error.codeSpent");
    case "rate-limited": return t("links.error.rateLimited");
    case "revoked": return t("links.error.revoked");
    case "store-changed": return t("links.error.storeChanged");
    case "grant-cleanup-needed": return t("links.error.grantCleanupNeeded");
    case "unauthorized": return t("links.error.unauthorized");
    case "http-public": return t("links.error.peerHttp");
    case "invalid-address": return t("links.error.peerAddress");
    case "owner-required": return t("links.error.ownerOnly");
    case "staging": return t("links.error.staging");
    case "unavailable": return t("links.state.unavailable");
    default: return t("links.error.other", { reason: error });
  }
}

const REQUEST_ANSWERS = ["owner-required", "staging", "revoked", "store-changed", "grant-cleanup-needed", "unauthorized"];

/** The sentence for a failed peer, grant, share or code action. A code the
    dialog has no sentence for reads as the generic "could not answer". */
export function requestErrorMessage(t: TFunction, error: string): string {
  if (error === "cannot-share") return t("links.cannotShare");
  return REQUEST_ANSWERS.includes(error) ? connectErrorMessage(t, error) : t("links.state.unavailable");
}

/** The limit or field a board exchange failed, in words, with the field's own
    name where there are no better ones. */
export function syncLimitName(t: TFunction, detail: string | null | undefined): string {
  if (!detail || detail === "peer-refusal") return t("links.syncLimit.unnamed");
  if (detail === "reply-bytes") return t("links.syncLimit.replyBytes");
  if (detail === "request-bytes") return t("links.syncLimit.requestBytes");
  if (detail === "task-rows") return t("links.syncLimit.taskRows");
  if (detail === "sync-calls") return t("links.syncLimit.syncCalls");
  if (detail === "shared" || detail.startsWith("shared-")) return t("links.syncLimit.shared", { field: detail });
  if (detail.startsWith("task-row.")) return t("links.syncLimit.taskRow", { field: detail.slice("task-row.".length) });
  return t("links.syncLimit.field", { field: detail });
}

/** The sentence under a peer row. The raw code never stands alone. `grant` is
    the accepting side, where the same code describes a request it served. */
export function peerErrorMessage(t: TFunction, error: string, name: string, detail?: string | null, side: "peer" | "grant" = "peer"): string {
  switch (error) {
    case "revoked": return t("links.error.revoked");
    case "malformed": return t(side === "grant" ? "links.grantError.malformed" : "links.peerError.malformed", { name, limit: syncLimitName(t, detail) });
    case "busy": return t(side === "grant" ? "links.grantError.busy" : "links.peerError.busy", { name });
    case "local-busy": return t("links.peerError.localBusy");
    case "peer-failed": return t(side === "grant" ? "links.grantError.failed" : "links.peerError.peerFailed", { name, cause: detail ?? "internal" });
    case "local-failed": return t("links.peerError.localFailed", { cause: detail ?? "internal" });
    case "sharing-changed": return t("links.peerError.sharingChanged", { name });
    case "not-delegatus":
    case "version": return t("links.peerError.version", { name });
    case "unreachable": return t("links.peerError.unreachable", { name });
    case "clock": return t("links.peerError.clock", { name });
    case "quota": return t("links.peerError.quota", { name });
    default: return t("links.peerError.other", { reason: error });
  }
}
