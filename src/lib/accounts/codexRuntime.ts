import fs from "node:fs";
import path from "node:path";

import { listCodexAccounts, UnknownAccountError, type CodexAccount } from "./codex";
import { accountProbeIdentity, accountProbeSnapshot, AccountMutationBusyError, withAccountMutationLock, withAccountMutationLockAsync } from "./accountMutation";
import { showAccountAfterSignIn, signedInAccountIsHidden } from "./inactiveAccounts";
import { assertLegatusEffect } from "@/lib/orchestrator/legatusExecution";
import { statePath } from "../configDir";
import { accountsCollectionRevision, CODEX_ACCOUNTS_SOURCE, CODEX_LOGIN_SOURCE, readAccountSource, writeAccountSource } from "./accountsStore";
import {
  CodexAppServerClient,
  type AppServerAccountRead,
  type AppServerRateLimits,
  type AppServerResetCreditOutcome,
  type AppServerResetCredits,
  type DeviceCodeChallenge,
} from "./codexAppServer";
import type { AppServerEnvelope } from "./codexAppServerProtocol";

/** Authentication is only asserted after `account/read`; attempt state is a
 * separate recoverable record for device-login supervision. */
export type ManagedLoginState = "pending" | "completed" | "failed" | "stale" | "cancelled" | "idle" | "authenticated";
export type PersistedAttemptState = Exclude<ManagedLoginState, "idle" | "authenticated">;

export interface ManagedLoginAttempt {
  accountId: string;
  loginId: string;
  verificationUrl: string;
  userCode: string;
  startedAt: number;
}

export interface ManagedLoginSnapshot {
  /** Allowlisted persisted failure code; never raw provider output. */
  reason?: AttemptReason;
  state: ManagedLoginState;
  attemptState: PersistedAttemptState | null;
  deviceAuth: { url: string; code: string } | null;
}

export interface ManagedCodexRuntimeOptions {
  startClient?: (home: string) => Promise<CodexAppServerClient>;
  observeSignedIn?: (accountId: string) => Promise<void>;
  now?: () => number;
  stateFile?: string;
}

export interface CodexQuotaProbe {
  account: AppServerAccountRead;
  rateLimits: AppServerRateLimits;
  /** Usage-limit reset credits reported beside the limits (issue #1373). */
  resetCredits: AppServerResetCredits | null;
  /** See `AppServerRateLimitsRead.limitReached`. */
  limitReached?: boolean;
  authenticated: boolean;
  envelope: AppServerEnvelope | null;
}

/** One redemption attempt (issue #1373): the reading taken just before, the
    backend's answer, and the reading taken right after so the new window is
    visible without a second round trip. `after` is null when the backend
    answered and only that second reading failed. `refusedLocally` marks the
    case where the pre-read showed no available credit and nothing was sent. */
export interface CodexResetCreditRedemption {
  outcome: AppServerResetCreditOutcome;
  refusedLocally: boolean;
  before: CodexQuotaProbe;
  after: CodexQuotaProbe | null;
}

/** Told directly before the one request that can spend a credit. `sending`
    throws to stop it; `withdrawn` says it was stopped after all. Any other
    failure leaves the attempt open: the backend may have spent the credit. */
export interface CodexResetCreditAttemptPort {
  sending(before: CodexQuotaProbe): Promise<void>;
  withdrawn(): Promise<void>;
}

type AttemptReason = "child-died" | "login-unsuccessful" | "cancelled" | "viewer-restarted" | "account-read-failed" | "start-failed";

interface PersistedAttempt {
  accountId: string;
  generation: number;
  state: PersistedAttemptState;
  startedAt: number;
  updatedAt: number;
  reason: AttemptReason | null;
}

interface StoredAttempts {
  version: 1;
  attempts: Record<string, PersistedAttempt>;
}

interface ActiveAttempt extends PersistedAttempt {
  home: string;
  client: CodexAppServerClient | null;
  loginId: string | null;
  verificationUrl: string | null;
  userCode: string | null;
  startPromise: Promise<ManagedLoginAttempt>;
  observingSignedIn?: boolean;
}

