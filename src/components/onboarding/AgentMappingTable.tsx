"use client";

import { AlertTriangle, ChevronDown, ChevronRight } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { replaceRoleCatalog, type RoleCatalogItem } from "@/components/DraftAgentPane";
import { EngineMark } from "@/components/EngineMark";
import type { AccountOption } from "@/hooks/useEngineAccounts";
import { PersistentNote, PersistentOption } from "@/components/PersistentOption";
import { effortToken } from "@/components/reasoningTier";
import { clampEffortToScale, effortScale, PERSISTENT_EFFORT } from "@/lib/agent/efforts";
import { ENGINE_MODELS, listedModels } from "@/lib/agent/models";
import { useLocale, type TFunction } from "@/lib/i18n";
import { costClass, effortRank, tightestHeadroom, type CostClass } from "@/lib/roles/costHints";
import { equivalentConfig } from "@/lib/roles/equivalents";
import { quotaReadingFromAccountLimits, reconcileQuotaReadings } from "@/lib/rateLimit";
import { lockedEngine } from "@/lib/roles/locks";
import { mappingRowRefusal } from "@/lib/roles/sizing";
import type { RoleConfig, RoleEngine, RoleId, RoleMappingReset, RoleVariantId } from "@/lib/roles/types";

import { AntigravityConfirm, roleWriteRefusal } from "./AntigravityConfirm";
import { useNow } from "./programPresence";

/**
 * The agent mapping (#1876, design §2.2 and §4): which engine, model and effort
 * each role starts on for this install, with a relative cost beside each row.
 * The "Agent mapping" menu row mounts it; every change saves at once through
 * `PUT /api/roles`, optimistically, and rolls back with the reason on failure.
 * The setup guide's Roles step (`RolesStep.tsx`, docs/design/onboarding-v2.md
 * §5) reads the same rows, groups and controls from here and writes on
 * Continue; the rule that fits the rows to the signed-in accounts
 * ({@link accountsMove}) is one function for both.
 */

export type MappingCatalogItem = RoleCatalogItem & {
  shipped?: { config: RoleConfig; promptScaffold?: string; variants?: Partial<Record<RoleVariantId, RoleConfig>> };
};

export type EngineStatus = {
  /** A completed read shows a signed-in account, and the engine's command is not missing. */
  connected: boolean;
  /** Not known yet: the first read or a sign-in check is out (`loading`), a read failed or never answered (`failed`), or
      the read answered and no sign-in has ever been recorded (`unrecorded`, Antigravity). An engine in this state is
      neither connected nor blamed: no warning, no banner, no move. Never set beside `connected`. */
  unknown?: "loading" | "failed" | "unrecorded";
  /** The engine's command does not resolve here, whatever its sign-in says. */
  missing?: boolean;
  /** The quota reading behind this status is stale (`limits.freshness`): the banner claims nothing from it and offers no move. */
  stale?: boolean;
  /** The engine's active account, for the headroom line. */
  account: AccountOption | null;
};

export type RowKey = { roleId: RoleId; variant?: RoleVariantId };

export const ENGINE_NAME: Record<RoleEngine, string> = { claude: "Claude", codex: "Codex", antigravity: "Antigravity" };

/** Engine names as one phrase: "Claude", "Claude and Codex", "Claude, Codex and Antigravity". */
export function engineNames(engines: readonly RoleEngine[], t: TFunction): string {
  const names = engines.map((engine) => ENGINE_NAME[engine]);
  if (names.length < 2) return names[0] ?? "";
  return t("onboarding.agents.listAnd", { first: names.slice(0, -1).join(", "), last: names.at(-1)! });
}

/* One track list for the head and every row. The model column stops at 220 px
   and the role column takes what is left, so the standalone surface (no step
   rail) widens the names instead of stretching one select. Its floor holds the
   longest model label of all three engines ("GPT-OSS 120B (Medium)", 142 px at
   the select's font) beside the select's own arrow. */
const TABLE_GRID = "grid-cols-[minmax(176px,1fr)_100px_minmax(184px,220px)_104px_104px]";

/* The tracks' smallest sum (176 + 100 + 184 + 104 + 104). Narrower than this the
   cost column folds under the role's name (the dense table). */
const TABLE_MIN = 668;

/* The dense table: Settings' page column (612 px less its inset) and a guide
   narrower than the full table. The role's name takes a line of its own across
   the row (the longest Ukrainian one is 249 px, and no split of the tracks
   gives it that beside the controls), and the cost chip with the headroom
   stands beside the controls under it. Four tracks: 156 + 100 + 150 + 96, the
   first holding the widest chip and headroom. Narrower than this the rows take
   the card layout. */
const DENSE_GRID = "grid-cols-[minmax(156px,1fr)_100px_minmax(150px,200px)_96px]";
const DENSE_MIN = 502;

/** Confirmed not connected: a completed read shows no signed-in account, or the engine's command is missing. The one
    test every warning, banner and move of the mapping asks; an engine not known yet is never absent. */
export function engineAbsent(status: { connected: boolean; unknown?: EngineStatus["unknown"] } | undefined): boolean {
  return !!status && !status.connected && !status.unknown;
}

function blockedText(t: TFunction, engine: RoleEngine, status: EngineStatus): string {
  return t(status.missing ? "onboarding.agents.blockedMissing" : "onboarding.agents.blocked", { engine: ENGINE_NAME[engine] });
}

export type MappingGroupId = "build" | "review" | "design" | "coordinate" | "rare";

export const MAPPING_GROUPS: readonly { id: MappingGroupId; rows: readonly RowKey[] }[] = [
  { id: "build", rows: [
    { roleId: "builder" },
    { roleId: "builder", variant: "trivial" },
    { roleId: "builder", variant: "frontend" },
    { roleId: "builder", variant: "docs" },
    { roleId: "builder", variant: "apply-fixes" },
    { roleId: "builder", variant: "frontend-fixes" },
    { roleId: "builder", variant: "docs-fixes" },
  ] },
  { id: "review", rows: [{ roleId: "reviewer" }, { roleId: "reviewer", variant: "trivial" }, { roleId: "verifier" }] },
  { id: "design", rows: [{ roleId: "architect" }, { roleId: "visual-critic" }] },
  { id: "coordinate", rows: [{ roleId: "orchestrator" }] },
  { id: "rare", rows: [{ roleId: "cleaner" }, { roleId: "prod-auditor" }, { roleId: "deployer" }, { roleId: "maintainer" }, { roleId: "merger" }, { roleId: "issue-reporter" }] },
];

const GROUPS = MAPPING_GROUPS;
const ALL_ROWS = GROUPS.flatMap((group) => group.rows);

export function rowId(row: RowKey): string {
  return row.variant ? `${row.roleId}:${row.variant}` : row.roleId;
}

