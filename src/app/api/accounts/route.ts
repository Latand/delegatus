import { NextResponse } from "next/server";

import { activeCodexAccountId, codexAccountsMutationLocked, codexInactiveAccountIds, codexLegacyAccountHidden, listCodexAccounts } from "@/lib/accounts/codex";
import { activeClaudeAccountId, claudeAccountsMutationLocked, claudeInactiveAccountIds, claudeLegacyAccountHidden, listClaudeAccounts, readClaudeProviderRuntime } from "@/lib/accounts/claude";
import { claudeLoginSupervisor, LIVE_CLAUDE_LOGIN_PHASES } from "@/lib/accounts/claudeLogin";
import { providerCredentialChangedAt, readProviderMessageHealth } from "@/lib/accounts/claudeProviderHealth";
import { antigravityAccountSection } from "@/lib/accounts/antigravityAccountSection";
import { cliInstalls, cliReports } from "@/lib/accounts/engineConnection";
import { activeCopilotAccountId, listCopilotAccounts } from "@/lib/accounts/copilot";
import { managedCodexRuntime } from "@/lib/accounts/codexRuntime";
import { accountProjectRows } from "@/lib/accounts/projectAccountsView";
import {
  AccountProjectBindingsUnreadableError,
  accountProjectBindings,
  type AccountProjectBinding,
} from "@/lib/accounts/projectBindings";
import { agentRegistry } from "@/lib/agent/registry";
import { hotRegistryRows } from "@/lib/agent/sqliteRegistryStore";
import { projectAliasSnapshot } from "@/lib/projects/aliases";
import { accountProjection, currentObservation, liveFreshObservation } from "@/lib/accounts/accountProjection";
import { AUTO_BALANCE_THRESHOLD } from "@/lib/accounts/migration/quotaPolicy";
import type { MigrationEngine } from "@/lib/accounts/migration/contracts";
import { projectCeilingView, selectProjectAccount } from "@/lib/accounts/projectSelection";
import { accountReserves, accountReserveStatuses } from "@/lib/accounts/accountReserve";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Copilot accounts as the launch draft needs them. No credential is read, so
    none is reported absent (docs/design/copilot-engine.md 3.9). */
function copilotLaunchSection() {
  return {
    active: activeCopilotAccountId() ?? "",
    accounts: listCopilotAccounts().map((account) => ({ id: account.id, label: account.label, kind: account.kind, authPresent: account.auth !== "signed_out" })),
  };
}

/** Each intent's conversations' migration phases (#2761). The archive never
    takes a conversation that carries a migration, so the hot rows hold every
    one; enumerating every conversation of the history once per completed
    intent held this panel for 15-20 s with eight views open. */
function migrationPhasesByIntent(snapshot: ReturnType<ReturnType<typeof agentRegistry>["snapshot"]>): Map<string, string[]> {
  const phases = new Map<string, string[]>();
  for (const [, conversation] of hotRegistryRows(snapshot, "conversations")) {
    const migration = conversation.migration;
    if (!migration) continue;
    const known = phases.get(migration.intentId);
    if (known) known.push(migration.phase);
    else phases.set(migration.intentId, [migration.phase]);
  }
  return phases;
}

function migrationProjection(
  engine: MigrationEngine,
  snapshot: ReturnType<ReturnType<typeof agentRegistry>["snapshot"]>,
  phasesByIntent: ReadonlyMap<string, readonly string[]>,
) {
  const intent = Object.values(snapshot.migrationIntents)
    .filter((candidate) => {
      if (candidate.engine !== engine) return false;
      /* A conversation-scoped reseat (issue #97) is not an engine migration:
         its card carries its own annotation, the panel banner stays down. */
      if (candidate.scope === "conversation") return false;
      if (candidate.state === "draining") return true;
      return candidate.state === "complete" && (phasesByIntent.get(candidate.id) ?? []).includes("failed-recoverable");
    })
    .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0] ?? null;
  if (!intent) return null;
  const phases = phasesByIntent.get(intent.id) ?? [];
  const count = (phase: string) => phases.filter((candidate) => candidate === phase).length;
  const committed = count("committed");
  const rolledBack = count("rolled-back");
  const targetLabel = (engine === "claude" ? listClaudeAccounts() : listCodexAccounts())
    .find((account) => account.id === intent.targetId)?.label ?? intent.targetId;
  return {
    intentId: intent.id,
    targetId: intent.targetId,
    targetLabel,
    revision: intent.revision,
    origin: intent.origin,
    reason: intent.evidence ? { window: intent.evidence.sourceWindow, fromPercent: intent.evidence.sourcePercent, toPercent: intent.evidence.targetPercent } : null,
    state: intent.state,
    counts: {
      done: committed + rolledBack,
      waitingTurn: count("waiting-turn"),
      inFlight: phases.filter((phase) => ["requested", "preparing", "successor-starting", "verifying"].includes(phase)).length,
      failed: count("failed-recoverable"),
      total: phases.length,
    },
    startedAt: intent.createdAt,
  };
}

