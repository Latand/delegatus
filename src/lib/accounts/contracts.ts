import type { Engine, EngineLimits, LimitWindow } from "@/lib/types";
import type { AccountSelectionSnapshot } from "./migration/contracts";

/** Public, secret-free account representation. Keep paths and CLI output server-side. */
export type AccountSummary = {
  id: string;
  label: string;
  kind: "legacy" | "managed";
  active: boolean;
  auth: {
    state: "authenticated" | "signed_out" | "unknown" | "error";
    method: string | null;
    email: string | null;
    plan: string | null;
    checkedAt: string | null;
  };
  limits: {
    state: "fresh" | "stale" | "unavailable";
    session: LimitWindow | null;
    weekly: LimitWindow | null;
    checkedAt: string | null;
  };
  login: LoginOperationSummary | null;
};

export type LoginPhase = "idle" | "starting" | "awaiting_browser" | "awaiting_storage_choice" | "awaiting_code" | "verifying" | "authenticated" | "canceling" | "canceled" | "timed_out" | "failed" | "interrupted";

export type LoginResult = {
  status: "success" | "failure" | "canceled";
  code: string;
  message: string;
};

export type LoginOperationSummary = {
  operationId: string;
  phase: LoginPhase;
  loginUrl: string | null;
  userCode?: string | null;
  acceptsCode: boolean;
  deadlineAt: string;
  result: LoginResult | null;
};

export type AccountCatalog = {
  claude: { active: string; accounts: AccountSummary[] };
  codex: { active: string; accounts: AccountSummary[] };
  /** GitHub Copilot accounts (docs/design/copilot-engine.md 3.9). `active` is
      empty until a managed account exists or one is selected. */
  copilot?: { active: string; accounts: CopilotAccountSummary[] };
  /** Antigravity CLI (`agy`) single host account (docs/design/antigravity-engine.md §3.6). */
  antigravity?: { active: string; accounts: AccountSummary[] };
};

/** A Copilot account adds the copyable login command a managed home needs. */
export type CopilotAccountSummary = AccountSummary & { loginCommand: string | null };

/** Every engine an account can launch. */
export type AccountEngineName = Extract<Engine, "claude" | "codex" | "copilot" | "antigravity">;

export type AccountContext = {
  engine: AccountEngineName;
  accountId: string;
  kind: "legacy" | "managed";
  home: string;
  transcriptRoot: string;
  env: NodeJS.ProcessEnv;
  /** Public configuration only. The credential is confined to env at launch. */
  claudeProvider?: { baseUrl: string; model: string; smallFastModel: string | null };
};

export type HeadlessSpawnAvailability =
  | { kind: "available"; account: AccountContext }
  | { kind: "exhausted"; resetsAt: number | null }
  | { kind: "unavailable" };

/** What a project's account binding (#1279) does to one launch's selection. */
export type ProjectSpawnResolution =
  | { kind: "available"; account: AccountContext; accountSelection?: AccountSelectionSnapshot }
  /** The launch named an account the project does not permit. Never downgraded
      to a fallback: crossing the boundary silently is the failure the binding
      exists to prevent. */
  | { kind: "not_allowed"; accountId: string; allowedAccountIds: string[] }
  /** Every account the project permits has a fresh zero-capacity sample. The
      caller reports and parks; an account outside the set is not a fallback. */
  | { kind: "exhausted"; resetsAt: number | null; allowedAccountIds: string[];
    /** The operator's account reserve held these accounts back (`accountReserve.ts`). */
    reserve?: { accountIds: string[]; reason: string } }
  | { kind: "unavailable"; allowedAccountIds: string[] }
  /** The launch named an account the operator hid («Сховати»). Never
      substituted: the work parks until it is reassigned. */
  | { kind: "inactive"; accountId: string; allowedAccountIds: string[] };

