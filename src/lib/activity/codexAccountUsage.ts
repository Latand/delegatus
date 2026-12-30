import { listCodexAccounts, type CodexAccount } from "@/lib/accounts/codex";
import { CodexAppServerClient } from "@/lib/accounts/codexAppServer";

import type { CodexUsageReading } from "./codexOutside";
import { codexLogin, readCodexLoginHistory, writeCodexLoginHistory, type CodexLogin, type CodexLoginHistory, type SeenCodexLogin } from "./codexLogin";
import { DAY, USAGE_RETENTION_DAYS } from "./tokenStore";
import { accountKey } from "./tokenUsage";

/*
 * Each Codex account's daily total, read for the Activity page through the
 * app-server connection the account limits use. The only request is
 * `account/usage/read`, which starts no model turn. The page's own refresh
 * drives it: nothing runs while nobody is looking, the answer never waits for a
 * read, and readings live in memory, one per listed account. Nothing about an
 * account is logged; a digest of its login is kept, so that a login replaced in
 * place is noticed across a restart (codexLogin.ts).
 */

export const CODEX_USAGE_TTL_MS = 10 * 60_000;
export const CODEX_USAGE_RETRY_MS = 5 * 60_000;
const DEADLINE_MS = 20_000;

export interface CodexUsageDependencies {
  accounts(): ReadonlyArray<Pick<CodexAccount, "id" | "label" | "home" | "createdAt" | "authPresent">>;
  start(home: string): Promise<Pick<CodexAppServerClient, "readDailyUsage" | "close">>;
  login(home: string): CodexLogin;
  history: { read(): CodexLoginHistory; write(history: CodexLoginHistory): void };
  now(): number;
  deadlineMs: number;
}

const production: CodexUsageDependencies = {
  // A harness or a rehearsal that switched provider probes off gets no read either.
  accounts: () => process.env.LLV_ACCOUNT_QUOTA_DISABLED === "1" ? [] : listCodexAccounts(),
  start: home => CodexAppServerClient.start({ home, protocolProfile: "quota" }),
  login: codexLogin,
  history: { read: readCodexLoginHistory, write: writeCodexLoginHistory },
  now: Date.now,
  deadlineMs: DEADLINE_MS,
};

interface Entry {
  identity: string;
  days: Map<string, number> | null;
  /** When the last read settled; null before the first one. */
  at: number | null;
  /** When the read that gave `days` began: a day that ended later was read in part. */
  readAt: number;
  stamp: number;
  inflight: Promise<void> | null;
}

const owner = (seen: SeenCodexLogin | undefined) => ({ login: seen?.login ?? null, since: seen?.since ?? null, past: seen?.past ?? [] });