function autoBalanceProjection(engine: MigrationEngine, snapshot: ReturnType<ReturnType<typeof agentRegistry>["snapshot"]>, now: number) {
  const policy = snapshot.autoBalance[engine];
  const draining = Object.values(snapshot.migrationIntents).some((intent) => intent.engine === engine && intent.state === "draining" && intent.scope !== "conversation");
  const fresh = Object.values(snapshot.quotaObservations[engine]).some((observation) =>
    liveFreshObservation(observation, now));
  const cooling = Boolean(policy.cooldownUntil && Date.parse(policy.cooldownUntil) > now);
  return {
    ...policy,
    thresholdPercent: AUTO_BALANCE_THRESHOLD,
    state: !policy.enabled ? "disabled" : draining ? "draining" : cooling ? "cooldown" : fresh ? "idle" : "waiting-fresh",
  };
}

/** Routing that still names a listed account; one left on a removed account
    names nothing, so the panel and the launch draft never show it active. */
function listedOr(accounts: readonly { id: string }[], id: string | null): string | null {
  return id && accounts.some((account) => account.id === id) ? id : null;
}

/** Accounts the operator hid («Сховати») leave the main list for the panel's
    collapsed «Неактивні» group, with the same row so it can sign in there.
    Every other reader of `accounts` — pickers, badges, sign-in prompts — never
    sees them. */
function partitionInactive<T extends { id: string }>(rows: T[], inactive: ReadonlySet<string>): { accounts: T[]; inactive: T[] } {
  return { accounts: rows.filter((row) => !inactive.has(row.id)), inactive: rows.filter((row) => inactive.has(row.id)) };
}

/** Main the operator removed: no longer listed, offered back in account setup. */
const HIDDEN_MAIN = { id: "default", label: "Main" } as const;

