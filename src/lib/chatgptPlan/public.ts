export const PLAN_USAGE_URL = "https://chatgpt.com/settings/usage";
export const CHATGPT_SETTINGS_URL = "https://chatgpt.com/settings";

/** `off` is the state `LLV_CHATGPT_PLAN_CLIENT_ID=off` asks for; the Keys row then draws nothing. */
export type PlanState = "off" | "off_staging" | "off_unsupported_platform" | "plan_limit" | "retry_later" | "not_connected" | "connecting" | "connected"
  | "plan_disabled" | "reconnect_required" | "error";

export type PlanFallback = "plan_limit" | "retry_later" | "not_eligible" | "request_invalid"
  | "policy_denied" | "credential_rejected" | "interrupted" | "reconnect_required"
  | "not_connected" | "plan_disabled";

export type PlanReason = PlanFallback | "declined" | "client_rejected" | "account_mismatch"
  | "registration_incomplete" | "credential_file" | "host_file" | "expired"
  | "busy" | "invalid_request" | "incomplete" | "stream_interrupted" | PasteRefusal;

/**
 * Why a pasted sign-in page address was refused. None of them uses the
 * pending attempt, so the person can paste again or start over.
 */
export type PasteRefusal = "paste_invalid" | "paste_other_attempt" | "paste_incomplete" | "paste_no_attempt";
export const PASTE_REFUSALS: readonly PasteRefusal[] = ["paste_invalid", "paste_other_attempt", "paste_incomplete", "paste_no_attempt"];
/** Longest pasted address the route reads; a real callback address is well under it. */
export const PASTE_LIMIT = 4_096;

export type PlanStatus = {
  state: PlanState;
  reason?: PlanReason;
  account?: { email: string };
  planModels?: { voiceBackend: boolean };
  revocationConfirmed?: boolean;
  acknowledged?: boolean;
  usageUrl?: typeof PLAN_USAGE_URL;
  authorizeUrl?: string;
  /** The pending attempt can still take its callback, including a pasted address. */
  awaitingCallback?: boolean;
  /** The current attempt's loopback callback port, for an SSH tunnel from the browser's computer. */
  callbackPort?: number;
  /**
   * The provider page of the attempt that waits, owner only. A remote page
   * opens no tab itself, so it offers this link, also after a reload.
   * `authorizeUrl` stays the retry page that every browser is offered.
   */
  pendingAuthorizeUrl?: string;
};

export type PlanBilling = { source: "plan" } | { source: "key"; reason: PlanFallback }
  | { source: "blocked"; reason: "policy_denied" | "not_eligible" };
