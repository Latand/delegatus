import { runAccountRemoval } from "./removalWorker";
import fs from "node:fs";
import crypto from "node:crypto";
import { procBackend } from "@/lib/proc";
import os from "node:os";
import path from "node:path";

import { stateDir, statePath } from "@/lib/configDir";
import { hotStateSqliteWriterReady } from "@/lib/state/hotStateAuthority";

import { CODEX_ACCOUNTS_SOURCE, inactiveIdsOf, readAccountSource, writeAccountSource } from "./accountsStore";
import { accountProbeIdentity, withAccountMutationLockAsync, AccountMutationBusyError, withAccountMutationLock } from "./accountMutation";
import { AccountHistoryInventoryBlockedError, AccountRemovalBlockedError, accountHistoryInventory, accountRemovalBlockers, accountRemovalInFlight, normalizeAccountRemovalJournal, recoverManagedAccountRemoval, removeHistoryFreeAccountHome, removeManagedAccountIntoArchive, AccountArchiveUnavailableError, retireAccountInPlace, retiredAccountArchive, withAccountRemovalJournal, type AccountArchiveRemovalReport, type AccountHistoryInventoryReport, type AccountOrphanCleanupReport, type AccountRemovalJournalEntry, type AccountRemovalJournalPhase } from "./removal";
import type { AccountPathRewrite, AccountRetirementReport } from "@/lib/agent/registry";

const ACCOUNT_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const DEFAULT_ID = "default";
const REGISTRY_VERSION = 1;
const REGISTRY_LOCK_STALE_MS = 30_000;
/* Shared, read-mostly capability state. Account tokens, sessions, plugin data,
   and MCP OAuth state deliberately have no link and remain home-local. */
const OVERLAY_LINKS = ["skills", "prompts", "config.toml", "AGENTS.md", "memories", "rules"] as const;

export interface LoginPane {
  paneId: string;
  windowName: string;
  startedAt: number;
}

export interface CodexAccount {
  spendCredits?: boolean;
  id: string;
  label: string;
  kind: "legacy" | "managed";
  home: string;
  sessionsDir: string;
  authPresent: boolean;
  loginPane: LoginPane | null;
  createdAt: number;
}

type LoginReservation = { token: string; pid: number; identity: string | null; namespace: string | null; bootId: string | null };

interface StoredAccount {
  id: string;
  label: string;
  kind: "managed";
  createdAt: number;
  loginPane?: LoginPane | null;
  loginReservation?: LoginReservation | null;
}

/** A removed account. `archived` leftovers live in the shared archive
    (issue #1857); older records kept their session tree in the home (#643). */
interface RetiredAccount {
  id: string;
  label: string;
  retiredAt: number;
  archived?: true;
}

interface Registry {
  spendCredits?: string[];
  version: number;
  active: string;
  accounts: StoredAccount[];
  retired: RetiredAccount[];
  /** Account removals in flight (issue #1857). */
  removals: AccountRemovalJournalEntry[];
  /** The operator removed Main: it is neither listed nor picked, and its
      home stays untouched on disk. */
  legacyHidden?: true;
  /** Accounts the operator hid from work. They stay listed in the accounts
      panel's «Неактивні» group with their home, sign-in and project bindings
      intact; no launch picks or names them. */
  inactive?: string[];
}

interface LoadedRegistry {
  registry: Registry;
  corrupt: boolean;
}

const reportedStoreErrors = new Set<string>();

export class UnknownAccountError extends Error {
  constructor(id: string) {
    super(`unknown Codex account: ${id}`);
    this.name = "UnknownAccountError";
  }
}

export class InvalidAccountLabelError extends Error {
  constructor() {
    super("account label must contain visible text and be at most 80 characters");
    this.name = "InvalidAccountLabelError";
  }
}

/** The catalog remains readable as default-only until an operator repairs it. */
export class CorruptCodexAccountsError extends Error {
  constructor() {
    super("Codex account registry is corrupt; repair or remove it before changing accounts");
    this.name = "CorruptCodexAccountsError";
  }
}

export class UnsafeCodexHomeError extends Error {
  constructor() {
    super("managed Codex home failed safety checks");
    this.name = "UnsafeCodexHomeError";
  }
}

function legacyHome(): string {
  return path.resolve(process.env.LLV_CODEX_HOME || path.join(os.homedir(), ".codex"));
}

export function codexAccountsRoot(): string {
  return path.join(path.dirname(stateDir()), "accounts", "codex");
}

function registryPath(): string {
  return statePath("codex-accounts.json");
}

function defaultRegistry(): Registry {
  return { version: REGISTRY_VERSION, active: DEFAULT_ID, accounts: [], retired: [], removals: [] };
}

function storeKey(file: string): string {
  try {
    const stat = fs.statSync(file);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return "missing";
  }
}

function reportStoreErrorOnce(key: string, message: string): void {
  if (reportedStoreErrors.has(key)) return;
  reportedStoreErrors.add(key);
  console.error(`[codex accounts] ${message}`);
}

