import { listClaudeAccounts } from "@/lib/accounts/claude";
import { listCodexAccounts } from "@/lib/accounts/codex";
import { accountProjectBindings, allowedAccountIdsForProject, type BindingEngine } from "@/lib/accounts/projectBindings";
import { existingTeamStore } from "./store";

/*
 * What a workspace member may read of the accounts a record names
 * (docs/design/team-memory-and-workspaces.md §5.2): the accounts on the
 * project's list for their engine, and nothing of any other. A project with no
 * list shows a member no account, so every id, label, hold and reset time is
 * withheld there. An unreadable binding record reads as no list.
 */

type Row = Record<string, unknown>;

const ACCOUNT_ID = /^(?:account|accountId|accountOverride|\w+AccountId|\w+AccountPin)$/;
const ACCOUNT_IDS = /^(?:\w+AccountIds|\w+Accounts|accountHolds)$/;
const RESETS = new Set(["resetsAt", "resetAt", "resetLabel"]);
/** The name shown for the account beside it. */
const ACCOUNT_LABEL = /^(?:account|source|target)Label$/;
/** What an agent or a person wrote. The member may read it as it stands. */
export const AUTHORED = new Set(["report", "verdict", "stageReports", "decisionAnswers", "handoff",
  // The same in a runtime session, its attentions and its events.
  "request", "item", "liveTurn", "voiceDeliveries", "voiceTranscript"]);
/** Sentences the controller composes, some of them around an account. */
export const CONTROLLER_TEXT = new Set(["stateDetail", "detail", "parkDetail", "summary", "error", "failure", "reason", "pendingReason", "outcome", "lastFailure", "lastWriterFailure"]);

const engineOf = (row: Row): string | null => {
  // An answer about one conversation or seat speaks of that one's engine.
  for (const holder of [row, row.effectiveRole, row.sessionKey, row.role, row.conversation, row.seat] as (Row | null | undefined)[]) {
    if (holder && typeof holder === "object" && typeof holder.engine === "string") return holder.engine;
  }
  return null;
};

export interface MemberAccounts {
  /** Whether the project's list for `engine` holds the account. An id whose
      engine the record does not say must be on both lists, because the two
      engines share the id of their main account. */
  shows(engine: string | null, account: string): boolean;
  /** The record without what it says of accounts the list does not hold. */
  project<T>(value: T, engine?: string | null): T;
  /** One controller sentence, without the account it names and its reset. */
  sentence(text: string, engine: string | null): string;
}