export function rowLabel(row: RowKey, t: TFunction): string {
  if (row.roleId === "reviewer" && row.variant === "trivial") return t("onboarding.agents.role.reviewerTrivial");
  if (row.variant === "trivial") return t("onboarding.agents.role.builderTrivial");
  if (row.variant === "frontend") return t("onboarding.agents.role.builderFrontend");
  if (row.variant === "docs") return t("onboarding.agents.role.builderDocs");
  if (row.variant === "apply-fixes") return t("onboarding.agents.role.builderFixes");
  if (row.variant === "frontend-fixes") return t("onboarding.agents.role.builderFrontendFixes");
  if (row.variant === "docs-fixes") return t("onboarding.agents.role.builderDocsFixes");
  const keys: Record<RoleId, Parameters<TFunction>[0]> = {
    builder: "onboarding.agents.role.builder",
    reviewer: "onboarding.agents.role.reviewer",
    verifier: "onboarding.agents.role.verifier",
    architect: "onboarding.agents.role.architect",
    orchestrator: "onboarding.agents.role.orchestrator",
    legatus: "onboarding.agents.role.legatus",
    curator: "onboarding.agents.role.curator",
    maintainer: "onboarding.agents.role.maintainer",
    cleaner: "onboarding.agents.role.cleaner",
    "prod-auditor": "onboarding.agents.role.prodAuditor",
    deployer: "onboarding.agents.role.deployer",
    merger: "onboarding.agents.role.merger",
    "issue-reporter": "onboarding.agents.role.issueReporter",
    "visual-critic": "onboarding.agents.role.visualCritic",
  };
  return t(keys[row.roleId]);
}

export function configOf(roles: readonly MappingCatalogItem[], row: RowKey): RoleConfig | null {
  const role = roles.find((candidate) => candidate.id === row.roleId);
  if (!role) return null;
  return row.variant ? role.variants?.[row.variant] ?? null : role.config;
}

export function shippedOf(roles: readonly MappingCatalogItem[], row: RowKey): RoleConfig | null {
  const role = roles.find((candidate) => candidate.id === row.roleId);
  if (!role?.shipped) return null;
  return row.variant ? role.shipped.variants?.[row.variant] ?? null : role.shipped.config;
}

/** A role row whose prompt text this install replaced (docs/design/agent-prompt-contract.md
    §2.10 I): shipped prompt changes stop at it until the operator restores it. */
function customPrompt(roles: readonly MappingCatalogItem[], row: RowKey): boolean {
  if (row.variant) return false;
  const role = roles.find((candidate) => candidate.id === row.roleId);
  return !!role?.shipped?.promptScaffold && role.promptScaffold !== role.shipped.promptScaffold;
}

export function sameRuntime(left: RoleConfig | null, right: RoleConfig | null): boolean {
  return !!left && !!right && left.engine === right.engine && left.model === right.model && left.effort === right.effort && left.serviceTier === right.serviceTier
    && (left.agentMemoryMaxBytes ?? null) === (right.agentMemoryMaxBytes ?? null);
}

/** The request body for a set of row changes; `null` resets a row. */
export function patchBody(changes: readonly { row: RowKey; config: RoleConfig | null }[]) {
  const overrides: Record<string, { config?: RoleConfig | null; variants?: Record<string, RoleConfig | null> }> = {};
  for (const { row, config } of changes) {
    const entry = overrides[row.roleId] ??= {};
    if (row.variant) (entry.variants ??= {})[row.variant] = config;
    else entry.config = config;
  }
  return { overrides };
}

export type RoleMove = { row: RowKey; config: RoleConfig | null };

/** The engines a move names, in the order the rule lists them. */
const MOVE_ORDER: readonly RoleEngine[] = ["claude", "codex", "antigravity"];

/** The engines the rule may land a row on by itself. Antigravity is never one of them: a role moves there only when the
    person confirms that move for that row (`antigravityMoves`), never from an account state, a banner or a stale reading. */
const LANDING_ORDER: readonly RoleEngine[] = ["claude", "codex"];

/** Whether the rule may put `row` on `engine`: a locked role runs on its one engine, and the orchestrator on Claude or Codex. */
function mayMoveTo(row: RowKey, engine: RoleEngine): boolean {
  const locked = lockedEngine(row.roleId);
  if (locked) return locked === engine;
  return row.roleId !== "orchestrator" || engine !== "antigravity";
}

type KnownEngine = { connected: boolean; unknown?: EngineStatus["unknown"] };
export type ConnectedEngines = { claude: KnownEngine; codex: KnownEngine; antigravity?: KnownEngine };

/**
 * Where the accounts put one row (docs/design/onboarding-v2.md §5). A row
 * whose engine has a signed-in account stays. Otherwise it goes back to its
 * shipped runtime (keeping its memory cap) when that engine is signed in, and else to the first
 * signed-in engine it may run on, in the order Claude, Codex (never Antigravity:
 * that move needs the person's confirmation), with the model and effort
 * `equivalentConfig` defines for the pair. A row
 * nothing signed in may run stays where it is; `waiting` says so. A row whose
 * own engine is not known yet stays, and so does a row whose landing is not
 * known yet: an engine the rule would try before the chosen one (the shipped
 * engine first) may still prove to be signed in. Only confirmed states move a
 * row.
 */
export function ruledRuntime(row: RowKey, config: RoleConfig, shipped: RoleConfig | null, statuses: ConnectedEngines): { config: RoleConfig; waiting: boolean } {
  const connected = (engine: RoleEngine) => statuses[engine]?.connected === true;
  const unknown = (engine: RoleEngine) => statuses[engine]?.unknown !== undefined;
  if (connected(config.engine) || unknown(config.engine)) return { config, waiting: false };
  /* The engines the row could land on, in the order the rule tries them. The first one not confirmed absent decides: signed in, it takes the row; not known yet, it holds the row where it is. */
  const target = [...(shipped && shipped.engine !== "antigravity" ? [shipped.engine] : []), ...LANDING_ORDER.filter((engine) => mayMoveTo(row, engine))].find((engine) => connected(engine) || unknown(engine));
  if (!target) return { config, waiting: true };
  if (unknown(target)) return { config, waiting: false };
  /* The memory cap does not depend on the engine: a row sent back to its shipped runtime keeps the cap the install gave it, as `equivalentConfig` carries it on any other move. */
  if (shipped && target === shipped.engine) return { config: config.agentMemoryMaxBytes != null ? { ...shipped, agentMemoryMaxBytes: config.agentMemoryMaxBytes } : shipped, waiting: false };
  return { config: equivalentConfig(config, target, row), waiting: false };
}

/** One row as a request writes it and as Undo writes it back: a runtime equal to the shipped one resets the row. */
export function moveOf(row: RowKey, from: RoleConfig, to: RoleConfig, shipped: RoleConfig | null): { change: RoleMove; undo: RoleMove } {
  return {
    change: { row, config: sameRuntime(to, shipped) ? null : to },
    undo: { row, config: sameRuntime(from, shipped) ? null : from },
  };
}

/** The rows a set of changes would put on Antigravity that are not on it now: the moves that need the person's confirmation.
    A row already on Antigravity that changes its model or effort is not one. */
export function antigravityMoves(roles: readonly MappingCatalogItem[], changes: readonly RoleMove[]): RowKey[] {
  return changes.flatMap(({ row, config }) => {
    const target = config ?? shippedOf(roles, row);
    return target?.engine === "antigravity" && configOf(roles, row)?.engine !== "antigravity" ? [row] : [];
  });
}

/**
 * The rule of section 5 over the whole mapping: the rows whose engine has no
 * signed-in account and that a signed-in engine may run, with what each
 * becomes. The table's banner moves them in one press and the guide's Roles
 * step writes them on Continue. `undo` writes back what each row was: a row
 * that was on its shipped value resets, a row the install had changed gets
 * that change back. `waiting` are the rows that stay on an engine with no
 * account because nothing signed in may run them (the visual critic without
 * Claude). With nothing signed in no row moves and none waits.
 */