function isStoredAccount(value: unknown): value is StoredAccount {
  if (!value || typeof value !== "object") return false;
  const account = value as Partial<StoredAccount>;
  return (
    typeof account.id === "string" &&
    typeof account.label === "string" &&
    account.kind === "managed" &&
    typeof account.createdAt === "number" &&
    (account.loginReservation == null || (typeof account.loginReservation.token === "string"
      && Number.isSafeInteger(account.loginReservation.pid) && account.loginReservation.pid > 0
      && (account.loginReservation.identity === null || typeof account.loginReservation.identity === "string")
      && (account.loginReservation.namespace === null || typeof account.loginReservation.namespace === "string")
      && (account.loginReservation.bootId === null || typeof account.loginReservation.bootId === "string"))) &&
    (account.loginPane === undefined || account.loginPane === null || (
      typeof account.loginPane === "object" &&
      typeof account.loginPane.paneId === "string" &&
      typeof account.loginPane.windowName === "string" &&
      (account.loginPane.startedAt === undefined || typeof account.loginPane.startedAt === "number")
    ))
  );
}

function isRetiredAccount(value: unknown): value is RetiredAccount {
  if (!value || typeof value !== "object") return false;
  const account = value as Partial<RetiredAccount>;
  return typeof account.id === "string" && typeof account.label === "string" && typeof account.retiredAt === "number"
    && (account.archived === undefined || account.archived === true);
}

function managedHome(id: string): string {
  return path.join(codexAccountsRoot(), id);
}

function managedHomeIsSafe(id: string, requireExisting = false): boolean {
  if (!ACCOUNT_ID.test(id) || id === DEFAULT_ID) return false;
  const root = path.resolve(codexAccountsRoot());
  const home = path.resolve(managedHome(id));
  if (path.dirname(home) !== root) return false;
  try {
    const rootStat = fs.lstatSync(root);
    const stat = fs.lstatSync(home);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || !stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) return false;
    const rootReal = fs.realpathSync(root);
    return path.dirname(fs.realpathSync(home)) === rootReal;
  } catch {
    return !requireExisting;
  }
}

function normalizeRegistry(value: unknown, sourceKey: string): LoadedRegistry {
  if (!value || typeof value !== "object") {
    reportStoreErrorOnce(sourceKey, "registry is invalid; serving the default account");
    return { registry: defaultRegistry(), corrupt: true };
  }
  const raw = value as Partial<Registry>;
  if (raw.version !== REGISTRY_VERSION || typeof raw.active !== "string" || !Array.isArray(raw.accounts)) {
    reportStoreErrorOnce(sourceKey, "registry has an unsupported shape; serving the default account");
    return { registry: defaultRegistry(), corrupt: true };
  }
  /* `retired` post-dates version 1; a registry written before it is complete, not corrupt. */
  if (raw.retired !== undefined && !Array.isArray(raw.retired)) {
    reportStoreErrorOnce(sourceKey, "registry has an unsupported shape; serving the default account");
    return { registry: defaultRegistry(), corrupt: true };
  }
  const seen = new Set<string>();
  const accounts: StoredAccount[] = [];
  let rejected = false;
  for (const account of raw.accounts) {
    if (!isStoredAccount(account) || seen.has(account.id) || !managedHomeIsSafe(account.id)) {
      reportStoreErrorOnce(`${sourceKey}:${typeof account === "object" && account ? "invalid-account" : "invalid-entry"}`, "ignored an invalid managed account record");
      rejected = true;
      continue;
    }
    seen.add(account.id);
    accounts.push({
      id: account.id,
      label: account.label,
      kind: "managed",
      createdAt: account.createdAt,
      loginReservation: account.loginReservation ?? null,
      loginPane: account.loginPane ? { ...account.loginPane, startedAt: account.loginPane.startedAt ?? 0 } : null,
    });
  }
  const retired: RetiredAccount[] = [];
  for (const account of raw.retired ?? []) {
    if (!isRetiredAccount(account) || seen.has(account.id) || !managedHomeIsSafe(account.id)) {
      reportStoreErrorOnce(`${sourceKey}:invalid-retired`, "ignored an invalid retired account record");
      rejected = true;
      continue;
    }
    seen.add(account.id);
    retired.push({ id: account.id, label: account.label, retiredAt: account.retiredAt, ...(account.archived ? { archived: true as const } : {}) });
  }
  const removals = normalizeAccountRemovalJournal(raw.removals, (id) => ACCOUNT_ID.test(id) && id !== DEFAULT_ID);
  if (!removals) {
    reportStoreErrorOnce(`${sourceKey}:invalid-removals`, "registry has an unreadable removal journal; serving the default account");
    return { registry: defaultRegistry(), corrupt: true };
  }
  const spendCredits = Array.isArray(raw.spendCredits) && raw.spendCredits.every(id => typeof id === "string")
    ? [...new Set(raw.spendCredits)].filter(id => id === DEFAULT_ID ? raw.legacyHidden !== true
      : accounts.some(account => account.id === id) && !removals.some(removal => removal.id === id)) : undefined;
  /* Only an account still listed can be hidden; a removed one leaves the list with its row. */
  const inactive = inactiveIdsOf(raw).filter(id => id === DEFAULT_ID ? raw.legacyHidden !== true
    : accounts.some(account => account.id === id) && !removals.some(removal => removal.id === id));
  return { registry: { version: REGISTRY_VERSION, active: raw.active, accounts, retired, removals, ...(spendCredits ? { spendCredits } : {}), ...(raw.legacyHidden === true ? { legacyHidden: true as const } : {}), ...(inactive.length ? { inactive } : {}) }, corrupt: rejected };
}

/* The registry is the `accounts` collection of state.sqlite (#1870, slice 7).
   The rows hold what `codex-accounts.json` held, so every check below is the
   one it always was, including what counts as corrupt. */
