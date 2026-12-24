"use client";

import { parseProjectAccountsView, type ProjectAccountsEngine, type ProjectAccountsView } from "./projectAccountsView";

/*
 * One project's account view, shared by the board's bar, its ⋯ menu and the
 * phone. A tick is drawn at once and saved behind it: while one save is on its
 * way the next ones wait and only the latest is sent. A save that fails drops
 * the drawn choice, so the ticks stand where the server's record has them.
 */

const ROUTE = "/api/account-project-bindings";

/** Why a tick went back. */
export type ProjectChoiceFailure = "changed" | "busy" | "damaged" | "offline" | "refused";

export interface ProjectAccountsSnapshot {
  view: ProjectAccountsView | null;
  /** The view could not be read. A view read earlier outlives a dropped connection. */
  failed: boolean;
  /** This reader may not see the project's accounts, so nothing offers them. */
  hidden: boolean;
  /** The choice drawn ahead of its save; null is any account. */
  drafts: Partial<Record<ProjectAccountsEngine, string[] | null>>;
  failures: Partial<Record<ProjectAccountsEngine, ProjectChoiceFailure>>;
}

export const EMPTY_PROJECT_ACCOUNTS: ProjectAccountsSnapshot = { view: null, failed: false, hidden: false, drafts: {}, failures: {} };

export interface ProjectAccountsStore {
  project: string;
  getSnapshot: () => ProjectAccountsSnapshot;
  subscribe: (listener: () => void) => () => void;
  read: () => Promise<void>;
  /** `accounts` is every account the choice was made from. */
  choose: (engine: ProjectAccountsEngine, accountIds: string[] | null, accounts: readonly string[]) => void;
  dismissFailure: (engine: ProjectAccountsEngine) => void;
}

/** One choice, with what its maker was looking at. */
interface QueuedChoice { accountIds: string[] | null; workspace: string[] | null; accounts: readonly string[] }

const without = <T extends object>(record: T, key: keyof T): T => {
  const rest = { ...record };
  delete rest[key];
  return rest;
};

export function createProjectAccountsStore(project: string): ProjectAccountsStore {
  let snapshot = EMPTY_PROJECT_ACCOUNTS;
  const listeners = new Set<() => void>();
  const patch = (change: Partial<ProjectAccountsSnapshot>) => {
    snapshot = { ...snapshot, ...change };
    for (const listener of listeners) listener();
  };
  /** Counts reads and landed saves: a read answers only if nothing newer did. */
  let version = 0;
  const queued = new Map<ProjectAccountsEngine, QueuedChoice>();
  const saving = new Set<ProjectAccountsEngine>();

  const read = async () => {
    const mine = ++version;
    let status = 0;
    let view: ProjectAccountsView | null = null;
    try {
      const response = await fetch(`${ROUTE}?project=${encodeURIComponent(project)}`, { cache: "no-store" });
      status = response.status;
      if (response.ok) view = parseProjectAccountsView(await response.json());
    } catch {
      status = 0;
    }
    if (mine !== version || saving.size > 0) return;
    if (view?.project === project) return patch({ view, failed: false, hidden: false });
    if (status === 401 || status === 403) return patch({ view: null, failed: false, hidden: true });
    /* A damaged record is an answer: the view it replaces no longer stands. */
    if (status === 409) return patch({ view: null, failed: true, hidden: false });
    if (snapshot.view === null) patch({ failed: true, hidden: false });
  };

  /** Only the saved engine's block is taken: the other one may have a newer save of its own. */
  const land = (engine: ProjectAccountsEngine, body: unknown): boolean => {
    const answered = parseProjectAccountsView(body);
    const block = answered?.project === project ? answered.engines.find((item) => item.engine === engine) : undefined;
    if (!block || !snapshot.view) return false;
    version += 1;
    patch({ view: { ...snapshot.view, engines: snapshot.view.engines.map((item) => item.engine === engine ? block : item) } });
    return true;
  };

  const blockOf = (engine: ProjectAccountsEngine) => snapshot.view?.engines.find((item) => item.engine === engine);

  const save = async (engine: ProjectAccountsEngine, { accountIds, workspace, accounts }: QueuedChoice): Promise<ProjectChoiceFailure | null> => {
    const expected = blockOf(engine)?.bound ?? null;
    try {
      const response = await fetch(ROUTE, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "choose", project, engine, accountIds, expected, expectedWorkspace: workspace, expectedAccounts: accounts }),
      });
      const body = await response.json().catch(() => null) as { error?: unknown; project?: unknown } | null;
      const landed = land(engine, body?.project);
      if (response.ok) return landed ? null : "refused";
      return body?.error === "CHANGED" ? "changed" : body?.error === "BUSY" ? "busy" : body?.error === "RECORD_UNREADABLE" ? "damaged" : "refused";
    } catch {
      return "offline";
    }
  };

  const drain = async (engine: ProjectAccountsEngine) => {
    saving.add(engine);
    let failure: ProjectChoiceFailure | null = null;
    while (queued.has(engine) && !failure) {
      const choice = queued.get(engine)!;
      queued.delete(engine);
      failure = await save(engine, choice);
    }
    queued.delete(engine);
    saving.delete(engine);
    patch({
      drafts: without(snapshot.drafts, engine),
      failures: failure ? { ...snapshot.failures, [engine]: failure } : without(snapshot.failures, engine),
    });
    if (failure) void read();
  };

  return {
    project,
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    read,
    choose: (engine, accountIds, accounts) => {
      queued.set(engine, { accountIds, workspace: blockOf(engine)?.workspace ?? null, accounts });
      patch({ drafts: { ...snapshot.drafts, [engine]: accountIds }, failures: without(snapshot.failures, engine) });
      if (!saving.has(engine)) void drain(engine);
    },
    dismissFailure: (engine) => {
      if (snapshot.failures[engine]) patch({ failures: without(snapshot.failures, engine) });
    },
  };
}

const stores = new Map<string, ProjectAccountsStore>();

export function projectAccountsStore(project: string): ProjectAccountsStore {
  let store = stores.get(project);
  if (!store) stores.set(project, store = createProjectAccountsStore(project));
  return store;
}

export function resetProjectAccountsStoresForTests(): void {
  stores.clear();
}