export function accountsMove(roles: readonly MappingCatalogItem[], statuses: ConnectedEngines): {
  rows: RowKey[];
  changes: RoleMove[];
  undo: RoleMove[];
  count: number;
  /** The engines the moved rows leave and the ones they land on, each in the rule's order. */
  from: RoleEngine[];
  to: RoleEngine[];
  waiting: { row: RowKey; engine: RoleEngine }[];
  /** Each moved row as the receipt names it. */
  receiptRows: MoveReceipt["rows"];
} {
  const moved: { row: RowKey; from: RoleConfig; to: RoleConfig; shipped: RoleConfig | null }[] = [];
  const waiting: { row: RowKey; engine: RoleEngine }[] = [];
  const any = LANDING_ORDER.some((engine) => statuses[engine]?.connected === true);
  if (any) for (const row of ALL_ROWS) {
    const config = configOf(roles, row);
    if (!config) continue;
    const shipped = shippedOf(roles, row);
    const ruled = ruledRuntime(row, config, shipped, statuses);
    if (ruled.waiting) waiting.push({ row, engine: config.engine });
    else if (!sameRuntime(ruled.config, config)) moved.push({ row, from: config, to: ruled.config, shipped });
  }
  const written = moved.map((entry) => moveOf(entry.row, entry.from, entry.to, entry.shipped));
  const engines = (pick: (entry: typeof moved[number]) => RoleEngine) => MOVE_ORDER.filter((engine) => moved.some((entry) => pick(entry) === engine));
  return {
    rows: moved.map((entry) => entry.row),
    changes: written.map((entry) => entry.change),
    undo: written.map((entry) => entry.undo),
    count: moved.length,
    from: engines((entry) => entry.from.engine),
    to: engines((entry) => entry.to.engine),
    waiting,
    receiptRows: moved.map((entry) => ({ id: rowId(entry.row), from: entry.from.engine, to: entry.to })),
  };
}

/** What a move wrote, for the table's receipt line (with Undo) to show the next time it opens: the banner's own move, or the one the guide's Roles step wrote on Continue. */
export type MoveReceipt = {
  count: number;
  engines: RoleEngine[];
  undo: RoleMove[];
  /** Each row the move wrote: the engine it left and what it became. While the receipt stands, a row still on `to`
      reads the receipt's word ("moved from Codex") rather than "changed": the accounts moved it, nobody picked it. */
  rows: { id: string; from: RoleEngine; to: RoleConfig }[];
};
let handedOver: MoveReceipt | null = null;
export function handOffMoveReceipt(receipt: MoveReceipt | null): void { handedOver = receipt; }

/** The catalog as it will read after `changes`, for the optimistic render. */
export function applyLocally(roles: readonly MappingCatalogItem[], changes: readonly { row: RowKey; config: RoleConfig | null }[]): MappingCatalogItem[] {
  return roles.map((role) => {
    let next = role;
    for (const { row, config } of changes) {
      if (row.roleId !== role.id) continue;
      const value = config ?? shippedOf(roles, row);
      if (!value) continue;
      next = row.variant
        ? { ...next, variants: { ...next.variants!, [row.variant]: value } }
        : { ...next, config: value };
    }
    return next;
  });
}

const COST_KEY: Record<CostClass, Parameters<TFunction>[0]> = {
  light: "onboarding.agents.cost.light",
  moderate: "onboarding.agents.cost.moderate",
  heavy: "onboarding.agents.cost.heavy",
  "very-heavy": "onboarding.agents.cost.veryHeavy",
};

const COST_CHIP: Record<CostClass, string> = {
  light: "bg-sunken text-secondary",
  moderate: "bg-sunken text-secondary",
  heavy: "bg-warning-soft text-warning",
  "very-heavy": "bg-danger-soft text-danger",
};

/* A text action on a card's last line: its 44 px target on a phone takes the 8 px above the line and stays inside the
   card's 12 px foot, with the focus ring drawn inside it. */
const CARD_FOOT_TARGET = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40 max-sm:-my-2 max-sm:min-h-11";

function CostChip({ config }: { config: RoleConfig }) {
  const { t } = useLocale();
  const cost = costClass(config);
  return (
    <span data-cost-class={cost} className={`inline-flex h-5 items-center whitespace-nowrap rounded-[6px] px-1.5 text-caption font-semibold ${COST_CHIP[cost]}`}>
      {t(COST_KEY[cost])}
    </span>
  );
}

/** The windows of an account's reading that still speak for it, by the accounts panel's own rule
    (`reconcileQuotaReadings`): a reading the server marked stale, or one older than the freshness horizon, may be
    from before a reset, so the rows draw nothing from it. The Accounts page shows it with its age. */
function currentLimits(limits: AccountOption["limits"], now: number) {
  const quota = reconcileQuotaReadings(null, quotaReadingFromAccountLimits(limits), now);
  const current = <T,>(window: { value: T; stale: boolean } | null) => window && !window.stale ? window.value : null;
  return { session: current(quota.session), weekly: current(quota.weekly), tiers: quota.tiers.flatMap((tier) => tier.stale ? [] : [tier.value]) };
}

function Headroom({ config, status, now, compact = false, onConnect }: { config: RoleConfig; status: EngineStatus; now: number; compact?: boolean; onConnect?: (engine: RoleEngine) => void }) {
  const { t } = useLocale();
  if (engineAbsent(status)) {
    return (
      <span className="flex flex-wrap items-center gap-x-1 text-label font-semibold text-warning">
        <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden />
        {blockedText(t, config.engine, status)}
        {onConnect ? (
          <button type="button" data-mapping-connect={config.engine} onClick={() => onConnect(config.engine)} className={`shrink-0 rounded-[6px] px-0.5 font-semibold text-accent hover:underline ${CARD_FOOT_TARGET} settings-sheet:inline-flex settings-sheet:min-w-11 settings-sheet:items-center settings-sheet:justify-center`}>
            {t(status.missing ? "onboarding.agents.howToInstall" : "onboarding.agents.signIn")}
          </button>
        ) : null}
      </span>
    );
  }
  if (!status.connected) return null;
  const headroom = tightestHeadroom(config.engine, config.model, currentLimits(status.account?.limits, now));
  if (!headroom) return null;
  const windowName = headroom.window === "session"
    ? t("onboarding.agents.window.session")
    : headroom.window === "weekly" ? t("onboarding.agents.window.weekly") : headroom.window;
  /* The accounts panel's own thresholds: warning under 30 %, danger under 10 %. */
  const tone = headroom.percentLeft < 10 ? "text-danger" : headroom.percentLeft < 30 ? "text-warning" : "text-muted";
  const full = t("onboarding.agents.headroom", { window: windowName, percent: headroom.percentLeft });
  /* In the table the line lives in the 104 px cost cell under the chip, so it
     keeps the percent on one line and names the window on hover. */
  return compact
    ? <span data-mapping-headroom="" title={full} aria-label={full} className={`block whitespace-nowrap text-label leading-4 ${tone}`}>{t("onboarding.agents.headroomShort", { percent: headroom.percentLeft })}</span>
    : <span data-mapping-headroom="" className={`whitespace-nowrap text-label leading-4 ${tone}`}>{full}</span>;
}