/** One projection per project and answer: the lists are read once, on first use. */
export function memberAccounts(project: string | null | undefined): MemberAccounts {
  const pools = new Map<BindingEngine, ReadonlySet<string> | null>();
  const labels = new Map<BindingEngine, ReadonlySet<string>>();
  const pool = (engine: string | null): ReadonlySet<string> | null => {
    if (engine !== "claude" && engine !== "codex") return null;
    if (!pools.has(engine)) {
      let ids: string[] | null = null;
      try { ids = allowedAccountIdsForProject(project, engine); } catch { /* no list can be shown */ }
      pools.set(engine, ids && new Set(ids));
    }
    return pools.get(engine)!;
  };
  const shows = (engine: string | null, account: string): boolean => engine === null
    ? Boolean(pool("claude")?.has(account) && pool("codex")?.has(account))
    : pool(engine)?.has(account) ?? false;
  /** A sentence carries the account's label where it has one. */
  const named = (engine: string | null, name: string): boolean => {
    if (shows(engine, name)) return true;
    const ids = pool(engine);
    if (!ids || (engine !== "claude" && engine !== "codex")) return false;
    if (!labels.has(engine)) {
      let listed: { label: string }[] = [];
      try { listed = engine === "claude" ? listClaudeAccounts(ids) : listCodexAccounts(ids); } catch { /* no label can be shown */ }
      labels.set(engine, new Set(listed.map(account => account.label)));
    }
    return labels.get(engine)!.has(name);
  };
  const sentence = (text: string, engine: string | null): string => {
    if (!/account|reset|offered by/i.test(text)) return text;
    const unlisted = pool(engine) === null;
    let out = text
      .replace(/(waiting for [^;]*?) on account ([^;]+?)((?: to reset at \S+?)?(?: \([^;)]*\))?)(?=;|$)/g, (all, head: string, name: string) => named(engine, name) ? all : head)
      .replace(/\bthe switch to (\S+)(?= is already applying)/g, (all, name: string) => named(engine, name) ? all : "the switch")
      .replace(/waiting for account ([^;]+?) (?:to reset at [^;\s]+|until a new reading shows capacity)/g, (all, name: string) => named(engine, name) ? all : "waiting for an account")
      .replace(/\b(claude|codex|copilot|antigravity) account ([^\s,]+)(?=,| (?:is|cannot|which)\b)/gi, (all, of: string, name: string) => named(of.toLowerCase(), name) ? all : `${all.slice(0, of.length)} account`)
      .replace(/\b(account) "([^"]+)"/gi, (all, word: string, name: string) => named(engine, name) ? all : word)
      .replace(/\b(account):? ([^\s:;"]+)(?=:)/gi, (all, word: string, name: string) => named(engine, name) ? all : word);
    if (unlisted) {
      out = out
        .replace(/; earliest reset [^;\s]+/g, "")
        .replace(/; resetsAt=\S+/g, "")
        .replace(/ \(resets [^)]*\)/gi, "")
        .replace(/serviceTier (\S+) (?:is )?offered by: [^;]*/g, "serviceTier $1")
        .replace(/; last: [\s\S]*\breset[\s\S]*$/i, "");
    }
    return out;
  };

  const walk = (value: unknown, engine: string | null, concealed: boolean): unknown => {
    if (Array.isArray(value)) return value.map(item => walk(item, engine, concealed));
    if (!value || typeof value !== "object") return value;
    const row = value as Row;
    const own = engineOf(row) ?? engine;
    const ids = Object.keys(row).filter(key => ACCOUNT_ID.test(key));
    const hides = (id: unknown) => typeof id === "string" && !shows(own, id);
    const primary = row.accountId ?? ids.map(key => row[key]).find(id => typeof id === "string");
    // A reset time belongs to the account beside it, else to the one around it.
    const conceals = typeof primary === "string" ? hides(primary) : ids.length ? pool(own) === null : concealed;
    const out: Row = {};
    for (const [key, item] of Object.entries(row)) {
      // A seat keeps a fingerprint of the login it started on; no member reads it.
      if (key === "authCredentialBaseline") continue;
      if (AUTHORED.has(key)) out[key] = item;
      // A reseat's answer names the account it chose as `targetId`.
      else if (key === "targetId" && "targetLabel" in row) out[key] = hides(item) ? null : item;
      else if (typeof item === "string") {
        if (ACCOUNT_LABEL.test(key)) { if (named(own, item)) out[key] = item; }
        // The one id its readers take as text: they show no name for "".
        else if (ACCOUNT_ID.test(key)) out[key] = !hides(item) ? item : key === "targetAccountId" ? "" : null;
        else if (key === "accountRef") out[key] = item === "unknown" || !hides(item.replace(/^managed:/, "")) ? item : "unknown";
        else if (conceals && RESETS.has(key)) out[key] = null;
        else out[key] = CONTROLLER_TEXT.has(key) ? sentence(item, own) : item;
      } else if (conceals && RESETS.has(key)) out[key] = null;
      else if (Array.isArray(item) && ACCOUNT_IDS.test(key)) {
        out[key] = item.filter(entry => typeof entry === "string" ? !hides(entry)
          : !(entry && typeof entry === "object") || typeof (entry as Row).accountId !== "string"
            || shows(engineOf(entry as Row) ?? own, (entry as Row).accountId as string)).map(entry => walk(entry, own, conceals));
      } else if (key === "hold" && item && typeof item === "object" && hides((item as Row).accountId)) continue;
      else if (key === "providerWait" && item && typeof item === "object") {
        const wait = item as Row;
        const seen = walk(wait, own, conceals) as Row;
        /* The provider's own refusal says when that account resets. */
        const hidden = typeof wait.accountId === "string" ? hides(wait.accountId) : pool(own) === null;
        out[key] = hidden && typeof wait.text === "string" ? { ...seen, text: (wait.condition as Row | undefined)?.label ?? "" } : seen;
      } else out[key] = walk(item, own, conceals);
    }
    return out;
  };
  return { shows, sentence, project: (value, engine = null) => walk(value, engine, pool(engine) === null) as typeof value };
}

/** Every setting the lists above are read from, for an answer kept beside its
    source: the bindings, and the defaults of the workspaces in reach. */
export function memberAccountsRevision(workspaceIds: readonly string[]): string {
  try {
    const store = existingTeamStore();
    return JSON.stringify([accountProjectBindings(), store ? workspaceIds.map(id => store.workspaceDefaults(id)) : []]);
  } catch { return "unreadable"; }
}
