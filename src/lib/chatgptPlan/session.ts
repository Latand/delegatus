import { setTimeout as delay } from "node:timers/promises";
import { isStagingMode } from "@/lib/staging";
import { clientIdValid, configuredClientId, credentialStorageSupported, DYNAMIC_CLIENT, PLAN_SCOPE, planEnabled } from "./constants";
import { PlanError, unusableRefresh } from "./errors";
import { validateIdentity } from "./idToken";
import { PlanOAuth } from "./oauth";
import { PlanOidc, readTokenSet } from "./oidc";
import { PLAN_USAGE_URL, type PlanStatus } from "./public";
import { streamPlanResponse, validatePlanRequest } from "./responses";
import { PlanStore, type Credentials } from "./store";

const REFRESH_WINDOW = 60_000;
const REFRESH_LIFETIME = 30 * 86_400_000;

export class PlanSession {
  readonly oauth: PlanOAuth;
  private signingOut = false;

  constructor(readonly store = new PlanStore(), private readonly oidc = new PlanOidc(), private readonly now = Date.now) {
    this.oauth = new PlanOAuth(store, oidc, now);
  }

  private unavailable(row: Credentials | undefined, model?: string) {
    if (isStagingMode() || this.signingOut || !row || row.signedOut || (row.pendingRegistration && !row.tokens)) return "not_connected";
    if (row.reconnect || (row.tokens && row.tokens.refreshedAt + REFRESH_LIFETIME <= this.now())) return "reconnect_required";
    if (row.planPauseUntil && row.planPauseUntil > this.now()) return row.planPauseReason ?? "plan_limit";
    if (row.planRestriction) return "plan_disabled";
    if (!row.tokens) return "not_connected";
    if (!row.tokens.scopes.includes(PLAN_SCOPE) && !row.pendingRotation) return "plan_disabled";
    if (model && row.models && !row.models.includes(model)) return "plan_disabled";
    return undefined;
  }

  /**
   * Whether the browser runs on this machine is never decided here: a proxy
   * can rewrite Host to 127.0.0.1. While an attempt waits for its callback the
   * owner's answer says so, and the row offers the paste field either way.
   */
  async status(model: string, owner: boolean): Promise<PlanStatus> {
    if (!planEnabled()) return { state: "off" };
    if (isStagingMode()) return { state: "off_staging" };
    if (!credentialStorageSupported()) return { state: "off_unsupported_platform" };
    try {
      const wasChanging = this.oauth.pending || this.signingOut;
      const row = await this.store.credentials();
      const unavailable = this.unavailable(row);
      const reason = owner ? this.oauth.reason ?? row?.reconnect ?? row?.planRestriction : undefined;
      let state: PlanStatus["state"] = unavailable ?? (row?.pendingRotation ? "reconnect_required" : "connected");
      // A read already in flight when the callback settles can still hold the
      // pending registration. Keep polling once so the page sees the commit.
      if (wasChanging || this.oauth.pending || this.signingOut) state = "connecting";
      else if (reason === "client_rejected" || reason === "account_mismatch" || reason === "reconnect_required") state = "reconnect_required";
      if (!owner) return { state };
      return { state, reason, acknowledged: row?.acknowledged === true, usageUrl: PLAN_USAGE_URL,
        ...(row?.email && !row.signedOut ? { account: { email: row.email } } : {}),
        ...(row?.models && !row.signedOut ? { planModels: { voiceBackend: row.models.includes(model) } } : {}),
        revocationConfirmed: row?.revocationConfirmed,
        authorizeUrl: this.oauth.retryUrl,
        ...(state === "connecting" && this.oauth.awaitingCallback ? { awaitingCallback: true, callbackPort: this.oauth.callbackPort, pendingAuthorizeUrl: this.oauth.pendingPage } : {}) };
    } catch (error) {
      return owner ? { state: "error", reason: error instanceof PlanError ? error.reason : "credential_file" } : { state: "error" };
    }
  }

  async eligible(model: string): Promise<boolean> {
    if (isStagingMode() || this.signingOut || !planEnabled() || !credentialStorageSupported()) return false;
    try {
      const row = await this.store.credentials();
      return !this.unavailable(row, model);
    } catch { return false; }
  }

  async voiceBilling(model: string): Promise<"plan" | "policy_denied" | "not_eligible" | undefined> {
    if (isStagingMode() || !planEnabled() || !credentialStorageSupported()) return undefined;
    try {
      const row = await this.store.credentials();
      if (row?.planRestriction === "policy_denied") return "policy_denied";
      if (row?.planRestriction === "not_eligible") return "not_eligible";
      return this.unavailable(row, model) ? undefined : "plan";
    } catch { return undefined; }
  }

  private requireConnection(row: Credentials | undefined, model: string): asserts row is Credentials & {
    tokens: NonNullable<Credentials["tokens"]> & { refreshToken: string };
  } {
    const reason = this.unavailable(row, model);
    if (reason) throw new PlanError(reason);
    if (!row?.tokens?.refreshToken) throw new PlanError("not_connected");
  }