export function EngineSegments({ value, label, locked, statuses, compact, onChange }: { value: RoleEngine; label: string; locked: RoleEngine | null; statuses: Record<RoleEngine, EngineStatus>; compact: boolean; onChange: (engine: RoleEngine) => void }) {
  const { t } = useLocale();
  /* The table's engine column is 100 px: three 28 px marks fit it, three names
     (229 px) do not, so the mark carries a state dot. A phone card has the width
     and keeps the names, with the same dot. The name and the state ride on the
     button's label in both layouts. */
  return (
    <div role="radiogroup" data-engine-segments="" aria-label={t("onboarding.agents.engineAria", { role: label })} className={`inline-flex shrink-0 rounded-[8px] border border-border bg-sunken p-0.5 ${compact ? "" : "h-8 max-sm:h-auto"}`}>
      {(["claude", "codex", "antigravity"] as const).map((engine) => {
        const checked = value === engine;
        /* A role locked to one engine (visual judgement runs on Claude) cannot be pointed at the other. */
        const refused = !!locked && engine !== locked;
        /* Only a confirmed absence carries the warning dot and the blocked name; an engine not known yet reads as its name. */
        const absent = engineAbsent(statuses[engine]);
        const name = locked && refused
          ? t("onboarding.agents.engineLocked", { role: label, engine: ENGINE_NAME[locked] })
          : absent ? blockedText(t, engine, statuses[engine]) : ENGINE_NAME[engine];
        return (
          <button
            key={engine}
            type="button"
            role="radio"
            aria-checked={checked}
            aria-label={name}
            data-engine-segment={engine}
            /* A disconnected engine stays selectable: someone who connects Codex
               tomorrow may still point a role at it today. */
            title={name}
            disabled={refused}
            onClick={() => { if (!checked && !refused) onChange(engine); }}
            className={`inline-flex items-center rounded-[6px] text-ui font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${compact ? "h-7 w-7 shrink-0 justify-center" : "min-h-7 min-w-0 flex-1 justify-center gap-1.5 px-1.5 max-sm:min-h-11"} ${checked ? "bg-card text-primary shadow-1 ring-1 ring-inset ring-strong" : refused ? "cursor-not-allowed text-muted opacity-50" : "text-muted hover:text-primary"}`}
          >
            {/* The state dot stands on its own engine's mark, so a neighbour's border never holds it. */}
            <span className="relative flex shrink-0">
              <EngineMark engine={engine} size={compact ? 14 : 12} />
              {absent ? <span aria-hidden data-engine-state-dot={engine} className="absolute -right-[3px] -top-[3px] h-1.5 w-1.5 rounded-full bg-warning ring-1 ring-card" /> : null}
            </span>
            {compact ? null : ENGINE_NAME[engine]}
          </button>
        );
      })}
    </div>
  );
}

export const MAPPING_SELECT = "h-8 w-full min-w-0 rounded-[8px] border border-border bg-canvas px-1.5 text-ui font-semibold text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 max-sm:h-11";

/** A model as its select names it ("GPT-6.1-Sol", "Claude Sonnet 5.5"): the one name a model has on these surfaces. */
export function modelLabel(config: Pick<RoleConfig, "engine" | "model">): string {
  return ENGINE_MODELS[config.engine].find((option) => option.id === config.model)?.label ?? config.model;
}

/** "Opus 5.5 · xhigh": a runtime as the model select names it. */
export function runtimeName(config: RoleConfig): string {
  return `${modelLabel(config)} · ${effortToken(config.effort)}${config.serviceTier ? ` · ${config.serviceTier}` : ""}`;
}

/* The server refuses the light models a row may not run (docs/design/model-sizing-tiers.md
   §2, R1), so the select does not offer them. */
function modelOptions(row: RowKey, engine: RoleEngine, current: string) {
  const models = listedModels(engine, current);
  if (engine !== "claude") return models;
  return models.filter((option) => !mappingRowRefusal(row.roleId, { engine, model: option.id }, row.variant));
}

/**
 * The three controls of one row: the engine segments, the model select and the
 * effort select. The table and the guide's Roles step draw the same ones, so a
 * row changes the same way wherever it is changed. A pick of another engine
 * lands on the runtime `equivalentConfig` defines for the pair; a pick of
 * another model keeps the effort where the model's scale has it.
 */
