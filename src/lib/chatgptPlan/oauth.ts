import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import { CALLBACK, clientIdValid, configuredClientId, credentialStorageSupported, DYNAMIC_CLIENT, ISSUER, object, PLAN_SCOPE, RESOURCE, SCOPES } from "./constants";
import { PlanError } from "./errors";
import { hostId } from "./hostId";
import { validateIdentity } from "./idToken";
import { PlanOidc, readTokenSet } from "./oidc";
import { PASTE_LIMIT, type PlanReason } from "./public";
import { listPlanModels } from "./responses";
import { PlanStore, type Credentials } from "./store";

/** One authorization request's secrets and its exact redirect URI, kept in memory until a callback is accepted. */
type Listener = {
  state: string;
  nonce: string;
  verifier: string;
  /** `127.0.0.1:<port>`, the exact Host the callback must carry. */
  address: string;
  redirect: string;
  saved: Credentials | undefined;
  host: string;
  consent: boolean;
  mayRetry: boolean;
  /** The provider page that starts this request; unset until the redirect URI is known. */
  page?: string;
  /** Set by the first accepted callback, from the loopback listener or a pasted address. */
  accepted: boolean;
};
type Attempt = {
  abort: AbortController;
  timer: ReturnType<typeof setTimeout>;
  expiresAt: number;
  listener?: Listener;
  server?: Server;
  retryUrl?: string;
  refreshToken?: string;
  grantClientId?: string;
  grantCheckpoint?: Promise<void>;
  revocation?: Promise<boolean>;
  guard: () => boolean;
  configuredClientId: string;
  completion?: Promise<void>;
  exchangeStarted?: boolean;
  exchangeFinished?: boolean;
};
const random = () => randomBytes(32).toString("base64url");
const same = (a: string, b: string) => Buffer.byteLength(a) === Buffer.byteLength(b)
  && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const one = (params: URLSearchParams, name: string) => {
  const values = params.getAll(name);
  return values.length === 1 ? values[0] : undefined;
};

export class PlanOAuth {
  private attempt?: Attempt;
  private settling?: Attempt;
  reason?: PlanReason;
  get pending() { return !!this.attempt || !!this.settling; }
  get retryUrl() { return this.attempt?.retryUrl; }
  /** The provider page of the request that still waits, so its owner can open it again after the page that started it is gone. */
  get pendingPage(): string | undefined { return this.awaitingCallback ? this.attempt?.listener?.page : undefined; }
  /** True while a pending attempt can still take a callback, from its listener or pasted by the person. */
  get awaitingCallback() { return !!this.attempt?.listener && !this.attempt.listener.accepted; }
  /**
   * The port the pending attempt's loopback listener holds while it can still
   * take its callback. The redirect URI stays `http://127.0.0.1:<port>/auth/callback`;
   * a browser on another computer reaches it through `ssh -L <port>:127.0.0.1:<port>`.
   * A retry listens again, so the port is read per status, never kept.
   */
  get callbackPort(): number | undefined {
    const listener = this.attempt?.listener;
    if (!listener || listener.accepted) return undefined;
    const port = Number(listener.address.slice(listener.address.lastIndexOf(":") + 1));
    return Number.isInteger(port) && port > 0 && port < 65_536 ? port : undefined;
  }

  constructor(private readonly store: PlanStore, private readonly oidc: PlanOidc,
    private readonly now = Date.now, private readonly timeoutMs = 10 * 60_000, private readonly platform = process.platform) {}

  private closeListener(attempt: Attempt): void {
    const server = attempt.server;
    attempt.server = undefined;
    server?.close();
    server?.closeIdleConnections();
  }

  private settle(attempt: Attempt, reason?: PlanReason): void {
    if (this.attempt !== attempt) return;
    this.attempt = undefined;
    if (attempt.completion) this.settling = attempt;
    this.reason = reason;
    clearTimeout(attempt.timer);
    attempt.abort.abort();
    this.closeListener(attempt);
    if (attempt.refreshToken) void this.revokeGrant(attempt, attempt.refreshToken);
  }