  private reconnect(row: Credentials, reason: "reconnect_required" | "client_rejected"): never {
    this.store.write("credentials", { ...row, tokens: undefined, pendingRotation: undefined, reconnect: reason });
    throw new PlanError("reconnect_required");
  }

  private async access(model: string, signal: AbortSignal, owner: () => boolean): Promise<string> {
    if (isStagingMode() || this.signingOut) throw new PlanError("not_connected");
    const row = await this.store.credentials();
    this.requireConnection(row, model);
    signal.throwIfAborted();
    if (!row.pendingRotation && row.tokens.expiresAt > this.now() + REFRESH_WINDOW) return row.tokens.accessToken;
    // An admitted refresh must checkpoint a rotation even if the voice turn ends.
    // Before admission the caller can still cancel without consuming the token.
    try {
      return await this.store.transaction("credentials", async () => {
        let current = await this.store.credentials();
        this.requireConnection(current, model);
        if (!owner()) throw new PlanError("plan_disabled");
        signal.throwIfAborted();
        const now = this.now();
        if (!current.pendingRotation && current.tokens.expiresAt > now
          && (current.tokens.expiresAt > now + REFRESH_WINDOW || current.tokens.refreshToken !== row.tokens.refreshToken)) {
          return current.tokens.accessToken;
        }
        const deadline = AbortSignal.timeout(15_000);
        if (!current.pendingRotation) {
          const earliest = current.tokens.earliestRefreshAt ?? 0;
          if (earliest > now) {
            if (current.tokens.expiresAt > now) return current.tokens.accessToken;
            throw new PlanError("retry_later");
          }
          const result = await this.oidc.exchange({ grant_type: "refresh_token", client_id: current.clientId,
            refresh_token: current.tokens.refreshToken }, deadline);
          if (result.code === "invalid_client") return this.reconnect(current, "client_rejected");
          if (result.code && unusableRefresh.has(result.code)) return this.reconnect(current, "reconnect_required");
          if (result.status !== undefined) throw new PlanError("retry_later");
          let tokens;
          try { tokens = readTokenSet(result.body, this.now(), current.tokens); }
          catch { return this.reconnect(current, "reconnect_required"); }
          current = { ...current, tokens, pendingRotation: result.body?.id_token ? true : undefined, savedAt: this.now() };
          this.store.write("credentials", current);
        }
        if (current.pendingRotation) {
          try {
            const tokens = current.tokens!;
            const identity = await validateIdentity(this.oidc, tokens.idToken, current.clientId, tokens.refreshedAt, deadline);
            if (identity.subject !== current.subject) throw new PlanError("reconnect_required");
            current = { ...current, ...identity, pendingRotation: undefined };
            this.store.write("credentials", current);
          } catch (error) {
            if (error instanceof PlanError && error.reason === "reconnect_required") return this.reconnect(current, "reconnect_required");
            throw new PlanError("retry_later");
          }
        }
        this.requireConnection(current, model);
        if (current.tokens.expiresAt <= this.now()) throw new PlanError("retry_later");
        return current.tokens.accessToken;
      }, 15_000);
    } catch (error) {
      throw error instanceof PlanError ? error : new PlanError("retry_later");
    }
  }

  async respond(body: Record<string, unknown> & { model: string }, signal: AbortSignal, owner: () => boolean) {
    if (!planEnabled() || !credentialStorageSupported()) throw new PlanError("plan_disabled");
    validatePlanRequest(body);
    if (!owner()) throw new PlanError("plan_disabled");
    const grantAtAdmission = await this.store.credentials();
    const grantIdentity = grantAtAdmission && (grantAtAdmission.grantId ?? `${grantAtAdmission.clientId}\0${grantAtAdmission.subject ?? ""}`);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
    const accessToken = await this.access(body.model, deadline, owner);
    if (!owner()) throw new PlanError("plan_disabled");
    if (this.signingOut) throw new PlanError("not_connected");
    try { return await streamPlanResponse(this.oidc.http, accessToken, body, deadline); }
    catch (error) {
      const reason = error instanceof PlanError ? error.reason : "interrupted";
      if (reason === "not_eligible" || reason === "request_invalid" || reason === "policy_denied" || reason === "plan_limit" || reason === "retry_later") {
        const pause = reason === "plan_limit" ? 60 * 60_000 : 30_000;
        await this.store.transaction("credentials", async () => {
          const current = await this.store.credentials();
          const currentIdentity = current?.grantId ?? (current && `${current.clientId}\0${current.subject ?? ""}`);
          if (current?.tokens && !current.signedOut && currentIdentity === grantIdentity) {
            if (reason === "not_eligible" || reason === "request_invalid" || reason === "policy_denied") {
              this.store.write("credentials", { ...current, planRestriction: reason });
              return;
            }
            const proposed = this.now() + pause;
            const keepExisting = (current.planPauseUntil ?? 0) > proposed;
            this.store.write("credentials", { ...current,
              planPauseUntil: keepExisting ? current.planPauseUntil : proposed,
              planPauseReason: keepExisting ? current.planPauseReason : reason,
            });
          }
        }).catch(() => undefined);
      }
      throw error;
    }
  }