export function runtimeControls({ row, config, label, statuses, compact, t, onChange, selectClass = MAPPING_SELECT, project = null }: {
  row: RowKey;
  config: RoleConfig;
  /** The row's name, for the controls' labels. */
  label: string;
  statuses: Record<RoleEngine, EngineStatus>;
  /** Marks alone in the engine segments (the table's 100 px column), or marks with their names. */
  compact: boolean;
  t: TFunction;
  onChange: (config: RoleConfig) => void;
  selectClass?: string;
  /** The project whose rows these are: persistent mode is offered where one of its accounts has it. */
  project?: string | null;
}): { engineControl: React.ReactNode; modelSelect: React.ReactNode; effortSelect: React.ReactNode } {
  const scale = effortScale(config.engine, config.model) ?? [];
  const models = modelOptions(row, config.engine, config.model);
  const modelSelect = (
    <select
      aria-label={t("onboarding.agents.modelAria", { role: label })}
      value={config.model}
      onChange={(event) => {
        const model = event.target.value;
        onChange({ engine: config.engine, model, effort: clampEffortToScale(config.engine, model, config.effort) ?? config.effort,
          ...(config.agentMemoryMaxBytes != null ? { agentMemoryMaxBytes: config.agentMemoryMaxBytes } : {}) });
      }}
      className={selectClass}
    >
      {models.some((option) => option.id === config.model) ? null : <option value={config.model}>{config.model}</option>}
      {models.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
    </select>
  );
  const effortSelect = (
    <select
      aria-label={t("onboarding.agents.effortAria", { role: label })}
      value={config.effort}
      onChange={(event) => onChange({ ...config, effort: event.target.value })}
      className={selectClass}
    >
      {scale.includes(config.effort) || config.effort === PERSISTENT_EFFORT ? null : <option value={config.effort}>{config.effort}</option>}
      {scale.map((tier) => <option key={tier} value={tier}>{tier}</option>)}
      <PersistentOption engine={config.engine} model={config.model} effort={config.effort} project={project} />
    </select>
  );
  const engineControl = <EngineSegments value={config.engine} label={label} locked={lockedEngine(row.roleId)} statuses={statuses} compact={compact} onChange={(engine) => onChange(equivalentConfig(config, engine, row))} />;
  return { engineControl, modelSelect, effortSelect };
}

/** A project's own row as the server names it: the moment it ends, or null while it has no end. */
export type OwnRow = { until: string | null };

/* An end date is the last day the row holds, in the reader's own time: the machine's row holds from the next midnight. */
const dayText = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
const lastDay = (until: string | null) => until === null ? "" : dayText(new Date(Date.parse(until) - 1));
function endOfDay(day: string): string | null {
  const [year, month, date] = day.split("-").map(Number);
  const end = new Date(year!, month! - 1, date! + 1);
  return Number.isFinite(end.getTime()) ? end.toISOString() : null;
}

/** The state line of a project's own row: that it is the project's, what every other project runs, its last day, and the way back to the machine's row. */
function OwnRowState({ row, own, machine, now, onUntil, onClear }: { row: RowKey; own: OwnRow; machine: RoleConfig | null; now: number; onUntil: (until: string | null) => void; onClear: () => void }) {
  const { t } = useLocale();
  /* A date typed digit by digit passes through earlier years; the row is written once the day is one it can end on. */
  const [draft, setDraft] = useState<string | null>(null);
  const label = rowLabel(row, t);
  return (
    <span data-mapping-own={rowId(row)} className="flex flex-col gap-0.5 text-label text-secondary">
      <span className="flex items-start gap-1">
        <span aria-hidden className="mt-[5px] h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
        <span>{t("onboarding.agents.own")}{machine ? ` ${t("onboarding.agents.ownOver", { machine: runtimeName(machine) })}` : null}</span>
      </span>
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <label className="flex items-center gap-1">
          {t("onboarding.agents.ownUntil")}
          <input
            type="date"
            aria-label={t("onboarding.agents.ownUntilAria", { role: label })}
            data-mapping-until={rowId(row)}
            value={draft ?? lastDay(own.until)}
            min={dayText(new Date(now * 1000))}
            onChange={(event) => {
              const day = event.target.value;
              setDraft(day);
              const until = day ? endOfDay(day) : null;
              if (until && Date.parse(until) > now * 1000 && until !== own.until) onUntil(until);
            }}
            /* An emptied field ends the end date; a half-typed one is no day at all and changes nothing. */
            onBlur={(event) => { if (draft === "" && !event.target.validity?.badInput && own.until !== null) onUntil(null); setDraft(null); }}
            className="h-7 rounded-[8px] border border-border bg-canvas px-1.5 text-label tabular-nums text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 settings-sheet:h-11"
          />
        </label>
        <button type="button" data-mapping-clear={rowId(row)} onClick={onClear} className="shrink-0 rounded-[6px] px-0.5 font-semibold text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 settings-sheet:min-h-11 settings-sheet:min-w-11">
          {t("onboarding.agents.ownClear")}
        </button>
      </span>
    </span>
  );
}

function RowControls({ row, config, shipped, own, project, scope, moved, reset, promptCustom, statuses, now, layout, framed, onChange, onUntil, onResetPrompt, onConnect }: {
  row: RowKey;
  config: RoleConfig;
  /** What the row is without a change of its own: the shipped runtime, or under a project's table the machine's. */
  shipped: RoleConfig | null;
  /** The table is one project's; `own` is this row when the project holds it itself. */
  project: boolean;
  /** That project's key, or null for the machine's table. */
  scope: string | null;
  own: OwnRow | null;
  /** The standing receipt wrote this row and it still reads as written: the engine it left. */
  moved: RoleEngine | null;
  /** A retirement set this row back to its default and nobody has touched it since. */
  reset: RoleMappingReset | null;
  /** This install replaced the role's prompt text. */
  promptCustom: boolean;
  statuses: Record<RoleEngine, EngineStatus>;
  /** The clock the account's limits are read against, in seconds. */
  now: number;
  layout: "table" | "dense" | "card";
  /** A card stands in its own bordered box; unframed, cards are rows between dividers. */
  framed: boolean;
  onChange: (config: RoleConfig | null) => void;
  onUntil: (until: string | null) => void;
  onResetPrompt: () => void;
  /** Sign in to, or install, the row's engine. */
  onConnect: (engine: RoleEngine) => void;
}) {
  const { t } = useLocale();
  const label = rowLabel(row, t);
  const changed = !project && !moved && shipped !== null && !sameRuntime(config, shipped);
  const status = statuses[config.engine];
  const absent = engineAbsent(status);
  const scale = effortScale(config.engine, config.model) ?? [];
  const nudge = !sameRuntime(config, shipped) && costClass(config) === "very-heavy" && effortRank(config.effort) > effortRank("high") && scale.includes("high");
  const { engineControl, modelSelect, effortSelect } = runtimeControls({ row, config, label, statuses, compact: layout !== "card", t, onChange, project: scope });
  /* The state sits on its own line under the name, so the longest Ukrainian
     names («Розробник, виправлення», «Аудитор продакшену») keep the whole
     column when a row is changed. */
  const roleCell = (
    <span className="flex min-w-0 flex-col">
      {/* The dense table and a card give the name a line across the row; one longer than that takes a second line
          rather than end in an ellipsis. */}
      <span className={`min-w-0 text-body font-semibold text-primary ${layout === "table" ? "truncate" : ""}`} title={config.serviceTier ? `${label} · ${config.serviceTier}` : label}>{label}{config.serviceTier ? <span data-mapping-service-tier> · {config.serviceTier}</span> : null}</span>
      {own ? <OwnRowState row={row} own={own} machine={shipped} now={now} onUntil={onUntil} onClear={() => onChange(null)} /> : moved ? (
        /* The receipt's own word for the rows it counts; a row it wrote on the same engine (an effort picked in the guide) says nothing more. */
        moved !== config.engine ? <span data-mapping-moved={rowId(row)} className="text-label text-secondary">{t("onboarding.roles.movedFrom", { engine: ENGINE_NAME[moved] })}</span> : null
      ) : changed ? (
        <span className="flex items-center gap-1 text-label text-secondary">
          <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
          {t("onboarding.agents.stateChanged")} ·
          <button type="button" data-mapping-reset={rowId(row)} onClick={() => onChange(null)} className="shrink-0 rounded-[6px] px-0.5 font-semibold text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 max-sm:-my-3.5 max-sm:min-h-11">
            {t("onboarding.agents.reset")}
          </button>
        </span>
      ) : reset ? (
        <span data-mapping-retired={rowId(row)} className="text-label text-secondary">
          {t("onboarding.agents.retired", { was: runtimeName(reset.from) })}{" "}
          <button type="button" data-mapping-restore={rowId(row)} onClick={() => onChange(reset.from)} className="rounded-[6px] px-0.5 font-semibold text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 max-sm:-my-3.5 max-sm:min-h-11">
            {t("onboarding.agents.restore")}
          </button>
        </span>
      ) : <span className="sr-only">{t(project ? "onboarding.agents.stateMachine" : "onboarding.agents.stateDefault")}</span>}
      {promptCustom ? (
        <span data-mapping-custom-prompt={rowId(row)} className="flex items-center gap-1 text-label text-secondary">
          {t("onboarding.agents.customPrompt")} ·
          <button type="button" data-mapping-prompt-reset={rowId(row)} onClick={onResetPrompt} className="shrink-0 rounded-[6px] px-0.5 font-semibold text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 max-sm:-my-3.5 max-sm:min-h-11">
            {t("onboarding.agents.useShippedPrompt")}
          </button>
        </span>
      ) : null}
    </span>
  );
  const nudgeLine = nudge ? (
    <span data-mapping-nudge={rowId(row)} className="flex flex-wrap items-center gap-x-1.5 text-label text-danger">
      {t("onboarding.agents.heavyNudge")}
      <button type="button" onClick={() => onChange({ ...config, effort: "high" })} className={`rounded-[6px] font-semibold text-accent hover:underline ${CARD_FOOT_TARGET}`}>
        {t("onboarding.agents.heavyNudgeAction")}
      </button>
    </span>
  ) : null;

  /* The chip's line is there in every state, so a reading that lands beside the chip adds no height. */
  const costLine = (
    <span data-mapping-cost-line="" className="flex min-w-0 items-center gap-1.5">
      <CostChip config={config} />
      {status.connected ? <Headroom config={config} status={status} now={now} compact={layout !== "card"} /> : null}
    </span>
  );
  const blocked = absent ? <Headroom config={config} status={status} now={now} onConnect={onConnect} /> : null;

  if (layout === "card") {
    return (
      <div data-mapping-row={rowId(row)} data-settings-unit="" data-mapping-blocked={absent ? "" : undefined} className={`flex flex-col gap-2 ${framed ? "rounded-[12px] border border-border bg-card p-3" : "border-b border-border py-3 last:border-b-0"}`}>
        {/* Each line is a unit of its own, so a Settings sheet that ends its scroll in a card's middle ends it between
            two lines. */}
        <div data-settings-unit="" className="flex min-w-0 flex-col gap-0.5">
          {roleCell}
          {costLine}
        </div>
        <div data-settings-unit="" className="flex [&>div]:flex-1">{engineControl}</div>
        <div data-settings-unit="" className="flex flex-col">{modelSelect}</div>
        <div data-settings-unit="" className="flex flex-col">{effortSelect}</div>
        <PersistentNote effort={config.effort} />
        {blocked}
        {nudgeLine}
      </div>
    );
  }
  const dense = layout === "dense";
  const grid = dense ? DENSE_GRID : TABLE_GRID;
  return (
    <div data-mapping-row={rowId(row)} data-settings-unit="" data-mapping-blocked={absent ? "" : undefined} className="border-b border-border py-1.5 last:border-b-0">
      {dense ? roleCell : null}
      {/* The full table's cost cell holds the chip over the headroom, 36 px: the row keeps that height without it. */}
      <div className={`grid ${dense ? "min-h-8" : "min-h-9"} ${grid} items-center`}>
        <span className="flex min-w-0 flex-col pr-2">{dense ? costLine : roleCell}</span>
        <span className="min-w-0 pr-2">{engineControl}</span>
        <span className="min-w-0 pr-2">{modelSelect}</span>
        <span className="min-w-0 pr-2">{effortSelect}</span>
        {dense ? null : (
          <span className="flex min-w-0 flex-col items-start">
            <CostChip config={config} />
            {status.connected ? <Headroom config={config} status={status} now={now} compact /> : null}
          </span>
        )}
      </div>
      {absent || nudgeLine || config.effort === PERSISTENT_EFFORT ? (
        <div className={`grid ${grid} items-start pt-1`}>
          <span />
          <span className={`${dense ? "col-span-3" : "col-span-4"} flex min-w-0 flex-col gap-0.5`}>{blocked}<PersistentNote effort={config.effort} />{nudgeLine}</span>
        </div>
      ) : null}
    </div>
  );
}

type RolesAnswer = { roles: MappingCatalogItem[]; resets?: RoleMappingReset[]; projectRows?: Record<string, OwnRow> };

/** The table as it was last drawn, for a surface that leaves it and comes back: the rows are there on the first paint,
    with the open group, the banner and the receipt as they were, so the scroll it was left at still names the same row. */
export type MappingView = { project: string | null; ownRows: Record<string, OwnRow>; roles: MappingCatalogItem[]; resets: RoleMappingReset[]; rareOpen: boolean; bannerLeft: boolean; receipt: MoveReceipt | null; width: number | null; lineShown: boolean };
export type MappingMemory = {
  read: () => MappingView | null;
  keep: (view: MappingView) => void;
  /** What the surface last knew of Antigravity, whose record is read anew by every page that mounts. */
  readAntigravity: () => EngineStatus | null;
  keepAntigravity: (status: EngineStatus) => void;
  forget: () => void;
};
export function createMappingMemory(): MappingMemory {
  let held: MappingView | null = null;
  let antigravity: EngineStatus | null = null;
  return {
    read: () => held,
    keep: (view) => { held = view; },
    readAntigravity: () => antigravity,
    keepAntigravity: (status) => { antigravity = status; },
    forget: () => { held = null; antigravity = null; },
  };
}

export function AgentMappingTable({ statuses: rawStatuses, layout: requestedLayout, onConnect, onRetry, framed = true, memory, project = null }: {
  statuses: { claude: EngineStatus; codex: EngineStatus; antigravity?: EngineStatus };
  layout: "table" | "card";
  /** Opens the Engines step (or the accounts surface) for the missing engine; `row` names the row whose action was
      pressed, absent for the banner's. */
  onConnect: (engine: RoleEngine, row?: string) => void;
  /** Reads the accounts again, for the line a failed read leaves; the line says it is checking until the reads end. */
  onRetry?: () => unknown;
  /** Cards in their own bordered boxes. A Settings page draws no box inside its surface: its cards are rows between dividers. */
  framed?: boolean;
  /** Where the table keeps its view while it is off screen. It starts from what is there and reads the mapping again. */
  memory?: MappingMemory;
  /** The project whose own rows this table reads and writes; null for the machine's mapping. A table keeps one scope for its life. */
  project?: string | null;
}) {
  const statuses: Record<RoleEngine, EngineStatus> = {
    claude: rawStatuses.claude,
    codex: rawStatuses.codex,
    antigravity: rawStatuses.antigravity ?? { connected: false, account: null },
  };
  const { t } = useLocale();
  /* The table's tracks need TABLE_MIN px. Where the surface gives it less (a
     Settings page, the guide between a phone and a wide window), the cost
     column folds under the names, and under DENSE_MIN the rows are cards.
     Measured before the first paint, so a narrow column never shows the wide
     rows for a frame. Without a ResizeObserver (jsdom) the requested layout stands. */
  const [held] = useState(() => { const view = memory?.read(); return view?.project === project ? view : null; });
  const [rootNode, setRootNode] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState<number | null>(held?.width ?? null);
  useLayoutEffect(() => {
    if (!rootNode || typeof ResizeObserver === "undefined") return;
    const measure = () => setWidth(rootNode.clientWidth > 0 ? rootNode.clientWidth : null);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(rootNode);
    return () => observer.disconnect();
  }, [rootNode]);
  const layout: "table" | "dense" | "card" = requestedLayout === "card" || width === null || width >= TABLE_MIN ? requestedLayout
    : width >= DENSE_MIN ? "dense" : "card";
  const [roles, setRoles] = useState<MappingCatalogItem[] | null>(held?.roles ?? null);
  const [resets, setResets] = useState<RoleMappingReset[]>(held?.resets ?? []);
  const [ownRows, setOwnRows] = useState<Record<string, OwnRow>>(held?.ownRows ?? {});
  const [loadFailed, setLoadFailed] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [receipt, setReceiptState] = useState<MoveReceipt | null>(() => (held ? held.receipt : project ? null : handedOver));
  /* The receipt the step handed over lives until the table clears it, as it does its own. */
  const setReceipt = useCallback((next: MoveReceipt | null) => { if (next === null) handedOver = null; setReceiptState(next); }, []);
  const [bannerLeft, setBannerLeft] = useState(held?.bannerLeft ?? false);
  const [rareOpen, setRareOpen] = useState(held?.rareOpen ?? false);
  /* The table has drawn the accounts line: its place stays, empty, so the answer that ends it moves no row. */
  const [lineShown, setLineShown] = useState(held?.lineShown ?? false);
  useLayoutEffect(() => { if (roles) memory?.keep({ project, ownRows, roles, resets, rareOpen, bannerLeft, receipt, width, lineShown }); });
  const now = useNow();
  /* Writes sent from this table. A read that left before one of them answers with the mapping as it was. */
  const writes = useRef(0);
  /* A retry is out: the failed line reads as the checking one until its reads end. */
  const [retrying, setRetrying] = useState(false);
  /* What the banner's press re-checks: the accounts and the mapping as they stand at the moment of the press, which can
     differ from the render that drew the banner. */
  const latest = useRef({ roles, statuses });
  useLayoutEffect(() => { latest.current = { roles, statuses }; });

  const load = useCallback(() => {
    setLoadFailed(false);
    const sent = writes.current;
    void fetch(project ? `/api/roles?project=${encodeURIComponent(project)}` : "/api/roles")
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));
        return (await response.json()) as RolesAnswer;
      })
      .then((body) => { if (writes.current !== sent) return; setRoles(body.roles); setResets(body.resets ?? []); setOwnRows(body.projectRows ?? {}); })
      .catch(() => { if (writes.current === sent) setLoadFailed(true); });
  }, [project]);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- the one read of the mapping on mount; its answer lands after the fetch.
  useEffect(load, [load]);

  /** One write through `PUT /api/roles`, rendered optimistically as `optimistic`
      and rolled back with the reason on failure. */
  const put = useCallback(async (request: object, optimistic: MappingCatalogItem[]): Promise<boolean> => {
    if (!roles) return false;
    const before = roles;
    writes.current += 1;
    setRoles(optimistic);
    setSaveError(null);
    try {
      const response = await fetch("/api/roles", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(project ? { ...request, project } : request),
      });
      const body = await response.json().catch(() => null) as (Partial<RolesAnswer> & { error?: string; code?: string }) | null;
      if (!response.ok || !body?.roles) throw new Error(roleWriteRefusal(body, response.status, t));
      setRoles(body.roles);
      setResets(body.resets ?? []);
      setOwnRows(body.projectRows ?? {});
      /* The launch panes read the machine's catalog; a project's table is not it. */
      if (!project) replaceRoleCatalog(body.roles);
      return true;
    } catch (error) {
      setRoles(before);
      setSaveError(error instanceof Error ? error.message : String(error));
      return false;
    }
  }, [roles, project, t]);
  /** What a set of changes sends. A project's row carries no memory cap, and keeps the end date it has unless the write names another. */
  const requestFor = useCallback((changes: readonly RoleMove[], until?: string | null): object => {
    if (!project) return patchBody(changes);
    const own = changes.map(({ row, config }) => {
      if (!config) return { row, config };
      const { agentMemoryMaxBytes: _machineCap, ...runtime } = config;
      return { row, config: runtime };
    });
    const end = until !== undefined ? until : ownRows[rowId(changes[0]!.row)]?.until ?? null;
    return { ...patchBody(own), ...(own.some((change) => change.config) ? { until: end } : {}) };
  }, [project, ownRows]);
  const save = useCallback((changes: RoleMove[], until?: string | null): Promise<boolean> =>
    roles ? put(requestFor(changes, until), applyLocally(roles, changes)) : Promise.resolve(false), [roles, put, requestFor]);
  /* A move onto Antigravity waits for the person's confirmation, which names its rows. Everything else saves at once. */
  const [confirmation, setConfirmation] = useState<{ changes: RoleMove[]; rows: RowKey[] } | null>(null);
  const saveChecked = useCallback((changes: RoleMove[]): Promise<boolean> => {
    if (!roles) return Promise.resolve(false);
    const rows = antigravityMoves(roles, changes);
    if (!rows.length) return save(changes);
    setConfirmation({ changes, rows });
    return Promise.resolve(false);
  }, [roles, save]);
  const confirmAntigravity = () => {
    if (!confirmation || !roles) return;
    const { changes, rows } = confirmation;
    setConfirmation(null);
    void put({ ...requestFor(changes), confirmAntigravity: rows.map(rowId) }, applyLocally(roles, changes));
  };
  const resetPrompt = useCallback((roleId: RoleId): Promise<boolean> =>
    roles
      ? put({ overrides: { [roleId]: { promptScaffold: null } } }, roles.map((role) => role.id === roleId && role.shipped?.promptScaffold
        ? { ...role, promptScaffold: role.shipped.promptScaffold, promptPreview: role.shipped.promptScaffold }
        : role))
      : Promise.resolve(false), [roles, put]);

  if (loadFailed) {
    return (
      <div ref={setRootNode} data-agent-mapping="offline" className="flex items-center gap-2 text-body text-secondary">
        <span aria-hidden className="h-2 w-2 shrink-0 rounded-full bg-warning" />
        <span className="min-w-0 flex-1">{t("onboarding.offline")}</span>
        <button type="button" onClick={load} className="shrink-0 rounded-[8px] border border-border px-2.5 py-1 text-ui font-semibold hover:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 max-sm:min-h-11">{t("onboarding.retry")}</button>
      </div>
    );
  }
  if (!roles) {
    return <div ref={setRootNode} data-agent-mapping="loading" className="flex flex-col gap-2" aria-busy>{[0, 1, 2, 3].map((index) => <div key={index} className="h-11 animate-pulse rounded-[8px] bg-sunken motion-reduce:animate-none" />)}</div>;
  }

  const engines = ["claude", "codex", "antigravity"] as const;
  /* "Connect an engine first" only once every engine is confirmed absent. */
  const neither = engines.every((engine) => engineAbsent(statuses[engine]));
  /* The accounts read that has not answered, or answered with no answer: one neutral line, which blames no engine. */
  const anyUnknown = (kind: NonNullable<EngineStatus["unknown"]>) => engines.some((engine) => statuses[engine].unknown === kind);
  const failed = !retrying && anyUnknown("failed");
  const loading = !failed && (anyUnknown("loading") || (retrying && anyUnknown("failed")));
  const retry = onRetry ? () => { setRetrying(true); void Promise.resolve(onRetry()).finally(() => setRetrying(false)); } : null;
  /* The rule of the guide's Roles step, offered here as one press: the rows whose engine is confirmed absent, moved to one
     that is signed in. An engine not known yet moves nothing, so its rows are never offered. */
  const move = accountsMove(roles, statuses);
  /* A reading the server marked stale is no ground for a move: neither the engine a row leaves nor the one it lands on may rest on one. */
  const staleReading = [...move.from, ...move.to].some((engine) => statuses[engine].stale === true);
  /* The move is the machine's: it is offered where the machine's rows are written. */
  const offered = !project && move.count > 0 && !bannerLeft && !staleReading;
  const line = failed ? "failed" : loading ? "loading" : null;
  if (line && !lineShown) setLineShown(true);
  /* A warning that arrived takes the line's place; it moves the rows anyway. */
  const lineSlot = line !== null || (lineShown && !offered && !neither);

  const moveAll = () => {
    /* The press re-checks the state as it stands now: a read that went out again or failed since the banner was drawn
       leaves the roles as they are. */
    const now = latest.current;
    if (!now.roles) return;
    const fresh = accountsMove(now.roles, now.statuses);
    if (!fresh.count || !fresh.from.every((engine) => engineAbsent(now.statuses[engine]))) return;
    if ([...fresh.from, ...fresh.to].some((engine) => now.statuses[engine]?.stale === true)) return;
    void save(fresh.changes).then((ok) => { if (ok) setReceipt({ count: fresh.count, engines: fresh.to, undo: fresh.undo, rows: fresh.receiptRows }); });
  };

  return (
    <div ref={setRootNode} data-agent-mapping="" data-mapping-layout={layout} className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        {/* The legend comes before the first chip it explains. */}
        <p data-mapping-legend="" data-settings-unit="" className="text-label text-muted">{t("onboarding.agents.legend")}</p>
        {lineSlot ? (
          <p role="status" data-mapping-accounts-line="" data-mapping-accounts={line ?? undefined} data-settings-unit={line ? "" : undefined} className={`text-ui ${failed ? "flex flex-wrap items-center gap-x-2 text-secondary" : "text-muted"}`}>
            {failed ? (
              <>
                {t("onboarding.agents.accountsFailed")}
                {retry ? (
                  <button type="button" data-mapping-accounts-retry="" onClick={retry} className="rounded-[6px] font-semibold text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 max-sm:inline-flex max-sm:min-h-11 max-sm:items-center">
                    {t("onboarding.retry")}
                  </button>
                ) : null}
              </>
            ) : loading ? t("onboarding.agents.accountsLoading") : "\u00a0"}
          </p>
        ) : null}
      </div>
      {neither ? (
        <p data-mapping-neither="" data-settings-unit="" className="rounded-[8px] bg-warning-soft px-3 py-2 text-body text-warning">{t("onboarding.agents.neither")}</p>
      ) : null}
      {offered ? (
        <div data-mapping-banner="" data-settings-unit="" className="flex flex-col gap-2 rounded-[12px] bg-warning-soft p-3">
          <p className="flex items-start gap-1.5 text-body text-primary">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden />
            <span>{t(move.from.length > 1 ? "onboarding.agents.bannerSeveral" : "onboarding.agents.banner", { count: move.count, missing: engineNames(move.from, t) })}</span>
          </p>
          <div className="flex flex-wrap items-center gap-2 max-sm:flex-col max-sm:items-stretch">
            <button type="button" data-mapping-move="" onClick={moveAll} className="inline-flex h-8 items-center justify-center rounded-[8px] bg-brand px-3 text-ui font-semibold text-on-brand hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 max-sm:h-11">
              {t("onboarding.agents.move", { connected: engineNames(move.to, t) })}
            </button>
            {move.from.map((engine) => (
              <button key={engine} type="button" data-mapping-banner-connect={engine} onClick={() => onConnect(engine)} className="inline-flex h-8 items-center justify-center rounded-[8px] border border-border bg-card px-3 text-ui font-semibold text-primary hover:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 max-sm:h-11">
                {t("onboarding.agents.connect", { missing: ENGINE_NAME[engine] })}
              </button>
            ))}
            <button type="button" onClick={() => setBannerLeft(true)} className="inline-flex h-8 items-center justify-center rounded-[8px] px-2 text-ui font-semibold text-secondary hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 max-sm:h-11">
              {t("onboarding.agents.leaveAsIs")}
            </button>
          </div>
        </div>
      ) : null}
      {confirmation ? (
        <AntigravityConfirm project={!!project} labels={confirmation.rows.map((row) => rowLabel(row, t))} onConfirm={confirmAntigravity} onCancel={() => setConfirmation(null)} />
      ) : null}
      {receipt ? (
        <p role="status" data-mapping-receipt="" data-settings-unit="" className="flex flex-wrap items-center gap-x-2 text-ui text-secondary">
          {t("onboarding.agents.moved", { count: receipt.count, connected: engineNames(receipt.engines, t) })}
          <button type="button" data-mapping-undo="" onClick={() => { const undo = receipt.undo; setReceipt(null); void saveChecked(undo); }} className="rounded-[6px] font-semibold text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 max-sm:inline-flex max-sm:min-h-11 max-sm:min-w-11 max-sm:items-center max-sm:justify-center">
            {t("onboarding.agents.undo")}
          </button>
        </p>
      ) : null}
      {saveError ? <p role="alert" data-settings-unit="" className="text-ui text-danger">{t("onboarding.agents.saveFailed", { reason: saveError })}</p> : null}

      {layout !== "card" ? (
        <div data-mapping-head="" data-settings-unit="" className={`grid ${layout === "dense" ? DENSE_GRID : TABLE_GRID} text-label font-semibold uppercase tracking-[0.02em] text-muted`}>
          <span>{t("onboarding.agents.col.role")}</span>
          <span>{t("onboarding.agents.col.engine")}</span>
          <span>{t("onboarding.agents.col.model")}</span>
          <span>{t("onboarding.agents.col.effort")}</span>
          {layout === "table" ? <span>{t("onboarding.agents.col.cost")}</span> : null}
        </div>
      ) : null}

      {GROUPS.map((group) => {
        const rare = group.id === "rare";
        const open = !rare || rareOpen;
        const heading = t(`onboarding.agents.group.${group.id}` as Parameters<TFunction>[0]);
        return (
          <section key={group.id} data-mapping-group={group.id} className="flex flex-col">
            {rare ? (
              <button type="button" data-settings-unit="" data-settings-section="" aria-expanded={open} onClick={() => setRareOpen((value) => !value)} className="flex min-h-8 items-center gap-1 pt-2 text-left text-label font-semibold uppercase tracking-[0.02em] text-muted hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 max-sm:min-h-11">
                {open ? <ChevronDown className="h-3 w-3" aria-hidden /> : <ChevronRight className="h-3 w-3" aria-hidden />}
                {heading}
              </button>
            ) : (
              <h3 data-settings-unit="" data-settings-section="" className="pt-2 text-label font-semibold uppercase tracking-[0.02em] text-muted">{heading}</h3>
            )}
            {open ? (
              <div className={layout === "card" && framed ? "flex flex-col gap-2 pt-1.5" : "flex flex-col"}>
                {group.rows.map((row) => {
                  const config = configOf(roles, row);
                  if (!config) return null;
                  const written = receipt?.rows.find((entry) => entry.id === rowId(row));
                  return (
                    <RowControls
                      key={rowId(row)}
                      row={row}
                      config={config}
                      shipped={shippedOf(roles, row)}
                      project={!!project}
                      scope={project}
                      own={ownRows[rowId(row)] ?? null}
                      moved={written && sameRuntime(written.to, config) ? written.from : null}
                      reset={resets.find((candidate) => candidate.row === rowId(row)) ?? null}
                      promptCustom={customPrompt(roles, row)}
                      statuses={statuses}
                      now={now}
                      layout={layout}
                      framed={framed}
                      onChange={(next) => { setReceipt(null); void saveChecked([{ row, config: next }]); }}
                      onUntil={(until) => { void save([{ row, config }], until); }}
                      onResetPrompt={() => { setReceipt(null); void resetPrompt(row.roleId); }}
                      onConnect={(engine) => onConnect(engine, rowId(row))}
                    />
                  );
                })}
              </div>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}