function readRegistry(): LoadedRegistry {
  const read = readAccountSource(CODEX_ACCOUNTS_SOURCE);
  if (read.kind === "legacy") return readLegacyRegistryFile();
  /* A registry whose record could not be read is corrupt, never empty: the
     default account is served and every mutation refuses. */
  if (read.kind === "gap") {
    reportStoreErrorOnce(`${registryPath()}:gap`, "registry cannot be read; serving the default account");
    return { registry: defaultRegistry(), corrupt: true };
  }
  if (read.body === undefined) return { registry: defaultRegistry(), corrupt: false };
  return normalizeRegistry(read.body, registryPath());
}

/** The pre-#1870 read, for a release that is not yet allowed to import. */
function readLegacyRegistryFile(): LoadedRegistry {
  const file = registryPath();
  const key = `${file}:${storeKey(file)}`;
  try {
    if (!fs.existsSync(file)) return { registry: defaultRegistry(), corrupt: false };
    return normalizeRegistry(JSON.parse(fs.readFileSync(file, "utf8")), key);
  } catch {
    reportStoreErrorOnce(key, "registry cannot be read; serving the default account");
    return { registry: defaultRegistry(), corrupt: true };
  }
}

function mutableRegistry(): Registry {
  const loaded = readRegistry();
  if (loaded.corrupt) throw new CorruptCodexAccountsError();
  return loaded.registry;
}

function registryLockPath(): string {
  return `${registryPath()}.lock`;
}

/* The existing engine guard serializes home preparation and archive recovery.
   Acquire it before the account lease; a busy owner never holds up admission. */
