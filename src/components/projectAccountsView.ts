// The project view the binding route serves, and the crash-safe read of it.

/** One engine's block of the project view served by /api/account-project-bindings. */
export interface ProjectAccountsEngineView {
  engine: "claude" | "codex";
  nextChosenAccountId?: string | null;
  restricted: boolean;
  allowed: { accountId: string; label: string }[];
  carrying: { accountId: string; label: string }[];
  /** Accounts somebody deliberately chose from outside the pool, newest first. */
  outsidePool: { accountId: string; label: string; at: string; actor: "operator" | "agent" }[];
  /** Fallback accounts of the pool; every other allowed account is primary. */
  fallbackIds?: string[];
  /** Ceilings a person set on this project, per account; absent means the default. */
  storedCeilings?: Record<string, number>;
  /** Weekly ceilings each allowed account answers to, the default included. */
  ceilings?: Record<string, number>;
  /** Accounts whose latest reading is over their ceiling. */
  overCeiling?: { accountId: string; window: string; usedPercent: number; ceiling: number; resetsAt: number | null }[];
  /** Every allowed account is over its ceiling, so the least used one is next. */
  ceilingsIgnored?: boolean;
}

export interface ProjectAccountsView {
  project: string;
  engines: ProjectAccountsEngineView[];
}

/** Crash-safe read of the route's project view; anything malformed renders nothing. */
export function parseProjectAccountsView(body: unknown): ProjectAccountsView | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  if (typeof record.project !== "string" || !record.project) return null;
  const engines = record.engines;
  if (!engines || typeof engines !== "object") return null;
  const parsed = (["claude", "codex"] as const).flatMap((engine) => {
    const block = (engines as Record<string, unknown>)[engine];
    if (!block || typeof block !== "object") return [];
    const view = block as Record<string, unknown>;
    const accounts = (value: unknown) => Array.isArray(value)
      ? value.flatMap((item) => {
          if (!item || typeof item !== "object") return [];
          const entry = item as Record<string, unknown>;
          return typeof entry.accountId === "string" && entry.accountId
            ? [{ accountId: entry.accountId, label: typeof entry.label === "string" && entry.label ? entry.label : entry.accountId }]
            : [];
        })
      : [];
    const outsidePool = Array.isArray(view.outsidePool)
      ? view.outsidePool.flatMap((item) => {
          if (!item || typeof item !== "object") return [];
          const entry = item as Record<string, unknown>;
          if (typeof entry.accountId !== "string" || !entry.accountId) return [];
          return [{
            accountId: entry.accountId,
            label: typeof entry.label === "string" && entry.label ? entry.label : entry.accountId,
            at: typeof entry.at === "string" ? entry.at : "",
            actor: entry.actor === "agent" ? "agent" as const : "operator" as const,
          }];
        })
      : [];
    const rows = Array.isArray(record.bindings)
      ? record.bindings.flatMap((item) => {
          if (!item || typeof item !== "object") return [];
          const row = item as Record<string, unknown>;
          return row.engine === engine && typeof row.accountId === "string" ? [row] : [];
        })
      : [];
    const numbers = (value: unknown) => value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value as Record<string, unknown>)
        .filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1])))
      : {};
    const overCeiling = Array.isArray(view.overCeiling)
      ? view.overCeiling.flatMap((item) => {
          if (!item || typeof item !== "object") return [];
          const entry = item as Record<string, unknown>;
          if (typeof entry.accountId !== "string" || typeof entry.usedPercent !== "number" || typeof entry.ceiling !== "number") return [];
          return [{
            accountId: entry.accountId,
            window: typeof entry.window === "string" ? entry.window : "weekly",
            usedPercent: entry.usedPercent,
            ceiling: entry.ceiling,
            resetsAt: typeof entry.resetsAt === "number" ? entry.resetsAt : null,
          }];
        })
      : [];
    const fallbackIds = rows.filter((row) => row.fallback === true).map((row) => row.accountId as string);
    const storedCeilings: Record<string, number> = Object.fromEntries(rows.flatMap((row) => typeof row.ceiling === "number" ? [[row.accountId as string, row.ceiling]] : []));
    const ceilings = numbers(view.ceilings);
    return [{
      engine,
      ...(fallbackIds.length ? { fallbackIds } : {}),
      ...(Object.keys(storedCeilings).length ? { storedCeilings } : {}),
      ...(Object.keys(ceilings).length ? { ceilings } : {}),
      ...(overCeiling.length ? { overCeiling } : {}),
      ...(view.ceilingsIgnored === true ? { ceilingsIgnored: true } : {}),
      ...(typeof view.nextChosenAccountId === "string" ? { nextChosenAccountId: view.nextChosenAccountId } : {}),
      restricted: view.restricted === true,
      allowed: accounts(view.allowed),
      carrying: accounts(view.carrying),
      outsidePool,
    }];
  });
  return { project: record.project, engines: parsed };
}