  start(consent: boolean, guard: () => boolean): Promise<string> {
    if (this.signingOut) throw new PlanError("busy");
    return this.oauth.start(consent, guard);
  }

  paste(address: unknown, guard: () => boolean): Promise<void> {
    if (this.signingOut) throw new PlanError("busy");
    return this.oauth.paste(address, guard);
  }

  async replaceRejectedRegistration(clientId: string, guard: () => boolean): Promise<void> {
    if (!planEnabled()) throw new PlanError("plan_disabled");
    const dynamic = clientId === DYNAMIC_CLIENT && configuredClientId() === DYNAMIC_CLIENT;
    if ((!dynamic && !clientIdValid(clientId)) || configuredClientId() !== clientId) throw new PlanError("invalid_request");
    await this.store.transaction("credentials", async () => {
      const row = await this.store.credentials();
      if (!guard()) throw new PlanError("declined");
      if (row?.reconnect !== "client_rejected" || row.tokens) throw new PlanError("invalid_request");
      this.store.write("credentials", { version: 1, issuer: row.issuer, clientId: dynamic ? row.clientId : clientId, savedAt: this.now(),
        pendingRegistration: true, ...(dynamic ? { registrationMode: "dynamic" as const } : {}) });
    });
  }

  async acknowledge(guard: () => boolean): Promise<void> {
    await this.store.transaction("credentials", async () => {
      const row = await this.store.credentials();
      if (!guard()) throw new PlanError("declined");
      if (row?.tokens && !this.unavailable(row)) this.store.write("credentials", { ...row, acknowledged: true });
    });
  }

  async signOut(guard: () => boolean): Promise<boolean> {
    if (this.signingOut) throw new PlanError("busy");
    if (!guard()) throw new PlanError("declined");
    this.signingOut = true;
    const oauthWasPending = this.oauth.pending;
    try {
      const exchangeRevoked = await this.oauth.cancel();
      return await this.store.transaction("credentials", async () => {
        const row = await this.store.credentials();
        if (!guard()) throw new PlanError("declined");
        if (!row) return exchangeRevoked && !oauthWasPending;
        const refreshTokens = [...new Map([
          ...(row.tokens?.refreshToken ? [[row.tokens.refreshToken, row.clientId] as const] : []),
          ...(row.pendingGrantRefresh ? [[row.pendingGrantRefresh, row.pendingGrantClientId ?? row.pendingClientId ?? row.clientId] as const] : []),
        ]).entries()];
        // The durable sign-out removes the tokens before network I/O. A
        // process stop here leaves only the remote-revocation uncertainty.
        const signedOut: Credentials = { ...row, signedOut: true, tokens: undefined, pendingRotation: undefined,
          pendingRegistration: undefined, pendingGrantRefresh: undefined, reconnect: undefined,
          pendingGrantClientId: undefined, pendingClientId: undefined, registrationMode: undefined,
          revocationConfirmed: refreshTokens.length || oauthWasPending ? false : row.revocationConfirmed ?? true };
        this.store.write("credentials", signedOut);
        const results = await Promise.all(refreshTokens.map(([token, clientId]) => this.revoke(clientId, token)));
        const confirmed = refreshTokens.length || oauthWasPending
          ? exchangeRevoked && results.length === refreshTokens.length && results.every(Boolean)
          : row.revocationConfirmed ?? true;
        if (refreshTokens.length || oauthWasPending || row.revocationConfirmed !== confirmed) this.store.write("credentials", { ...signedOut,
          pendingGrantRefresh: undefined, revocationConfirmed: confirmed });
        console.info(confirmed ? "[chatgpt-plan] signed-out" : "[chatgpt-plan] revocation-unconfirmed");
        return confirmed;
      });
    } finally {
      this.signingOut = false;
    }
  }

  private async revoke(clientId: string, token: string): Promise<boolean> {
    const deadline = AbortSignal.timeout(10_000);
    for (const wait of [0, 300, 1_000]) {
      try {
        if (wait) await delay(wait, undefined, { signal: deadline });
        const config = await this.oidc.configuration(deadline);
        const response = await this.oidc.http(config.revocation_endpoint, {
          method: "POST", redirect: "error", signal: AbortSignal.any([deadline, AbortSignal.timeout(2_500)]),
          body: new URLSearchParams({ token, token_type_hint: "refresh_token", client_id: clientId }),
        });
        void response.body?.cancel().catch(() => undefined);
        if (response.status === 200) return true;
        if (response.status < 500) return false;
      } catch {
        if (deadline.aborted) return false;
      }
    }
    return false;
  }
}

const globals = globalThis as typeof globalThis & { __delegatusChatGPTPlan?: PlanSession };
export function chatgptPlan(): PlanSession {
  return globals.__delegatusChatGPTPlan ??= new PlanSession();
}