function registryLockOwnerGone(lock: string): boolean {
  try {
    const pid = Number.parseInt(fs.readFileSync(lock, "utf8"), 10);
    if (!Number.isSafeInteger(pid) || pid <= 0) return Date.now() - fs.statSync(lock).mtimeMs > REGISTRY_LOCK_STALE_MS;
    if (pid === process.pid) return false;
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function withRegistryLock<T>(operation: () => T, mutation = true): T {
  const lock = registryLockPath();
  fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
  for (;;) {
    let fd: number;
    try { fd = fs.openSync(lock, "wx", 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        if (registryLockOwnerGone(lock)) {
          fs.rmSync(lock, { force: true });
          continue;
        }
      } catch { continue; }
      throw new AccountMutationBusyError();
    }
    try {
      fs.writeFileSync(fd, `${process.pid}\n`, "utf8");
      return mutation ? withAccountMutationLock(operation) : operation();
    } finally { fs.closeSync(fd); fs.rmSync(lock, { force: true }); }
  }
}

/** True when the registry is degraded and any persistence would throw
 *  `CorruptCodexAccountsError`. Lets read paths (e.g. `GET /api/accounts`)
 *  skip best-effort writes instead of turning a readable store into a 500. */
export function codexAccountsMutationLocked(): boolean {
  return readRegistry().corrupt;
}

/** One transaction: the account rows, the retired records and the removal
    journal step commit together, and the collection revision — the account
    mutation revision — advances with them (#1870). */
function writeRegistry(registry: Registry): void {
  writeAccountSource(CODEX_ACCOUNTS_SOURCE, registry);
}

function authPresent(home: string): boolean {
  try {
    return fs.statSync(path.join(home, "auth.json")).isFile();
  } catch {
    return false;
  }
}

function asAccount(stored: StoredAccount): CodexAccount {
  const home = managedHome(stored.id);
  return {
    id: stored.id,
    label: stored.label,
    kind: "managed",
    home,
    sessionsDir: path.join(home, "sessions"),
    authPresent: authPresent(home),
    loginPane: stored.loginPane ?? null,
    createdAt: stored.createdAt,
  };
}

function defaultAccount(): CodexAccount {
  const home = legacyHome();
  return {
    id: DEFAULT_ID,
    label: "Main",
    kind: "legacy",
    home,
    sessionsDir: path.join(home, "sessions"),
    authPresent: authPresent(home),
    loginPane: null,
    createdAt: 0,
  };
}

/** Complete stored names for publication checks, including retained history.
    This read neither recovers removals nor discovers credentials. */
export function codexAccountsForPrivacy(): readonly { id: string; label: string }[] {
  const loaded = readRegistry();
  if (loaded.corrupt) throw new CorruptCodexAccountsError();
  return [{ id: DEFAULT_ID, label: "Main" }, ...loaded.registry.accounts, ...loaded.registry.retired,
    ...loaded.registry.removals.map((item) => ({ id: item.id, label: "" }))];
}

/** `only` limits the list to those ids BEFORE any account's credentials are
 *  read, so the work and its timing do not depend on the accounts left out. */
export function listCodexAccounts(only?: ReadonlySet<string>): CodexAccount[] {
  recoverRemovalsAtStartup();
  const loaded = readRegistry();
  const wanted = (id: string) => !only || only.has(id);
  return [...(loaded.registry.legacyHidden || !wanted(DEFAULT_ID) ? [] : [defaultAccount()]),
    ...loaded.registry.accounts.filter(stored => wanted(stored.id)).map(asAccount)]
    .map(account => ({ ...account, spendCredits: !loaded.corrupt && loaded.registry.spendCredits?.includes(account.id) === true }));
}

/** No credential or home is read to decide the paid-spending policy. */
export function codexAccountSpendsCredits(accountId: string | null | undefined): boolean {
  if (!accountId) return false;
  try {
    const { registry, corrupt } = readRegistry();
    return !corrupt && (accountId === DEFAULT_ID ? !registry.legacyHidden : registry.accounts.some(account => account.id === accountId)
      && !registry.removals.some(removal => removal.id === accountId)) && registry.spendCredits?.includes(accountId) === true;
  } catch { return false; }
}

/** Called only behind the operator HTTP boundary, under account mutation admission. */
export function setCodexAccountSpendCredits(accountId: string, enabled: boolean): void {
  withRegistryLock(() => {
    const registry = mutableRegistry();
    if (accountId === DEFAULT_ID ? registry.legacyHidden : !registry.accounts.some(account => account.id === accountId)
      || registry.removals.some(removal => removal.id === accountId)) throw new UnknownAccountError(accountId);
    registry.spendCredits = (registry.spendCredits ?? []).filter(id => id !== accountId);
    if (enabled) registry.spendCredits.push(accountId);
    writeRegistry(registry);
  });
}

/** True once the operator removed Main from Delegatus. */
export function codexLegacyAccountHidden(): boolean {
  return readRegistry().registry.legacyHidden === true;
}

/** Whether `id` is one of the listed accounts, from persisted membership only. */
export function codexAccountListed(id: string): boolean {
  const { accounts, removals, legacyHidden } = readRegistry().registry;
  if (id === DEFAULT_ID) return !legacyHidden;
  return accounts.some((account) => account.id === id) && !removals.some((item) => item.id === id);
}

/** Where an account that is no longer listed still has its home: Main's is never
    touched, and a managed one may have been retired in place. Null once it is gone. */
export function codexHomeLeftBy(id: string): Pick<CodexAccount, "kind" | "home"> & { transcriptRoot: string } | null {
  const main = id === DEFAULT_ID, home = main ? legacyHome() : managedHome(id);
  if (main ? !fs.existsSync(home) : !managedHomeIsSafe(id, true)) return null;
  return { kind: main ? "legacy" : "managed", home, transcriptRoot: path.join(home, "sessions") };
}

/** The account routing falls back to when `leaving` is no longer usable:
    Main while it is listed, else the first other managed account. */
function fallbackAccountId(registry: Registry, leaving: string): string | null {
  if (!registry.legacyHidden && leaving !== DEFAULT_ID) return DEFAULT_ID;
  const usable = registry.accounts.filter((account) => account.id !== leaving && !registry.removals.some((item) => item.id === account.id));
  return usable.find((account) => account.id === registry.active)?.id ?? usable[0]?.id ?? null;
}

export class CodexLoginBusyError extends Error {
  constructor() { super("Codex sign-in is already changing; retry shortly"); }
}

function loginNamespace(): string | null {
  try { return fs.readlinkSync("/proc/self/ns/pid"); } catch { return null; }
}

function loginBootId(): string | null {
  try { return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null; } catch { return null; }
}

/** Called before acquiring the lease: portable process identity can invoke ps. */
function liveLoginReservation(reservation: LoginReservation | null | undefined): boolean {
  if (!reservation) return false;
  const bootId = loginBootId();
  if (reservation.bootId && bootId && reservation.bootId !== bootId) return false;
  // An owner in another namespace cannot be proved dead from here.
  if (reservation.namespace !== loginNamespace()) return true;
  if (!procBackend.pidAlive(reservation.pid)) return false;
  const identity = procBackend.processIdentity(reservation.pid);
  return identity === null || reservation.identity === null || identity === reservation.identity;
}

export function codexAccountLoginBusy(id: string): boolean {
  return Boolean(readRegistry().registry.accounts.find((account) => account.id === id)?.loginReservation);
}

/** Keep removal and competing login requests fenced in the existing account
 * row while the runtime owns child/RPC work outside the collection lease. */
export async function withManagedCodexLogin<T>(account: CodexAccount, operation: () => Promise<T>): Promise<T> {
  const reservation: LoginReservation = { token: crypto.randomUUID(), pid: process.pid,
    identity: procBackend.processIdentity(process.pid), namespace: loginNamespace(), bootId: loginBootId() };
  const previous = readRegistry().registry.accounts.find((candidate) => candidate.id === account.id)?.loginReservation ?? null;
  if (liveLoginReservation(previous)) throw new CodexLoginBusyError();
  const identity = accountProbeIdentity(account);
  await withAccountMutationLockAsync(() => {
    const registry = mutableRegistry();
    const current = registry.accounts.find((candidate) => candidate.id === account.id);
    if (!current || current.createdAt !== account.createdAt || identity !== accountProbeIdentity(account)) throw new UnknownAccountError(account.id);
    if (JSON.stringify(current.loginReservation ?? null) !== JSON.stringify(previous)) throw new CodexLoginBusyError();
    if (registry.removals.some((item) => item.id === account.id) || accountRemovalInFlight("codex", account.id)) throw new CodexLoginBusyError();
    writeRegistry({ ...registry, accounts: registry.accounts.map((item) => item.id === account.id ? { ...item, loginReservation: reservation } : item) });
  }, { holder: "Codex login reservation" });
  try { return await operation(); }
  finally {
    // Keep cleanup responsibility while transient lock/storage failures clear.
    // Every retry revalidates this exact token; sleeps never own the lease.
    for (let attempt = 0; ; attempt++) {
      let released: boolean;
      try {
        released = await withAccountMutationLockAsync(() => {
          const registry = mutableRegistry();
          const current = registry.accounts.find((candidate) => candidate.id === account.id);
          if (!current || current.loginReservation?.token !== reservation.token) return false;
          writeRegistry({ ...registry, accounts: registry.accounts.map((item) => item.id === account.id ? { ...item, loginReservation: null } : item) });
          return true;
        }, { holder: "Codex login completion" });
      } catch (error) {
        if (error instanceof CorruptCodexAccountsError) throw error;
        if (attempt === 0) console.warn("[codex accounts] login completion could not persist; retrying");
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(100 * 2 ** Math.min(attempt, 8), 5_000)));
        continue;
      }
      if (!released) throw new Error("Codex login reservation changed");
      break;
    }
  }
}