export function createCodexAccountUsage(overrides: Partial<CodexUsageDependencies> = {}) {
  const deps = { ...production, ...overrides };
  const entries = new Map<string, Entry>();
  let stamps = 0;
  let history: CodexLoginHistory | null = null;

  const seenLogins = (): CodexLoginHistory => history ??= deps.history.read();

  /** The home's present login beside the ones it replaced. A change is written once, so a restart keeps it. */
  function seenLogin(key: string, { login, generation }: CodexLogin): SeenCodexLogin {
    const history = seenLogins(), held = history[key];
    if (held?.generation === generation) return held;
    const now = deps.now(), since = held ? now : null;
    // Past the hourly rows no local token is left to give an owner.
    // Logins without a name in a row are one span: a renewed token already looks like a change there.
    const earlier = held && held.login === null && held.past.at(-1)?.login === null ? held.past.slice(0, -1) : held?.past ?? [];
    const past = held ? [...earlier, { login: held.login, until: now }].filter(({ until }) => until >= now - (USAGE_RETENTION_DAYS + 1) * DAY) : [];
    const seen = history[key] = { login, generation, since, past };
    try { deps.history.write(history); }
    catch { console.warn("[activity] the Codex logins seen could not be saved"); }
    return seen;
  }

  /** One account's days, or null when they could not be had before the deadline. */
  async function read(home: string): Promise<Map<string, number> | null> {
    let expired = false;
    let client: Awaited<ReturnType<CodexUsageDependencies["start"]>> | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = (async () => {
      const started = await deps.start(home);
      if (expired) { started.close(); return null; }
      client = started;
      try { return await started.readDailyUsage(); }
      finally { started.close(); }
    })().catch(() => null);
    const deadline = new Promise<null>(resolve => {
      timer = setTimeout(() => { expired = true; client?.close(); resolve(null); }, deps.deadlineMs);
    });
    try { return await Promise.race([work, deadline]); }
    finally { clearTimeout(timer); }
  }

  function refresh(entry: Entry, home: string, generation: string): void {
    const began = deps.now();
    entry.inflight = read(home).then(days => {
      entry.inflight = null;
      // Another login took the home meanwhile: whose totals these are is unknown, and the next request starts over.
      if (deps.login(home).generation !== generation) { entry.days = null; entry.stamp = ++stamps; return; }
      // Said once per turn to failure; the cause can carry a path or an address, so none is printed.
      if (!days && (entry.days || entry.at === null)) console.warn("[activity] a Codex account's daily usage could not be read");
      entry.days = days;
      entry.at = deps.now();
      entry.readAt = began;
      entry.stamp = ++stamps;
    });
  }

  return {
    /** What is held for every listed account now; stale ones are read again behind the answer.
        A removed account whose login was seen follows them, to name the owner of its local tokens. */
    readings(): CodexUsageReading[] {
      let accounts: ReturnType<CodexUsageDependencies["accounts"]>;
      try { accounts = deps.accounts(); }
      catch { return []; }
      const listed = new Set<string>();
      if (!accounts.length) { entries.clear(); return []; }
      const readings = accounts.map((account): CodexUsageReading => {
        const key = accountKey("codex", account.id), name = `Codex · ${account.label}`;
        // A home that was signed out keeps the owner of what it spent before.
        if (!account.authPresent) return { key, name, days: null, ...owner(seenLogins()[key]), readAt: 0, stamp: 0 };
        listed.add(key);
        const present = deps.login(account.home), { generation } = present, seen = seenLogin(key, present);
        const identity = JSON.stringify([account.home, account.createdAt, generation]);
        let entry = entries.get(key);
        if (entry?.identity !== identity) entries.set(key, entry = { identity, days: null, at: null, readAt: 0, stamp: ++stamps, inflight: null });
        const age = entry.at === null ? Infinity : deps.now() - entry.at;
        if (!entry.inflight && age >= (entry.days ? CODEX_USAGE_TTL_MS : CODEX_USAGE_RETRY_MS)) refresh(entry, account.home, generation);
        return { key, name, days: entry.days, ...owner(seen), readAt: entry.readAt, stamp: entry.stamp };
      });
      for (const key of entries.keys()) if (!listed.has(key)) entries.delete(key);
      const named = new Set(readings.map(reading => reading.key));
      const removed = Object.entries(seenLogins()).filter(([key]) => !named.has(key))
        .map(([key, seen]): CodexUsageReading => ({ key, name: "", days: null, ...owner(seen), removed: true, readAt: 0, stamp: 0 }));
      return [...readings, ...removed];
    },
    /** Resolves once every read under way has settled. */
    async settled(): Promise<void> {
      await Promise.all([...entries.values()].map(entry => entry.inflight));
    },
  };
}

const shared = globalThis as typeof globalThis & { __delegatusCodexAccountUsage?: ReturnType<typeof createCodexAccountUsage> };
/** The process's one holder of readings; the tokens route is its only caller. */
export const codexAccountUsage = () => (shared.__delegatusCodexAccountUsage ??= createCodexAccountUsage()).readings();