function canonicalHome(home: string): string {
  const resolved = path.resolve(home);
  try { return fs.realpathSync(resolved); } catch { return resolved; }
}

/** Whether this installation records a Codex registry at all. An installation
    that has never had one trusts the account it was handed; since #1870 that is
    a collection with no registry rows rather than a pathname with no file. */
function codexRegistryRecorded(): boolean {
  const read = readAccountSource(CODEX_ACCOUNTS_SOURCE);
  if (read.kind === "collection") return read.body !== undefined;
  if (read.kind === "gap") return true;
  try { fs.lstatSync(statePath("codex-accounts.json")); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function currentCodexAccount(account: CodexAccount): CodexAccount {
  if (!codexRegistryRecorded()) return account;
  const current = listCodexAccounts().find((candidate) => candidate.id === account.id);
  if (!current || current.kind !== account.kind || canonicalHome(current.home) !== canonicalHome(account.home)) {
    throw new UnknownAccountError(account.id);
  }
  return current;
}

function safeStoredAttempt(value: unknown): value is PersistedAttempt {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<PersistedAttempt>;
  return typeof item.accountId === "string" && typeof item.generation === "number" &&
    typeof item.startedAt === "number" && typeof item.updatedAt === "number" &&
    (item.state === "pending" || item.state === "completed" || item.state === "failed" || item.state === "stale" || item.state === "cancelled") &&
    (item.reason === null || item.reason === "child-died" || item.reason === "login-unsuccessful" || item.reason === "cancelled" || item.reason === "viewer-restarted" || item.reason === "account-read-failed" || item.reason === "start-failed");
}

/* Device-login attempts are the `accounts` collection of state.sqlite (#1870,
   slice 7), one row per canonical CODEX_HOME. `file` names the store's
   directory; a store this process cannot read reports no attempt, the way an
   absent or damaged file always did. */
function readStoredAttempts(file: string): Map<string, PersistedAttempt> {
  try {
    const read = readAccountSource(CODEX_LOGIN_SOURCE, path.dirname(file));
    const parsed = (read.kind === "collection"
      ? read.body ?? {}
      : JSON.parse(fs.readFileSync(file, "utf8"))) as Partial<StoredAttempts>;
    if (parsed.version !== 1 || !parsed.attempts || typeof parsed.attempts !== "object") return new Map();
    return new Map(Object.entries(parsed.attempts).filter((entry): entry is [string, PersistedAttempt] => safeStoredAttempt(entry[1])));
  } catch {
    return new Map();
  }
}

/**
 * Supervises one device-login child per canonical CODEX_HOME. Persistent state
 * deliberately contains no challenge, login id, token, or auth-file contents.
 */
export class ManagedCodexRuntime {
  private readonly active = new Map<string, ActiveAttempt>();
  private records: Map<string, PersistedAttempt>;
  private readonly pendingRecords = new Map<string, PersistedAttempt>();
  private recordDrain: Promise<void> | null = null;
  private recordRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private recordRetryAttempt = 0;
  private readonly startClient: (home: string, profile?: "quota") => Promise<CodexAppServerClient>;
  private readonly now: () => number;
  private readonly observeSignedIn: (accountId: string) => Promise<void>;
  private readonly stateFile: string;

  constructor(options: ManagedCodexRuntimeOptions = {}) {
    const start = options.startClient;
    this.startClient = start ? home => start(home)
      : (home, protocolProfile) => CodexAppServerClient.start({ home, protocolProfile });
    this.observeSignedIn = options.observeSignedIn ?? (async (accountId) => {
      const { refreshAccountLimits } = await import("@/lib/accounts/liveLimits");
      await refreshAccountLimits("codex", accountId, { phase: "login-complete" });
      /* An account an install transfer brought settles its checklist row, without
       holding up the login's own completion. */
      const { settleImportedAccountSignIn } = await import("@/lib/transfer/accounts");
      void settleImportedAccountSignIn("codex", accountId).catch(() => {});
    });
    this.now = options.now ?? (() => Date.now());
    this.stateFile = options.stateFile ?? statePath("codex-login-attempts.json");
    this.records = readStoredAttempts(this.stateFile);
  }

  async startLogin(account: CodexAccount): Promise<ManagedLoginAttempt> {
    return this.beginLogin(account, false);
  }

  /** Replaces a stranded attempt for an existing managed account. */
  async retryLogin(account: CodexAccount): Promise<ManagedLoginAttempt> {
    return this.beginLogin(account, true);
  }

  /* Main, the legacy home, signs in the same way (#2166, newcomer audit F19):
     a device login into its own CODEX_HOME. Before, its only path was a
     terminal, and a newcomer could reach sign-in only by adding a second,
     labelled account. */
  private beginLogin(account: CodexAccount, replace: boolean): Promise<ManagedLoginAttempt> {
    this.records = readStoredAttempts(this.stateFile);
    const home = canonicalHome(account.home);
    const existing = this.active.get(home);
    if (existing && !replace) return existing.startPromise;

    const previous = existing ?? null;
    const recorded = this.records.get(home);
    const now = this.now();
    const generation = Math.max(recorded?.generation ?? 0, previous?.generation ?? 0) + 1;
    // This reservation happens before the first await. Concurrent callers share
    // this promise and therefore own one child and one challenge deterministically.
    const attempt = {
      accountId: account.id,
      generation,
      state: "pending" as const,
      startedAt: now,
      updatedAt: now,
      reason: null,
      home,
      client: null,
      loginId: null,
      verificationUrl: null,
      userCode: null,
      startPromise: null as unknown as Promise<ManagedLoginAttempt>,
    } satisfies Omit<ActiveAttempt, "startPromise"> & { startPromise: Promise<ManagedLoginAttempt> };
    this.active.set(home, attempt);
    this.record(home, attempt);
    attempt.startPromise = this.launch(account, attempt, previous);
    return attempt.startPromise;
  }

  private async launch(account: CodexAccount, attempt: ActiveAttempt, previous: ActiveAttempt | null): Promise<ManagedLoginAttempt> {
    if (previous) await this.stopSuperseded(previous);
    try {
      const client = await this.startClient(account.home);
      if (!this.owns(attempt)) {
        client.close();
        throw new Error("a newer managed login owns this Codex home");
      }
      attempt.client = client;
      client.onLifecycle((event) => {
        if (event.type === "failed") this.settle(attempt, "failed", "child-died", false);
      });
      client.onNotification((notification) => {
        if (notification.method !== "account/login/completed" || !isCompletion(notification.params, attempt.loginId)) return;
        if (!notification.params.success) this.settle(attempt, "failed", "login-unsuccessful", true);
        else if (this.owns(attempt) && !attempt.observingSignedIn) {
          attempt.observingSignedIn = true;
          void this.completeSignedIn(attempt);
        }
      });
      const challenge = await client.startDeviceLogin();
      if (!this.owns(attempt)) {
        client.close();
        throw new Error("a newer managed login owns this Codex home");
      }
      attempt.loginId = challenge.loginId;
      attempt.verificationUrl = challenge.verificationUrl;
      attempt.userCode = challenge.userCode;
      return publicAttempt(attempt);
    } catch (error) {
      this.settle(attempt, "failed", "start-failed", true);
      throw error;
    }
  }

  private async completeSignedIn(attempt: ActiveAttempt): Promise<void> {
    /* A hidden account signed in from the «Неактивні» group returns to work at once. */
    if (signedInAccountIsHidden("codex", attempt.accountId)) await showAccountAfterSignIn("codex", attempt.accountId);
    try { await this.observeSignedIn(attempt.accountId); }
    catch { console.warn("Codex login completed, but its account observation failed"); }
    if (this.owns(attempt)) this.settle(attempt, "completed", null, true);
  }

  async cancelLogin(accountId: string): Promise<boolean> {
    const active = [...this.active.values()].find((attempt) => attempt.accountId === accountId);
    if (active) {
      await this.cancelAttempt(active, "cancelled");
      return true;
    }
    this.records = readStoredAttempts(this.stateFile);
    const stored = [...this.records.entries()].find(([, attempt]) => attempt.accountId === accountId);
    if (!stored) return false;
    this.record(stored[0], { ...stored[1], state: "cancelled", updatedAt: this.now(), reason: "cancelled" });
    return true;
  }

  private async cancelAttempt(attempt: ActiveAttempt, reason: AttemptReason): Promise<void> {
    if (!this.owns(attempt)) return;
    const client = attempt.client;
    this.settle(attempt, "cancelled", reason, false);
    if (!client) {
      await attempt.startPromise.catch(() => undefined);
      return;
    }
    if (!attempt.loginId) {
      client.close();
      await attempt.startPromise.catch(() => undefined);
      return;
    }
    try { await client.cancelLogin(attempt.loginId); } catch { /* closing the child finalizes the cancellation */ }
    finally { client.close(); }
  }

  /** A replacement already owns the map slot, so the usual generation fence
   * must not prevent its predecessor from being reaped. Its persisted record
   * is intentionally left alone: the newer generation is authoritative. */
  private async stopSuperseded(attempt: ActiveAttempt): Promise<void> {
    const client = attempt.client;
    if (!client || !attempt.loginId) {
      client?.close();
      return;
    }
    try { await client.cancelLogin(attempt.loginId); } catch { /* close below completes supersession */ }
    finally { client.close(); }
  }

  async loginSnapshot(account: CodexAccount): Promise<ManagedLoginSnapshot> {
    const snapshot = await accountProbeSnapshot(() => currentCodexAccount(account), { holder: "Codex login snapshot" });
    const home = canonicalHome(snapshot.account.home);
    const activeBefore = this.active.get(home);
    const storedBefore = readStoredAttempts(this.stateFile).get(home);
    if (snapshot.account.kind !== "managed" && !activeBefore && !storedBefore) return { state: snapshot.account.authPresent ? "authenticated" : "idle", attemptState: null, deviceAuth: null };
    const status = await this.readAccount(activeBefore?.client ?? null, snapshot.account.home)
      .then((value) => ({ value, failed: false as const }), () => ({ value: null, failed: true as const }));
    const result = await withAccountMutationLockAsync(() => {
      const active = this.active.get(home);
      const stored = readStoredAttempts(this.stateFile).get(home);
      if (accountsCollectionRevision() !== snapshot.revision || accountProbeIdentity(snapshot.account) !== snapshot.identity
        || active !== activeBefore || JSON.stringify(stored) !== JSON.stringify(storedBefore)) return this.peekLogin(snapshot.account);
      return this.commitLoginSnapshot(home, active, stored, status);
    }, { holder: "Codex login commit" });
    if (activeBefore && this.active.get(home) !== activeBefore) activeBefore.client?.close();
    return result;
  }

  private commitLoginSnapshot(home: string, active: ActiveAttempt | undefined, stored: PersistedAttempt | undefined,
    read: { value: AppServerAccountRead | null; failed: boolean }): ManagedLoginSnapshot {
    if (active?.observingSignedIn) return { state: "pending", attemptState: "pending", deviceAuth: null };
    try {
      if (read.failed || !read.value) throw new Error("account read failed");
      if (isSupportedChatGptAccount(read.value)) {
        if (active) this.settle(active, "completed", null, false);
        else if (stored) this.recordTransition(home, stored, "completed", null);
        return { state: "authenticated", attemptState: "completed", deviceAuth: null };
      }
      if (active?.state === "pending" && active.verificationUrl && active.userCode) {
        return { state: "pending", attemptState: "pending", deviceAuth: { url: active.verificationUrl, code: active.userCode } };
      }
      if (stored?.state === "pending") {
        this.recordTransition(home, stored, "stale", "viewer-restarted");
        return { state: "stale", attemptState: "stale", deviceAuth: null };
      }
      return stored ? { state: stored.state, attemptState: stored.state, deviceAuth: null } : { state: "idle", attemptState: null, deviceAuth: null };
    } catch {
      if (active) this.settle(active, "stale", "account-read-failed", false);
      else if (stored) this.recordTransition(home, stored, "stale", "account-read-failed");
      return { state: "stale", attemptState: "stale", deviceAuth: null };
    }
  }

  /** Records a stored attempt's new state only when it is one. The controller
   * observes every unsettled login each minute, and a rewrite that changes
   * nothing but `updatedAt` still advances the accounts revision, which fails
   * whatever launch admitted its account before the write. */
  private recordTransition(home: string, stored: PersistedAttempt, state: PersistedAttemptState, reason: AttemptReason | null): void {
    if (stored.state === state && stored.reason === reason) return;
    this.record(home, { ...stored, state, updatedAt: this.now(), reason });
  }

  /** Whether the background controller still has an attempt to settle here. A
   * completed sign-in has no transition left until a new one starts, so it
   * costs no app-server child and takes no account lock. */
  loginUnsettled(account: CodexAccount): boolean {
    const home = canonicalHome(account.home);
    if (this.active.has(home)) return true;
    const stored = readStoredAttempts(this.stateFile).get(home);
    return stored !== undefined && stored.state !== "completed";
  }

  /** Request-safe in-memory projection. Authentication probes and persisted
   * attempt transitions remain owned by the background controller. */
  peekLogin(account: CodexAccount): ManagedLoginSnapshot {
    return this.peekLoginFrom(account, readStoredAttempts(this.stateFile));
  }

  peekLogins(accounts: readonly CodexAccount[]): Map<string, ManagedLoginSnapshot> {
    const stored = readStoredAttempts(this.stateFile);
    return new Map(accounts.map((account) => [account.id, this.peekLoginFrom(account, stored)]));
  }

  private peekLoginFrom(account: CodexAccount, storedAttempts: Map<string, PersistedAttempt>): ManagedLoginSnapshot {
    const home = canonicalHome(account.home);
    const active = this.active.get(home);
    const stored = storedAttempts.get(home);
    /* Main without a device login of its own reads its credential file, as it always has. */
    if (account.kind !== "managed" && !active && !stored) return { state: account.authPresent ? "authenticated" : "idle", attemptState: null, deviceAuth: null };
    if (stored?.state === "pending" && active?.state === "pending" && active.verificationUrl && active.userCode) {
      return { state: "pending", attemptState: "pending", deviceAuth: { url: active.verificationUrl, code: active.userCode } };
    }
    return stored
      ? { state: stored.state, attemptState: stored.state, deviceAuth: null,
        ...(stored.reason && (stored.state === "failed" || stored.state === "stale") ? { reason: stored.reason } : {}) }
      : active?.state === "pending"
        ? { state: "pending", attemptState: "pending", deviceAuth: null }
      : { state: "idle", attemptState: null, deviceAuth: null };
  }

  /** Reads a structured rate snapshot through an active login child when one exists. */
  async readRateLimits(account: CodexAccount): Promise<AppServerRateLimits> {
    return (await this.probeQuota(account)).rateLimits;
  }

  async verifyAuthentication(account: CodexAccount): Promise<boolean> {
    return (await this.probeQuota(account)).authenticated;
  }

  /** Performs the two read-only account calls on one app-server client. */
  async probeQuota(account: CodexAccount): Promise<CodexQuotaProbe> {
    const snapshot = await accountProbeSnapshot(() => currentCodexAccount(account), { holder: "Codex quota snapshot" });
    const result = await this.probeQuotaUnlocked(snapshot.account);
    await withAccountMutationLockAsync(() => {
      if (accountsCollectionRevision() !== snapshot.revision || accountProbeIdentity(snapshot.account) !== snapshot.identity) throw new Error("Codex account changed during quota probe");
    }, { holder: "Codex quota recheck" });
    return result;
  }

  private async probeQuotaUnlocked(account: CodexAccount): Promise<CodexQuotaProbe> {
    const active = this.active.get(canonicalHome(account.home));
    if (active?.client) return this.probeQuotaFrom(active.client);
    const client = await this.startClient(account.home, "quota");
    try { return await this.probeQuotaFrom(client); }
    finally { client.close(); }
  }

  private async readAccount(existing: CodexAppServerClient | null, home: string) {
    if (existing) return existing.readAccount();
    const client = await this.startClient(home);
    try { return await client.readAccount(); }
    finally { client.close(); }
  }

  private async probeQuotaFrom(client: CodexAppServerClient): Promise<CodexQuotaProbe> {
    const account = await client.readAccount();
    const { rateLimits, resetCredits, limitReached } = await client.readRateLimits();
    return { account, rateLimits, resetCredits, ...(limitReached === undefined ? {} : { limitReached }), authenticated: isSupportedChatGptAccount(account), envelope: client.inboundEnvelope() };
  }

  /** Redeems one usage-limit reset credit for `account` (issue #1373) on a
      single app-server client: read, consume, read again. A pre-read that
      shows zero available credits refuses locally and sends nothing — the
      backend is only asked to spend when the account is known to hold one. */
  async redeemResetCredit(account: CodexAccount, idempotencyKey: string, attempt?: CodexResetCreditAttemptPort): Promise<CodexResetCreditRedemption> {
    const snapshot = await accountProbeSnapshot(() => currentCodexAccount(account), { holder: "Codex credit admission" });
    const recheck = () => withAccountMutationLockAsync(() => {
      if (accountsCollectionRevision() !== snapshot.revision || accountProbeIdentity(snapshot.account) !== snapshot.identity) throw new Error("Codex account changed during credit redemption");
    }, { holder: "Codex credit recheck" });
    const result = await this.redeemResetCreditUnlocked(snapshot.account, idempotencyKey, recheck, attempt);
    // The provider has answered: a changed account spoils the reading after it, never the answer.
    try { await recheck(); } catch (error) { if (result.refusedLocally) throw error; return { ...result, after: null }; }
    return result;
  }

  private async redeemResetCreditUnlocked(account: CodexAccount, idempotencyKey: string, recheck: () => Promise<void>, attempt?: CodexResetCreditAttemptPort): Promise<CodexResetCreditRedemption> {
    const active = this.active.get(canonicalHome(account.home));
    if (active?.client) return this.redeemResetCreditFrom(active.client, idempotencyKey, recheck, attempt);
    const client = await this.startClient(account.home);
    try { return await this.redeemResetCreditFrom(client, idempotencyKey, recheck, attempt); }
    finally { client.close(); }
  }

  private async redeemResetCreditFrom(client: CodexAppServerClient, idempotencyKey: string, recheck: () => Promise<void>, attempt?: CodexResetCreditAttemptPort): Promise<CodexResetCreditRedemption> {
    const before = await this.probeQuotaFrom(client);
    if (before.resetCredits !== null && before.resetCredits.availableCount === 0) {
      return { outcome: "noCredit", refusedLocally: true, before, after: before };
    }
    await recheck();
    assertLegatusEffect();
    await attempt?.sending(before);
    // The grant may have ended while the attempt was written; then nothing is sent.
    try { assertLegatusEffect(); } catch (error) { await attempt?.withdrawn(); throw error; }
    const outcome = await client.consumeRateLimitResetCredit({ idempotencyKey });
    const after = await this.probeQuotaFrom(client).catch(() => null);
    return { outcome, refusedLocally: false, before, after };
  }

  private owns(attempt: ActiveAttempt): boolean {
    return this.active.get(attempt.home)?.generation === attempt.generation;
  }

  private settle(attempt: ActiveAttempt | null, state: PersistedAttemptState, reason: AttemptReason | null, close: boolean): void {
    if (!attempt || !this.owns(attempt)) return;
    this.active.delete(attempt.home);
    const completed = { ...attempt, state, updatedAt: this.now(), reason };
    try { this.record(attempt.home, completed); }
    catch { this.queueRecord(attempt.home, completed); }
    finally { if (close) attempt.client?.close(); }
  }

  private record(home: string, attempt: PersistedAttempt): void {
    try {
      withAccountMutationLock(() => this.writeRecords(new Map([[home, attempt]])));
    } catch (error) {
      if (!(error instanceof AccountMutationBusyError)) throw error;
      this.queueRecord(home, attempt);
    }
  }

  private writeRecords(updates: Map<string, PersistedAttempt>): void {
    this.records = readStoredAttempts(this.stateFile);
    let changed = false;
    for (const [home, attempt] of updates) {
      const previous = this.records.get(home);
      if (previous && previous.generation > attempt.generation) continue;
      this.records.set(home, {
        accountId: attempt.accountId,
        generation: attempt.generation,
        state: attempt.state,
        startedAt: attempt.startedAt,
        updatedAt: attempt.updatedAt,
        reason: attempt.reason,
      });
      changed = true;
    }
    if (!changed) return;
    const stored: StoredAttempts = { version: 1, attempts: Object.fromEntries(this.records) };
    writeAccountSource(CODEX_LOGIN_SOURCE, stored, path.dirname(this.stateFile));
  }

  private queueRecord(home: string, attempt: PersistedAttempt): void {
    const queued = this.pendingRecords.get(home);
    if (!queued || queued.generation <= attempt.generation) this.pendingRecords.set(home, attempt);
    this.startRecordDrain();
  }

  private startRecordDrain(): void {
    if (this.recordDrain || this.recordRetryTimer) return;
    const drain = async () => {
      while (this.pendingRecords.size > 0) {
        const batch = new Map(this.pendingRecords);
        await withAccountMutationLockAsync(async () => this.writeRecords(batch));
        for (const [queuedHome, queuedAttempt] of batch) {
          if (this.pendingRecords.get(queuedHome) === queuedAttempt) this.pendingRecords.delete(queuedHome);
        }
      }
    };
    const pending = drain();
    this.recordDrain = pending;
    void pending.then(
      () => {
        this.recordDrain = null;
        this.recordRetryAttempt = 0;
        if (this.pendingRecords.size > 0) this.startRecordDrain();
      },
      () => {
        this.recordDrain = null;
        this.recordRetryAttempt += 1;
        const retryMs = Math.min(100 * 2 ** Math.min(this.recordRetryAttempt - 1, 8), 30_000);
        if (this.recordRetryAttempt === 1 || (this.recordRetryAttempt & (this.recordRetryAttempt - 1)) === 0) {
          console.error(`[codex accounts] Codex login outcome persistence failed; retry ${this.recordRetryAttempt} in ${retryMs}ms`);
        }
        this.recordRetryTimer = setTimeout(() => {
          this.recordRetryTimer = null;
          this.startRecordDrain();
        }, retryMs);
        this.recordRetryTimer.unref?.();
      },
    );
  }
}

function isSupportedChatGptAccount(account: AppServerAccountRead): boolean {
  return account.account?.type === "chatgpt";
}

function publicAttempt(attempt: ActiveAttempt): ManagedLoginAttempt {
  if (!attempt.loginId || !attempt.verificationUrl || !attempt.userCode) throw new Error("managed login challenge is incomplete");
  return { accountId: attempt.accountId, loginId: attempt.loginId, verificationUrl: attempt.verificationUrl, userCode: attempt.userCode, startedAt: attempt.startedAt };
}

function isCompletion(value: unknown, loginId: string | null): value is { loginId?: unknown; success: boolean } {
  if (!value || typeof value !== "object" || !loginId) return false;
  const completion = value as { loginId?: unknown; success?: unknown };
  return completion.loginId === loginId && typeof completion.success === "boolean";
}

let defaultRuntime: ManagedCodexRuntime | null = null;

export function managedCodexRuntime(): ManagedCodexRuntime {
  defaultRuntime ??= new ManagedCodexRuntime();
  return defaultRuntime;
}

/** Test seam: routes keep their production surface while tests supply fake stdio children. */
export function setManagedCodexRuntimeForTests(runtime: ManagedCodexRuntime | null): void {
  defaultRuntime = runtime;
}

export function deviceChallengeFrom(response: DeviceCodeChallenge): { url: string; code: string } {
  return { url: response.verificationUrl, code: response.userCode };
}