export type ProjectSpawnRequest = {
  /** Project the work belongs to; null resolves exactly as an unbound one. */
  project: string | null;
  /** Account the caller named — a pipeline stage's `account`, say. */
  requestedId?: string | null;
  /** Automatically selected recovery target: require current capacity without substituting another account. */
  requireCapacity?: boolean;
  /**
   * The operator's account reserve does not refuse `requestedId`: the operator
   * named that account themselves, or the check is continuity for work that
   * already runs on it. Every other named account is refused past the reserve.
   */
  reserveExempt?: boolean;
  /** Use subscription capacity for an automatic seat replacement. */
  ranking?: "seat-recovery";
  /**
   * An account this launch would rather use, with nobody having named it: the
   * one a previous attempt of the same work already ran on, say.
   *
   * Distinct from `requestedId` and the distinction is the rule itself. A
   * preference ORDERS candidates and the pool is the fence, so a preference the
   * project does not allow is dropped and an allowed account is picked instead;
   * a `requestedId` the project does not allow is refused, because nobody may
   * quietly substitute an account a caller actually named. Passing a continuity
   * hint as a pin makes a bound project REFUSE where the rule says it draws
   * from the pool — which is the automatic path failing on the useful side
   * rather than the dangerous one, but failing all the same.
   */
  preferredId?: string | null;
  /** The model the launch names, so a per-model quota window gates it (#1796). */
  model?: string | null;
  /** Accounts already attempted for this launch, deprioritized as before. */
  excludedIds?: string[];
  /** Accounts with terminal evidence that they cannot accept this launch.
      Removed from automatic candidates; explicit named choices stay explicit. */
  unavailableIds?: string[];
};

export interface AccountManager {
  list(): Promise<AccountCatalog>;
  add(engine: AccountEngineName, label: string): Promise<AccountSummary>;
  select(engine: AccountEngineName, accountId: string): Promise<AccountSummary>;
  status(engine: AccountEngineName, accountId: string, fresh: boolean): Promise<AccountSummary>;
  submitLoginInput(operationId: string, code: string): Promise<LoginOperationSummary>;
  cancelLogin(operationId: string): Promise<LoginOperationSummary>;
  resolveSpawn(engine: AccountEngineName, requestedId?: string | null): AccountContext;
  /**
   * The unattended, capacity-aware pick. Nothing names an account here, so this
   * is an AUTOMATIC selection and `project` is what binds it to that project's
   * pool (#1279); `null` is the project a caller genuinely cannot name, and
   * selects over every account exactly as this always did.
   *
   * `project` is REQUIRED rather than defaulted, and that is the point: a
   * defaulted `null` makes forgetting it compile, and a forgotten project is an
   * automatic pick silently drawn from every account on a bound project — the
   * fence failing open at the one seam whose whole job is to hold it. Required,
   * a new caller has to answer the question.
   * `unavailableIds` removes ineligible accounts; `excludedIds` only
   * deprioritizes accounts already attempted.
   */
  resolveHeadlessSpawn(engine: AccountEngineName, requestedId: string | null, excludedIds: string[], project: string | null, model?: string | null, unavailableIds?: string[]): HeadlessSpawnAvailability;
  /** The one seam every project-owned launch resolves its account through. */
  resolveProjectSpawn(engine: AccountEngineName, request: ProjectSpawnRequest): ProjectSpawnResolution;
  resolveTranscriptOwner(engine: AccountEngineName, transcript: string,
    registry?: { transcriptAccountId(engine: AccountEngineName, transcript: string): string | null }): AccountContext | null;
}

export function unavailableLimits(): AccountSummary["limits"] {
  return { state: "unavailable", session: null, weekly: null, checkedAt: null };
}

export function limitsSummary(limits: EngineLimits | null, state: AccountSummary["limits"]["state"] = "unavailable"): AccountSummary["limits"] {
  return { state: limits ? state : "unavailable", session: limits?.session ?? null, weekly: limits?.weekly ?? null, checkedAt: limits?.capturedAt ? new Date(limits.capturedAt * 1000).toISOString() : null };
}