export function activeCodexAccountId(): string {
  const registry = readRegistry().registry;
  const { active, accounts, removals } = registry;
  if (!removals.some((item) => item.id === active) && accounts.some((account) => account.id === active)) return active;
  if (!registry.legacyHidden) return DEFAULT_ID;
  /* With Main removed, the first managed account stands in; with none left
     the id resolves to no account and a launch says so. */
  return fallbackAccountId(registry, DEFAULT_ID) ?? DEFAULT_ID;
}

export function accountForSpawn(requested?: string | null): Pick<CodexAccount, "id" | "kind" | "home" | "sessionsDir"> {
  const id = requested ?? activeCodexAccountId();
  const account = listCodexAccounts().find((candidate) => candidate.id === id);
  if (!account) throw new UnknownAccountError(id);
  return { id: account.id, kind: account.kind, home: account.home, sessionsDir: account.sessionsDir };
}

export function isManagedCodexHome(home: string): boolean {
  return listCodexAccounts().some((account) => account.kind === "managed" && account.home === home);
}

/** Accounts the operator hid from work, from persisted membership only. */
export function codexInactiveAccountIds(): Set<string> { return new Set(readRegistry().registry.inactive ?? []); }
/** Hides a listed account from work, or shows it again. Bindings, home and
    sign-in are untouched. The caller decides whether the engine default may be
    hidden; this only refuses an id the registry does not list. */
export function setCodexAccountInactive(id: string, inactive: boolean): void {
  withAccountMutationLock(() => {
    const registry = mutableRegistry();
    if (id === DEFAULT_ID ? registry.legacyHidden : !registry.accounts.some((account) => account.id === id)) throw new UnknownAccountError(id);
    if (registry.removals.some((item) => item.id === id)) throw new UnknownAccountError(id);
    const current = registry.inactive ?? [];
    if (current.includes(id) === inactive) return;
    writeRegistry({ ...registry, inactive: inactive ? [...current, id] : current.filter((item) => item !== id) });
  });
}

export function setActiveCodexAccount(id: string): void {
  withAccountMutationLock(() => {
    const registry = mutableRegistry();
    if (id === DEFAULT_ID ? registry.legacyHidden : !registry.accounts.some((account) => account.id === id)) throw new UnknownAccountError(id);
    if (registry.removals.some((item) => item.id === id) || accountRemovalInFlight("codex", id)) throw new UnknownAccountError(id);
    writeRegistry({ ...registry, active: id });
  });
}

/** Session trees kept by removed accounts: the shared archive (issue #1857),
    or the home itself for accounts retired in place before it (issue #643).
    Both the scanner and `/api/log` admission read these roots. */
export function retiredCodexSessionRoots(): string[] {
  const registry = readRegistry().registry;
  return [
    ...(registry.legacyHidden ? [path.join(legacyHome(), "sessions")] : []),
    ...registry.retired.map((account) => path.join(account.archived ? retiredAccountArchive("codex", account.id) : managedHome(account.id), "sessions")),
  ];
}

/** Every Codex session root the scanner reads: live accounts first, then retained archives. */
export function codexSessionRoots(): string[] {
  return codexSessionRootInventory().roots;
}

/** Retention must distinguish an empty root list from a registry that fell
 * back to the default account because its managed-account inventory failed. */
export function codexSessionRootInventory(): { roots: string[]; complete: boolean } {
  recoverRemovalsAtStartup();
  const loaded = readRegistry();
  const registry = loaded.registry;
  return {
    complete: !loaded.corrupt,
    roots: [...new Set([
      path.join(legacyHome(), "sessions"),
      ...registry.accounts.map(account => path.join(managedHome(account.id), "sessions")),
      ...registry.retired.map(account => path.join(account.archived ? retiredAccountArchive("codex", account.id) : managedHome(account.id), "sessions")),
    ])],
  };
}

export function codexHomeOwningSessionPath(pathname: string): string | null {
  let real: string;
  try {
    real = fs.realpathSync(pathname);
  } catch {
    return null;
  }
  for (const account of listCodexAccounts()) {
    try {
      const root = fs.realpathSync(account.sessionsDir);
      if (real.startsWith(root + path.sep)) return account.home;
    } catch {
      continue;
    }
  }
  return null;
}

function accountIdForLabel(label: string, existing: Set<string>): string {
  const base = label.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "account";
  for (let suffix = 0; ; suffix += 1) {
    const candidate = suffix === 0 ? base : `${base.slice(0, 32 - String(suffix).length - 1)}-${suffix}`;
    if (ACCOUNT_ID.test(candidate) && candidate !== DEFAULT_ID && !existing.has(candidate) && !fs.existsSync(managedHome(candidate)) && !fs.existsSync(retiredAccountArchive("codex", candidate))) return candidate;
  }
}

/** An install transfer's reservation (docs/design/install-memory-transfer.md
    §4.7): an id the import commits its bindings to before the account exists,
    held by an empty home directory, which every id choice skips. The account
    is made later by `createManagedCodexAccount(label, { id })`. */