/** Pure durable projection. Live auth/quota/login reconciliation runs in the controller. */
export async function GET() {
  /* Whether each engine's command resolves (#1876): a bounded `--version`,
     cached for a minute, started before the durable reads so it overlaps them.
     `GET /api/accounts/cli` re-probes on demand. */
  const cliProbe = cliReports();
  const registry = agentRegistry();
  const snapshot = registry.readOnlySnapshot();
  const now = Date.now();
  const claudeObservations = snapshot.quotaObservations.claude;
  const codexObservations = snapshot.quotaObservations.codex;
  /* #1279's accounts side: which projects each account is bound to. Read once
     for the whole response — the record is one small file, and both engine
     lists project from the same read.

     The read throws on a damaged record, because nothing may SELECT an account
     from a record it could not read. This response selects nothing: it is the
     panel an operator opens to see their accounts, and it is also how they get
     to the record that needs repairing, so a damaged record must not answer it
     as a server fault. It answers with the accounts and names what is wrong.

     The bound-projects rows are then OMITTED rather than sent empty. Empty is a
     claim — "this account is bound to no project" — and a claim about what is
     bound is the one thing a record this process could not read cannot support;
     the panel already renders an absent list as no chips at all. */
  let bindings: AccountProjectBinding[] | null = null;
  let bindingsUnreadable: string | null = null;
  try {
    bindings = accountProjectBindings();
  } catch (error) {
    if (!(error instanceof AccountProjectBindingsUnreadableError)) throw error;
    bindingsUnreadable = error.message;
  }
  const projectDisplayNames = projectAliasSnapshot().displayNames;
  const codexAccountList = listCodexAccounts();
  const selectNext = (engine: "claude" | "codex", accounts: readonly { id: string; authPresent: boolean }[]) => {
    if (!bindings) return null;
    const selected = selectProjectAccount({
      project: null,
      engine,
      accounts,
      observations: Object.values(snapshot.quotaObservations[engine]),
      bindings,
      preferredId: snapshot.engineRouting[engine].activeAccountId ?? (engine === "claude" ? activeClaudeAccountId() : activeCodexAccountId()),
      now,
    });
    return selected.kind === "available" ? selected.accountId : null;
  };
  /* The install-wide view applies the default weekly ceiling: which accounts
     the latest readings put over it, and whether the next pick ignores
     ceilings because every allowed account is. */
  const ceilingsFor = (engine: "claude" | "codex", accounts: readonly { id: string; authPresent: boolean }[], next: string | null) => {
    if (!bindings) return { over: new Map<string, { window: string; usedPercent: number; ceiling: number; resetsAt: number | null }>(), ignored: false };
    const observations = Object.values(snapshot.quotaObservations[engine]);
    const selected = selectProjectAccount({
      project: null, engine, accounts, observations, bindings,
      preferredId: snapshot.engineRouting[engine].activeAccountId ?? (engine === "claude" ? activeClaudeAccountId() : activeCodexAccountId()), now,
    });
    const view = projectCeilingView({ project: null, engine, accounts, observations, bindings, now,
      ceilingsIgnored: selected.kind === "available" && selected.ceilingsIgnored === true && selected.accountId === next });
    return { over: new Map(view.overCeiling.map(({ accountId, ...breach }) => [accountId, breach] as const)), ignored: view.ceilingsIgnored };
  };
  const codexNextChosen = selectNext("codex", codexAccountList);
  const claudeAccountList = listClaudeAccounts();
  const claudeNextChosen = selectNext("claude", claudeAccountList);
  const codexCeilings = ceilingsFor("codex", codexAccountList, codexNextChosen);
  const claudeCeilings = ceilingsFor("claude", claudeAccountList, claudeNextChosen);
  /* The operator's reserve per account: its setting, the pace and today's
     spend, and whether it refuses new work now. */
  const reserveRecord = accountReserves();
  const codexReserves = accountReserveStatuses("codex", codexAccountList.map(account => account.id), Object.values(codexObservations), now, null, reserveRecord);
  const claudeReserves = accountReserveStatuses("claude", claudeAccountList.map(account => account.id), Object.values(claudeObservations), now, null, reserveRecord);
  const codexLogins = managedCodexRuntime().peekLogins(codexAccountList);
  const codexAccounts = codexAccountList.map((account) => {
    const projection = accountProjection(codexObservations[account.id], account.authPresent, now);
    const authenticated = projection.auth.state === "authenticated";
    const login = codexLogins.get(account.id) ?? { state: "idle" as const, attemptState: null, deviceAuth: null };
    const compatibilityPending = Boolean(account.loginPane && !authenticated);
    return {
      id: account.id,
      label: account.label,
      spendCredits: account.spendCredits === true,
      ...(codexNextChosen ? { nextChosen: codexNextChosen === account.id } : {}),
      ...(codexCeilings.over.has(account.id) ? { overCeiling: codexCeilings.over.get(account.id) } : {}),
      ...(codexCeilings.ignored && codexNextChosen === account.id ? { ceilingsIgnored: true } : {}),
      ...(codexReserves.has(account.id) ? { reserve: codexReserves.get(account.id) } : {}),
      kind: account.kind,
      authPresent: account.authPresent,
      loginPending: compatibilityPending || login.state === "pending",
      loginState: authenticated ? "authenticated" : compatibilityPending ? "pending" : login.state,
      attemptState: compatibilityPending ? "pending" : login.attemptState,
      deviceAuth: login.deviceAuth,
      loginReason: authenticated || compatibilityPending ? null : login.reason ?? null,
      ...(bindings ? { projects: accountProjectRows("codex", account.id, bindings, projectDisplayNames) } : {}),
      ...projection,
    };
  });
  const claudeLogins = claudeLoginSupervisor.forAccounts(claudeAccountList.map((account) => account.id));
  const claudeAccounts = claudeAccountList.map((account) => {
    const login = claudeLogins.get(account.id) ?? null;
    let providerHeadersSafe = true;
    if (account.provider) { try { readClaudeProviderRuntime(account.home, account.provider); } catch { providerHeadersSafe = false; } }
    const providerObservation = claudeObservations[account.id];
    const credentialChangedAt = account.provider ? providerCredentialChangedAt(account.home) : null;
    const providerObservedNow = currentObservation(providerObservation, now)
      && (credentialChangedAt === null || Date.parse(providerObservation?.authCheckedAt ?? "") > credentialChangedAt);
    const messages = account.provider && providerHeadersSafe ? readProviderMessageHealth(account.home) : null;
    const providerAuthState = !account.authPresent || !providerHeadersSafe ? "error"
      : messages ? messages.state
        : providerObservedNow && ["provider authentication failed", "provider credentials require repair", "provider Messages authentication failed"].includes(providerObservation?.provenance.reason ?? "") ? "error"
          : providerObservedNow && providerObservation?.authenticated ? "authenticated" : "unknown";
    return {
      id: account.id,
      label: account.label,
      ...(claudeNextChosen ? { nextChosen: claudeNextChosen === account.id } : {}),
      ...(claudeCeilings.over.has(account.id) ? { overCeiling: claudeCeilings.over.get(account.id) } : {}),
      ...(claudeCeilings.ignored && claudeNextChosen === account.id ? { ceilingsIgnored: true } : {}),
      ...(claudeReserves.has(account.id) ? { reserve: claudeReserves.get(account.id) } : {}),
      kind: account.kind,
      ...(account.provider ? { provider: account.provider } : {}),
      authPresent: account.authPresent,
      loginPending: login ? LIVE_CLAUDE_LOGIN_PHASES.has(login.phase) : false,
      loginState: account.authPresent ? "authenticated" : "idle",
      attemptState: null,
      deviceAuth: null,
      ...(bindings ? { projects: accountProjectRows("claude", account.id, bindings, projectDisplayNames) } : {}),
      // A denied or unavailable store cannot prove that credentials are absent.
      // Keep durable live auth evidence authoritative in either direction.
      ...accountProjection(claudeObservations[account.id], account.authPresent || account.credentialState === "unknown", now),
      ...(account.provider ? { auth: { state: providerAuthState, method: "provider", email: null, plan: null,
        checkedAt: messages ? new Date(messages.checkedAt).toISOString() : providerObservedNow ? providerObservation?.authCheckedAt ?? null : null },
        limits: { state: "unavailable", session: null, weekly: null, tiers: [], checkedAt: null }, effective: null } : {}),
      login,
    };
  });
  const phasesByIntent = migrationPhasesByIntent(snapshot);
  const codexMigration = migrationProjection("codex", snapshot, phasesByIntent);
  const claudeMigration = migrationProjection("claude", snapshot, phasesByIntent);
  const codexAuto = autoBalanceProjection("codex", snapshot, now);
  const cli = await cliProbe;
  const claudeCli = cli.claude.presence;
  const codexCli = cli.codex.presence;
  const antigravityCli = cli.antigravity.presence;
  const codexRows = partitionInactive(codexAccounts, codexInactiveAccountIds());
  const claudeRows = partitionInactive(claudeAccounts, claudeInactiveAccountIds());
  return NextResponse.json({
    codex: {
      active: listedOr(codexAccountList, snapshot.engineRouting.codex.activeAccountId) ?? listedOr(codexAccountList, activeCodexAccountId()) ?? "",
      cli: codexCli,
      accounts: codexRows.accounts,
      inactive: codexRows.inactive,
      hidden: codexLegacyAccountHidden() ? [HIDDEN_MAIN] : [],
      migration: codexMigration,
      autoBalance: codexAuto,
    },
    claude: {
      active: listedOr(claudeAccountList, snapshot.engineRouting.claude.activeAccountId) ?? listedOr(claudeAccountList, activeClaudeAccountId()) ?? "",
      cli: claudeCli,
      accounts: claudeRows.accounts,
      inactive: claudeRows.inactive,
      hidden: claudeLegacyAccountHidden() ? [HIDDEN_MAIN] : [],
      mutationLocked: claudeAccountsMutationLocked(),
      migration: claudeMigration,
      /* No automatic switching block: Claude work never changes account by
         itself (operator decision, 2026-12-19). */
    },
    /* The recorded Antigravity sign-in; the setup guide and the accounts screens read it. */
    antigravity: antigravityAccountSection(antigravityCli),
    /* Where each program's command was found and its version, for the setup guide's status popovers. */
    cliInstalls: cliInstalls(cli),
    /* The launch draft reads this section to offer Copilot accounts. */
    copilot: copilotLaunchSection(),
    mutationLocked: { codex: codexAccountsMutationLocked(), claude: claudeAccountsMutationLocked() },
    migration: { codex: codexMigration, claude: claudeMigration },
    autoBalance: { codex: codexAuto },
    /* Present only when the binding record could not be read, so the answer
       says why the accounts carry no bound projects. */
    ...(bindingsUnreadable ? { bindingsUnreadable } : {}),
  });
}