  private revokeGrant(attempt: Attempt, token: string): Promise<boolean> {
    if (attempt.revocation) return attempt.revocation;
    attempt.revocation = this.performGrantRevocation(attempt, token);
    return attempt.revocation;
  }

  private async performGrantRevocation(attempt: Attempt, token: string): Promise<boolean> {
    await attempt.grantCheckpoint?.catch(() => undefined);
    let confirmed = false;
    try {
      const deadline = AbortSignal.timeout(10_000);
      const config = await this.oidc.configuration(deadline);
      const response = await this.oidc.http(config.revocation_endpoint, { method: "POST", redirect: "error", signal: deadline,
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: attempt.grantClientId ?? configuredClientId() ?? "", token, token_type_hint: "refresh_token" }) });
      confirmed = response.status === 200;
    } catch { confirmed = false; }
    try {
      await this.store.transaction("credentials", async () => {
        const row = await this.store.credentials();
        if (row?.pendingGrantRefresh !== token) return;
        this.store.write("credentials", { ...row, pendingGrantRefresh: confirmed ? undefined : token,
          pendingGrantClientId: confirmed ? undefined : attempt.grantClientId ?? row.pendingGrantClientId,
          pendingClientId: confirmed ? undefined : row.pendingClientId, revocationConfirmed: confirmed });
      });
    } catch { confirmed = false; }
    if (!confirmed) console.info("[chatgpt-plan] revocation-unconfirmed");
    return confirmed;
  }

  async cancel(): Promise<boolean> {
    const attempt = this.attempt ?? this.settling;
    if (attempt) {
      this.settle(attempt);
      await attempt.completion?.catch(() => undefined);
      if (attempt.refreshToken) await this.revokeGrant(attempt, attempt.refreshToken);
      if (attempt.exchangeStarted && !attempt.exchangeFinished) {
        await this.store.transaction("credentials", async () => {
          const row = await this.store.credentials();
          if (row?.clientId) this.store.write("credentials", { ...row, revocationConfirmed: false });
        }).catch(() => undefined);
        return false;
      }
    }
    this.reason = undefined;
    return !attempt || !attempt.refreshToken || await attempt.revocation === true;
  }

  private check(attempt: Attempt): void {
    if (attempt.abort.signal.aborted || !attempt.guard()) throw new PlanError("declined");
  }

  async start(consent: boolean, guard: () => boolean): Promise<string> {
    if (this.attempt) throw new PlanError("busy");
    if (!credentialStorageSupported(this.platform)) throw new PlanError("plan_disabled");
    const configured = configuredClientId();
    if (!configured || (configured !== DYNAMIC_CLIENT && !clientIdValid(configured))) throw new PlanError("plan_disabled");
    this.reason = undefined;
    const attempt: Attempt = {
      abort: new AbortController(), guard, configuredClientId: configured, expiresAt: this.now() + this.timeoutMs,
      timer: setTimeout(() => this.settle(attempt, "expired"), this.timeoutMs),
    };
    attempt.timer.unref();
    this.attempt = attempt;
    try {
      this.check(attempt);
      const saved = await this.store.credentials();
      if (consent && (!saved?.subject || saved.signedOut)) throw new PlanError("invalid_request");
      this.check(attempt);
      const host = await hostId(this.store);
      this.check(attempt);
      const url = await this.listen(attempt, saved, host, consent, true);
      console.info("[chatgpt-plan] sign-in-started");
      return url;
    } catch (error) {
      const failure = error instanceof PlanError ? error : new PlanError("retry_later");
      this.settle(attempt, failure.reason);
      throw failure;
    }
  }

  private async listen(attempt: Attempt, saved: Credentials | undefined, host: string, consent: boolean, mayRetry: boolean): Promise<string> {
    const config = await this.oidc.configuration(attempt.abort.signal);
    this.check(attempt);
    const listener: Listener = { state: random(), nonce: random(), verifier: random(), address: "", redirect: "",
      saved, host, consent, mayRetry, accepted: false };
    const { verifier } = listener;
    const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("Content-Security-Policy", "default-src 'none'");
      res.setHeader("Connection", "close");
      const reply = (status: number, message = "") => res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" }).end(message);
      const target = req.url;
      if (req.method !== "GET" || req.headers.host !== listener.address || !target || target.split("?")[0] !== CALLBACK) { reply(404); return; }
      const params = new URLSearchParams(target.slice(CALLBACK.length + 1));
      const received = one(params, "state");
      if (attempt.listener !== listener || listener.accepted || !received || !same(received, listener.state)) { reply(400); return; }
      reply(200, "Return to Delegatus. You can close this tab.");
      this.accept(attempt, listener, params);
    });
    attempt.server = server;
    server.maxConnections = 16;
    server.setTimeout(5_000, socket => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen({ host: "127.0.0.1", port: 0, signal: attempt.abort.signal }, () => {
        server.removeListener("error", reject);
        server.on("error", () => this.settle(attempt, "retry_later"));
        resolve();
      });
      // listen can close before its callback on cancellation.
      server.once("close", () => reject(new PlanError("declined")));
    });
    this.check(attempt);
    const bound = server.address();
    if (!bound || typeof bound === "string") throw new PlanError("retry_later");
    listener.address = `127.0.0.1:${bound.port}`;
    listener.redirect = `http://${listener.address}${CALLBACK}`;
    attempt.listener = listener;
    const url = new URL(config.authorization_endpoint);
    const dynamicRegistration = attempt.configuredClientId === DYNAMIC_CLIENT && !saved?.pendingClientId
      && (!saved || saved.registrationMode === "dynamic");
    url.search = new URLSearchParams({
      client_id: dynamicRegistration ? DYNAMIC_CLIENT : saved?.pendingClientId ?? saved?.clientId ?? attempt.configuredClientId,
      ...(dynamicRegistration ? { agent_name_hint: "Delegatus" } : {}),
      ext_agent_host_id: host, response_type: "code", redirect_uri: listener.redirect, resource: RESOURCE,
      scope: SCOPES, state: listener.state, nonce: listener.nonce, code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      ...(consent ? { prompt: "consent" } : {}),
    }).toString();
    listener.page = url.href;
    return url.href;
  }

  /** Takes the one callback an authorization request may have, whichever way it arrived. Synchronous, so two arrivals cannot both pass. */
  private accept(attempt: Attempt, listener: Listener, params: URLSearchParams): Promise<void> {
    listener.accepted = true;
    attempt.retryUrl = undefined;
    this.closeListener(attempt);
    const { saved, host, consent, mayRetry, nonce, verifier, redirect } = listener;
    const completion = this.complete(attempt, params, saved, host, consent, mayRetry, nonce, verifier, redirect);
    attempt.completion = completion;
    void completion.finally(() => { if (this.settling === attempt) this.settling = undefined; });
    return completion;
  }

  /**
   * Finishes the pending attempt from the address of the page the browser
   * reached after sign-in. When the browser runs on another computer, the
   * redirect to 127.0.0.1 lands on that computer and shows an error page; its
   * address carries the same `code`, `state` and `client_id` the listener
   * would have received. The address must name this attempt's exact redirect
   * URI and state, and is checked like a callback before anything is sent.
   * A refusal leaves the attempt pending. The address is never logged,
   * stored or returned.
   */
  async paste(address: unknown, guard: () => boolean): Promise<void> {
    const attempt = this.attempt;
    const listener = attempt?.listener;
    if (!attempt || !listener || listener.accepted) throw new PlanError("paste_no_attempt");
    if (this.now() >= attempt.expiresAt) {
      this.settle(attempt, "expired");
      throw new PlanError("paste_no_attempt");
    }
    if (typeof address !== "string" || address.length > PASTE_LIMIT) throw new PlanError("paste_invalid");
    const trimmed = address.trim();
    // Some address bars copy the address without its scheme.
    const text = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `http://${trimmed}`;
    let url: URL;
    try { url = new URL(text); } catch { throw new PlanError("paste_invalid"); }
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.pathname !== CALLBACK || url.username || url.password) {
      throw new PlanError("paste_invalid");
    }
    if (url.host !== listener.address) throw new PlanError("paste_other_attempt");
    // The exact redirect URI, as sent, with nothing rewritten by URL parsing.
    if (!text.startsWith(`${listener.redirect}?`)) throw new PlanError("paste_invalid");
    const params = new URLSearchParams(text.slice(listener.redirect.length + 1).split("#")[0]);
    const received = params.getAll("state");
    if (received.length === 0) throw new PlanError("paste_incomplete");
    if (received.length !== 1 || !same(received[0], listener.state)) throw new PlanError("paste_other_attempt");
    if (!params.has("error")) {
      if (!one(params, "code")) throw new PlanError("paste_incomplete");
      const issued = one(params, "client_id");
      if (this.dynamicRegistration(attempt, listener.saved) && (!issued || !clientIdValid(issued))) throw new PlanError("paste_incomplete");
    }
    if (!guard()) throw new PlanError("declined");
    if (this.attempt !== attempt || attempt.listener !== listener || listener.accepted) throw new PlanError("paste_no_attempt");
    console.info("[chatgpt-plan] address-pasted");
    await this.accept(attempt, listener, params);
  }

  private dynamicRegistration(attempt: Attempt, saved: Credentials | undefined): boolean {
    return attempt.configuredClientId === DYNAMIC_CLIENT && (!saved || saved.registrationMode === "dynamic");
  }

  private async complete(attempt: Attempt, params: URLSearchParams, saved: Credentials | undefined, host: string,
    consent: boolean, mayRetry: boolean, nonce: string, verifier: string, redirect: string): Promise<void> {
    try {
      this.check(attempt);
      if (params.has("error")) throw new PlanError("declined");
      const code = one(params, "code");
      const issued = one(params, "client_id");
      if (!code) throw new PlanError("registration_incomplete");
      const dynamicRegistration = this.dynamicRegistration(attempt, saved);
      if (saved && !dynamicRegistration && params.has("client_id") && issued !== saved.clientId) throw new PlanError("account_mismatch");
      if (!dynamicRegistration && !saved && attempt.configuredClientId !== DYNAMIC_CLIENT && params.has("client_id")
        && issued !== attempt.configuredClientId) throw new PlanError("account_mismatch");
      if (dynamicRegistration && !issued) throw new PlanError("registration_incomplete");
      const clientId = dynamicRegistration ? issued : saved?.pendingClientId ?? saved?.clientId ?? attempt.configuredClientId;
      if (!clientIdValid(clientId)) throw new PlanError("registration_incomplete");
      const candidate: Credentials = await this.store.transaction("credentials", async () => {
        const current = await this.store.credentials();
        this.check(attempt);
        if (current && saved && current.clientId !== saved.clientId && current.pendingClientId !== clientId) throw new PlanError("busy");
        if (current && !saved) throw new PlanError("busy");
        const next: Credentials = current
          ? { ...current, pendingClientId: clientId, ...(current.tokens ? {} : { pendingRegistration: true }),
            ...(!current.tokens && dynamicRegistration ? { registrationMode: "dynamic" as const } : { registrationMode: undefined }) }
          : { version: 1, issuer: ISSUER, clientId, savedAt: this.now(), pendingRegistration: true };
        this.store.write("credentials", next);
        return next;
      });
      saved = candidate;
      this.check(attempt);
      // Once the provider accepts the code, finish the bounded exchange so
      // its rotating grant can be checkpointed and revoked after cancellation.
      const exchangeDeadline = AbortSignal.timeout(15_000);
      attempt.exchangeStarted = true;
      const result = await this.oidc.exchange({ grant_type: "authorization_code", client_id: clientId,
        code, code_verifier: verifier, redirect_uri: redirect }, exchangeDeadline);
      attempt.exchangeFinished = true;
      const deadline = AbortSignal.any([attempt.abort.signal, AbortSignal.timeout(15_000)]);
      const refreshToken = object(result.body)?.refresh_token;
      if (typeof refreshToken === "string" && refreshToken.length > 0) {
        attempt.refreshToken = refreshToken;
        attempt.grantClientId = clientId;
        attempt.grantCheckpoint = this.store.transaction("credentials", async () => {
          const current = await this.store.credentials();
          if (current && (current.clientId === clientId || current.pendingClientId === clientId)) {
            saved = { ...current, pendingGrantClientId: clientId,
              pendingGrantRefresh: refreshToken, revocationConfirmed: false };
            this.store.write("credentials", saved);
          }
        });
        await attempt.grantCheckpoint;
        if (attempt.abort.signal.aborted) { await this.revokeGrant(attempt, refreshToken); return; }
      }
      this.check(attempt);
      if (result.code === "invalid_grant" && mayRetry) {
        const retryUrl = await this.listen(attempt, saved, host, consent, false);
        this.check(attempt);
        attempt.retryUrl = retryUrl;
        return;
      }
      if (result.code === "invalid_grant") throw new PlanError("reconnect_required");
      if (result.code === "invalid_client") throw new PlanError("client_rejected");
      if (result.status !== undefined) throw new PlanError(result.status >= 500 ? "retry_later" : "reconnect_required");
      const tokens = readTokenSet(result.body, this.now());
      const identity = await validateIdentity(this.oidc, tokens.idToken, clientId, this.now(), deadline, nonce);
      if (saved.subject && identity.subject !== saved.subject) throw new PlanError("account_mismatch");
      this.check(attempt);
      const models = tokens.scopes.includes(PLAN_SCOPE)
        ? await listPlanModels(this.oidc.http, tokens.accessToken, deadline).catch(() => undefined) : undefined;
      const acknowledged = saved.acknowledged;
      const previous = JSON.stringify(saved);
      await this.store.transaction("credentials", async () => {
        const current = await this.store.credentials();
        this.check(attempt);
        if (JSON.stringify(current) !== previous) throw new PlanError("busy");
        this.store.write("credentials", {
          version: 1, issuer: ISSUER, clientId, ...identity, tokens, models, grantId: random(),
          savedAt: this.now(), acknowledged, pendingGrantRefresh: undefined, revocationConfirmed: undefined,
          pendingGrantClientId: undefined, pendingClientId: undefined, registrationMode: undefined,
        } satisfies Credentials);
      });
      attempt.refreshToken = undefined;
      this.settle(attempt);
      console.info("[chatgpt-plan] connected");
    } catch (error) {
      if (this.attempt !== attempt) return;
      if (error instanceof PlanError && error.reason === "client_rejected") {
        await this.store.transaction("credentials", async () => {
          const current = await this.store.credentials();
          if (!current) return;
          if (current.pendingClientId === (saved?.pendingClientId ?? saved?.clientId) || current.clientId === (saved?.clientId ?? attempt.configuredClientId)) {
            this.store.write("credentials", { ...current, clientId: current.pendingClientId ?? current.clientId,
              pendingRegistration: undefined, pendingClientId: undefined, registrationMode: undefined,
              reconnect: current.tokens ? current.reconnect : "client_rejected" });
          }
        }).catch(() => undefined);
      } else if (saved?.pendingClientId) {
        await this.store.transaction("credentials", async () => {
          const current = await this.store.credentials();
          if (current && current.pendingClientId === saved?.pendingClientId) {
            this.store.write("credentials", { ...current, pendingClientId: undefined,
              registrationMode: current.tokens ? undefined : current.registrationMode });
          }
        }).catch(() => undefined);
      }
      this.settle(attempt, error instanceof PlanError ? error.reason : "retry_later");
      console.info("[chatgpt-plan] declined");
    }
  }
}