export function reserveManagedCodexAccountId(label: string, taken: ReadonlySet<string> = new Set()): { id: string; home: string } {
  const cleanLabel = label.trim();
  if (!cleanLabel || cleanLabel.length > 80 || /[\u0000-\u001f\u007f]/.test(cleanLabel)) throw new InvalidAccountLabelError();
  return withRegistryLock(() => {
    const registry = mutableRegistry();
    const id = accountIdForLabel(cleanLabel, new Set([...listCodexAccounts().map((account) => account.id), ...registry.retired.map((account) => account.id), ...taken]));
    const home = managedHome(id);
    fs.mkdirSync(path.dirname(home), { recursive: true, mode: 0o700 });
    fs.mkdirSync(home, { recursive: false, mode: 0o700 });
    fs.chmodSync(home, 0o700);
    return { id, home };
  }, false);
}

/** Gives back a reservation no account took: its home goes only while it is still empty. */
export function releaseManagedCodexAccountReservation(id: string): void {
  if (!ACCOUNT_ID.test(id) || id === DEFAULT_ID) return;
  withRegistryLock(() => {
    if (mutableRegistry().accounts.some((account) => account.id === id)) return;
    try { fs.rmdirSync(managedHome(id)); } catch { /* gone, or no longer empty: kept */ }
  }, false);
}

export function createManagedCodexAccount(label: string, options: { id?: string } = {}): CodexAccount {
  const cleanLabel = label.trim();
  if (!cleanLabel || cleanLabel.length > 80 || /[\u0000-\u001f\u007f]/.test(cleanLabel)) throw new InvalidAccountLabelError();
  return withRegistryLock(() => {
    const registry = mutableRegistry();
    if (options.id !== undefined) {
      /* A reserved id: made once. A second call (a recovery after a stop)
         answers with the account the first made, and an empty home the first
         left behind is taken over; anything else in it refuses. */
      const reserved = options.id;
      if (!ACCOUNT_ID.test(reserved) || reserved === DEFAULT_ID || registry.retired.some((account) => account.id === reserved)) throw new UnsafeCodexHomeError();
      const made = registry.accounts.find((account) => account.id === reserved);
      if (made) { if (made.label !== cleanLabel) throw new UnsafeCodexHomeError(); return asAccount(made); }
      const home = managedHome(reserved);
      if (fs.existsSync(home)) {
        if (fs.readdirSync(home).length === 0) fs.rmdirSync(home);
        else if (!removeHistoryFreeAccountHome("codex", reserved, home)) throw new UnsafeCodexHomeError();
      }
    }
    const id = options.id ?? accountIdForLabel(cleanLabel, new Set([...listCodexAccounts().map((account) => account.id), ...registry.retired.map((account) => account.id)]));
    const home = managedHome(id);
    let createdHome = false;
    try {
      fs.mkdirSync(path.dirname(home), { recursive: true, mode: 0o700 });
      fs.mkdirSync(home, { recursive: false, mode: 0o700 });
      createdHome = true;
      fs.chmodSync(home, 0o700);
      for (const entry of OVERLAY_LINKS) fs.symlinkSync(path.join(legacyHome(), entry), path.join(home, entry));
      fs.mkdirSync(path.join(home, "plugins"), { mode: 0o700 });
      fs.symlinkSync(path.join(legacyHome(), "plugins", "cache"), path.join(home, "plugins", "cache"));
      const stored: StoredAccount = { id, label: cleanLabel, kind: "managed", createdAt: Date.now(), loginPane: null };
      withAccountMutationLock(() => {
        const current = mutableRegistry();
        if (current.accounts.some(item => item.id === id) || current.retired.some(item => item.id === id)) throw new UnsafeCodexHomeError();
        writeRegistry({ ...current, accounts: [...current.accounts, stored] });
      });
      return asAccount(stored);
    } catch (error) {
      if (createdHome) {
        try {
          if (!removeHistoryFreeAccountHome("codex", id, home)) console.warn("[codex accounts] failed-account home cleanup is incomplete");
        } catch (cleanupError) {
          console.warn("[codex accounts] preserving failed-account home after history cleanup refusal");
          if (cleanupError instanceof AccountHistoryInventoryBlockedError) throw cleanupError;
        }
        /* A reserved id stays reserved: bindings already name it. */
        if (options.id !== undefined) { try { fs.mkdirSync(home, { mode: 0o700 }); } catch { /* still there */ } }
      }
      throw error;
    }
  }, false);
}

function writeJournal(id: string, phase: AccountRemovalJournalPhase | null, rewrites?: readonly AccountPathRewrite[]): void {
  withAccountMutationLock(() => {
    const current = mutableRegistry();
    writeRegistry({ ...current, removals: withAccountRemovalJournal(current.removals, id, phase, rewrites) });
  });
}

/** The registry once `id` is removed: it leaves, a retired record points at
    its archive, and its journal record moves to `scrubbing`. */
function withAccountRetired(registry: Registry, id: string): Registry {
  const previous = registry.retired.find((account) => account.id === id);
  const label = registry.accounts.find((account) => account.id === id)?.label ?? previous?.label ?? id;
  return {
    ...registry,
    active: registry.active === id ? fallbackAccountId(registry, id) ?? DEFAULT_ID : registry.active,
    spendCredits: registry.spendCredits?.filter(accountId => accountId !== id),
    accounts: registry.accounts.filter((account) => account.id !== id),
    retired: [...registry.retired.filter((account) => account.id !== id), { id, label, retiredAt: previous?.retiredAt ?? Date.now(), archived: true }],
    removals: withAccountRemovalJournal(registry.removals, id, "scrubbing"),
  };
}

