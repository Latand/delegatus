import type { TFunction } from "@/lib/i18n";

/* The relay's codes in words, for its settings and for its chats in the sidebar. */

const ERROR_KEYS: Record<string, Parameters<TFunction>[0]> = {
  invalid_address: "externalRelay.error.invalidAddress",
  http_public: "externalRelay.error.httpPublic",
  unreachable: "externalRelay.error.unreachable",
  unavailable: "externalRelay.error.unavailable",
  malformed: "externalRelay.error.malformed",
  too_large: "externalRelay.error.malformed",
  cross_origin: "externalRelay.error.crossOrigin",
  invalid_api_path: "externalRelay.error.crossOrigin",
  unsupported_version: "externalRelay.error.version",
  owner_changed: "externalRelay.error.ownerChanged",
  not_found: "externalRelay.error.notFound",
  staging: "externalRelay.error.staging",
  operator_only: "externalRelay.error.operatorOnly",
  owner_required: "externalRelay.error.operatorOnly",
  rate_limited: "externalRelay.error.rateLimited",
  refused_here: "externalRelay.error.refusedHere",
  local_error: "externalRelay.error.local",
  clone_daily_limit: "externalRelay.error.cloneDailyLimit",
  clone_create_unsupported: "externalRelay.error.cloneUnsupported",
  clone_setup_pending: "externalRelay.error.cloneSetupPending",
  photo_unreadable: "externalRelay.error.photoUnreadable",
  photo_too_large: "externalRelay.error.photoTooLarge",
  avatars_unreadable: "externalRelay.error.avatarsUnreadable",
};
export function relayErrorText(t: TFunction, code: string): string {
  const key = ERROR_KEYS[code];
  return key ? t(key) : t("externalRelay.error.other", { code });
}

const REASON_KEYS: Record<string, Parameters<TFunction>[0]> = {
  invalid_request: "externalRelay.reason.invalidRequest",
  unsupported_kind: "externalRelay.reason.invalidRequest",
  not_configured: "externalRelay.reason.notConfigured",
  disabled: "externalRelay.reason.disabled",
  busy: "externalRelay.reason.busy",
  no_capacity: "externalRelay.reason.noCapacity",
  profile_error: "externalRelay.reason.profileError",
  invalid_answer: "externalRelay.reason.invalidAnswer",
  agent_error: "externalRelay.reason.agentError",
  hard_cap: "externalRelay.reason.hardCap",
  profile_violation: "externalRelay.reason.profileViolation",
  install_restarted: "externalRelay.reason.installRestarted",
  member_limit: "externalRelay.reason.memberLimit",
};
/** `answered`, `declined:<reason>`, `failed:<reason>`, `lease_lost`, `local_error` or `targets:<error code>`, as the poller records it. */
export function outcomeText(t: TFunction, outcome: string): string {
  const [kind, reason] = outcome.split(":");
  if (kind === "targets") return t("externalRelay.outcome.targets", { reason: relayErrorText(t, reason ?? "") });
  if (kind === "compacted" && ["compacted", "started_fresh", "nothing_to_compact"].includes(reason ?? "")) return t(`externalRelay.compact.${reason}` as Parameters<TFunction>[0]);
  if (kind === "owner_stop_pending") return t("externalRelay.outcome.ownerStopPending");
  if (kind === "answered") return t("externalRelay.outcome.answered");
  if (kind === "failure_notice") return t("externalRelay.outcome.failureNotice");
  if (kind === "lease_lost") return t("externalRelay.outcome.leaseLost");
  if (kind === "local_error") return t("externalRelay.outcome.localError");
  if (kind === "declined" && reason === "handoff") return t("externalRelay.outcome.handoff");
  const why = reason ? (REASON_KEYS[reason] ? t(REASON_KEYS[reason]!) : reason) : "";
  return t(kind === "declined" ? "externalRelay.outcome.declined" : "externalRelay.outcome.failed", { reason: why });
}