function recoverRemovalsLocked(accountId?: string): { recovered: string[]; unresolved: string[] } {
  const registry = mutableRegistry();
  const recovered: string[] = [];
  const unresolved: string[] = [];
  for (const entry of registry.removals) {
    if (accountId !== undefined && entry.id !== accountId) continue;
    if (accountRemovalInFlight("codex", entry.id)) continue;
    let settled: "retired" | "restored" | null = null;
    try {
      settled = recoverManagedAccountRemoval({
        engine: "codex",
        accountId: entry.id,
        home: managedHome(entry.id),
        entry,
        listed: registry.accounts.some((account) => account.id === entry.id),
        retiredInPlace: registry.retired.some((account) => account.id === entry.id && !account.archived),
        fallbackAccountId: fallbackAccountId(registry, entry.id),
        commitRetired: () => {
          withAccountMutationLock(() => writeRegistry(withAccountRetired(mutableRegistry(), entry.id)));
        },
        clearJournal: () => writeJournal(entry.id, null),
      });
    } catch {
      /* stays journaled; one stuck record never blocks another account */
    }
    (settled ? recovered : unresolved).push(entry.id);
  }
  return { recovered, unresolved };
}

/** Settles removals a crash interrupted (issue #1857): an unfinished move is
    undone, a committed one is finished. */
export function recoverInterruptedCodexAccountRemovals(accountId?: string): { recovered: string[]; unresolved: string[] } {
  return withRegistryLock(() => recoverRemovalsLocked(accountId), false);
}

let startupRecoveryDone = false;
/** Runs recovery once per process, on the first listing. A held registry lock
    means another mutation is running; the next listing tries again. */
function recoverRemovalsAtStartup(): void {
  if (startupRecoveryDone) return;
  if (!hotStateSqliteWriterReady(stateDir())) return;
  const loaded = readRegistry();
  if (loaded.corrupt || loaded.registry.removals.length === 0) {
    startupRecoveryDone = true;
    return;
  }
  if (fs.existsSync(registryLockPath()) && !registryLockOwnerGone(registryLockPath())) return;
  try {
    recoverInterruptedCodexAccountRemovals();
    startupRecoveryDone = true;
  } catch {
    /* busy: retried by the next listing */
  }
}

function codexArchiveRewrites(home: string, archive: string): AccountPathRewrite[] {
  const spellings = [home];
  try { const real = fs.realpathSync(home); if (real !== home) spellings.push(real); } catch { /* the lexical spelling still applies */ }
  return spellings.map((from) => ({ from, to: archive }));
}

/**
 * Removes a managed account (issue #1857). The whole home, rollouts and
 * provider state included, moves in one rename into
 * `shared/codex/retired/<id>/`; registry paths move with it, the scanner and
 * `/api/log` keep reading `sessions/` there, and only `auth.json` and the
 * Viewer's overlay links are deleted.
 */
export function removeManagedCodexAccount(id: string): AccountArchiveRemovalReport {
  return withRegistryLock(() => {
    if (codexAccountLoginBusy(id)) throw new CodexLoginBusyError();
    recoverRemovalsLocked();
    const registry = mutableRegistry();
    const existing = registry.accounts.find((account) => account.id === id);
    if (!existing) throw new UnknownAccountError(id);
    let before: Registry = { ...registry, removals: withAccountRemovalJournal(registry.removals, id, null) };
    return removeManagedAccountIntoArchive({
      engine: "codex",
      accountId: id,
      fallbackAccountId: fallbackAccountId(registry, id),
      home: managedHome(id),
      homeIsSafe: () => managedHomeIsSafe(id, true),
      unsafeHome: () => new UnsafeCodexHomeError(),
      rewrites: codexArchiveRewrites,
      validate: () => {
        const current = mutableRegistry();
        const account = current.accounts.find(item => item.id === id);
        if (!account || account.createdAt !== existing.createdAt) throw new UnknownAccountError(id);
        if (account.loginReservation) throw new CodexLoginBusyError();
        before = { ...current, removals: withAccountRemovalJournal(current.removals, id, null) };
      },
      registry: {
        journal: (phase, rewrites) => writeJournal(id, phase, rewrites),
        commitRetired: () => writeRegistry(withAccountRetired(mutableRegistry(), id)),
        restore: () => writeRegistry(before),
      },
    });
  }, false);
}


export async function removeManagedCodexAccountAsync(id: string): Promise<AccountArchiveRemovalReport> {
  try { return await runAccountRemoval("codex", id); }
  catch (error) {
    const prototypes: Record<string, object> = { AccountHistoryInventoryBlockedError: AccountHistoryInventoryBlockedError.prototype, AccountRemovalBlockedError: AccountRemovalBlockedError.prototype, AccountArchiveUnavailableError: AccountArchiveUnavailableError.prototype, AccountMutationBusyError: AccountMutationBusyError.prototype, UnknownAccountError: UnknownAccountError.prototype, CorruptCodexAccountsError: CorruptCodexAccountsError.prototype, UnsafeCodexHomeError: UnsafeCodexHomeError.prototype, CodexLoginBusyError: CodexLoginBusyError.prototype };
    if (error instanceof Error && prototypes[error.name]) Object.setPrototypeOf(error, prototypes[error.name]);
    throw error;
  }
}

/**
 * Removes Main from Delegatus. Nothing under its home is touched: the
 * registry records it as hidden, so it leaves every list and is never picked
 * again, and its sessions stay readable as retained history. Routing, pins,
 * owed deliveries and migrations aimed at it settle as for a managed removal.
 */
export function hideLegacyCodexAccount(): AccountRetirementReport {
  return withRegistryLock(() => {
    const registry = mutableRegistry();
    if (registry.legacyHidden) throw new UnknownAccountError(DEFAULT_ID);
    const fallback = fallbackAccountId(registry, DEFAULT_ID);
    return retireAccountInPlace({
      engine: "codex",
      accountId: DEFAULT_ID,
      fallbackAccountId: fallback,
      commit: () => writeRegistry({ ...mutableRegistry(), legacyHidden: true, spendCredits: registry.spendCredits?.filter(id => id !== DEFAULT_ID), ...(registry.active === DEFAULT_ID && fallback ? { active: fallback } : {}) }),
    });
  });
}

/** Lists Main again after {@link hideLegacyCodexAccount}; its home was never touched. */
export function restoreLegacyCodexAccount(): void {
  withRegistryLock(() => {
    const { legacyHidden, ...registry } = mutableRegistry();
    if (!legacyHidden) throw new UnknownAccountError(DEFAULT_ID);
    writeRegistry(registry);
  });
}

/** The caller holds the registry lock; older retired homes use the same
 * journaled move and path rewrites as newly removed accounts. */
function archiveRetiredCodexHome(id: string): AccountArchiveRemovalReport {
  let before = mutableRegistry();
  return removeManagedAccountIntoArchive({
    engine: "codex", accountId: id, home: managedHome(id),
    homeIsSafe: () => managedHomeIsSafe(id, true),
    unsafeHome: () => new UnsafeCodexHomeError(),
    rewrites: codexArchiveRewrites,
    validate: () => {
      const current = mutableRegistry();
      if (current.accounts.some(account => account.id === id) || !current.retired.some(account => account.id === id && !account.archived)) throw new UnknownAccountError(id);
      before = current;
    },
    registry: {
      journal: (phase, rewrites) => writeJournal(id, phase, rewrites),
      commitRetired: () => writeRegistry(withAccountRetired(mutableRegistry(), id)),
      restore: () => writeRegistry(before),
    },
  });
}

/** Removes safe failed-login homes, moves retired-in-place homes into the
 * shared archive, and retries incomplete credential cleanup. Archived
 * sessions remain retained. */
export function cleanupOrphanedCodexHomes(): AccountOrphanCleanupReport {
  return withRegistryLock(() => {
    /* A removal whose archive still holds its sign-in file stays journaled;
       it is named here so the dialog never reports that file deleted. */
    const recovery = recoverRemovalsLocked();
    const registry = mutableRegistry();
    const registered = new Set(registry.accounts.map((account) => account.id));
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(codexAccountsRoot(), { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { removed: [], unresolved: [...recovery.unresolved].sort() }; throw error; }
    const removed: string[] = [];
    const unresolved: string[] = [...recovery.unresolved];
    const archived: NonNullable<AccountOrphanCleanupReport["archived"]> = [];
    const historyReports: Record<string, AccountHistoryInventoryReport> = {};
    for (const entry of entries) {
      if (registered.has(entry.name)) continue;
      if (unresolved.includes(entry.name)) continue;
      if (accountRemovalBlockers("codex", entry.name).length > 0) { unresolved.push(entry.name); continue; }
      if (!entry.isDirectory() || !managedHomeIsSafe(entry.name, true)) { unresolved.push(entry.name); continue; }
      const retired = registry.retired.find((account) => account.id === entry.name);
      if (retired) {
        if (retired.archived) { unresolved.push(entry.name); continue; }
        try {
          const report = archiveRetiredCodexHome(entry.name);
          archived.push({ id: entry.name, files: report.files, bytes: report.bytes });
          if (report.cleanupPending) unresolved.push(entry.name);
        } catch { unresolved.push(entry.name); }
        continue;
      }
      let history: AccountHistoryInventoryReport;
      try { history = accountHistoryInventory("codex", entry.name, managedHome(entry.name)); }
      catch (error) {
        if (error instanceof AccountHistoryInventoryBlockedError) historyReports[entry.name] = error.report;
        unresolved.push(entry.name); continue;
      }
      if (history.artifacts.some((artifact) => artifact.history)) { historyReports[entry.name] = history; unresolved.push(entry.name); continue; }
      try {
        if (removeHistoryFreeAccountHome("codex", entry.name, managedHome(entry.name))) removed.push(entry.name);
        else unresolved.push(entry.name);
      }
      catch (error) {
        if (error instanceof AccountHistoryInventoryBlockedError) historyReports[entry.name] = error.report;
        unresolved.push(entry.name);
      }
    }
    return {
      removed: removed.sort(),
      unresolved: unresolved.sort(),
      ...(archived.length > 0 ? { archived: archived.sort((left, right) => left.id.localeCompare(right.id)) } : {}),
      ...(Object.keys(historyReports).length > 0 ? { history: historyReports } : {}),
    };
  }, false);
}

export function setCodexAccountLoginPane(id: string, loginPane: LoginPane | null): void {
  withRegistryLock(() => {
    const registry = mutableRegistry();
    const index = registry.accounts.findIndex((account) => account.id === id);
    if (index < 0) throw new UnknownAccountError(id);
    const accounts = [...registry.accounts];
    accounts[index] = { ...accounts[index]!, loginPane };
    writeRegistry({ ...registry, accounts });
  });
}
