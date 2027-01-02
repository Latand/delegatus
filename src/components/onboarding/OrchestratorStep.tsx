"use client";

import { AlertTriangle } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { AgentLaunchControls, launchEngineLabel, useAgentLaunchDraft, useLaunchReadiness } from "@/components/draft/AgentLaunchControls";
import { EngineMark } from "@/components/EngineMark";
import type { OrchestratorDraftLaunch } from "@/components/orchestrator/draftPrefill";
import { runsOnValue } from "@/components/orchestrator/RunsOnRow";
import { useOrchestratorSeat } from "@/components/orchestrator/useOrchestratorSeat";
import { LegatusRow } from "@/components/settings/LegatusRow";
import { SettingsDensity } from "@/components/settings/settingsRows";
import { useIsMobile } from "@/hooks/useIsMobile";
import { tokenRate } from "@/lib/activity/tokenPrices";
import { effortWithoutMode } from "@/lib/agent/efforts";
import { CLAUDE_ALIAS_RELEASES, CODEX_GPT61_SOL_MODEL, defaultModelFor, ENGINE_MODELS, modelDisplayName } from "@/lib/agent/models";
import { useLocale } from "@/lib/i18n";
import type { RoleConfig } from "@/lib/roles/types";

import type { MappingCatalogItem } from "./AgentMappingTable";
import { ExplainerPlayer } from "./explainers/ExplainerPlayer";
import { LegatusExplainer } from "./explainers/LegatusExplainer";
import type { GuideProject } from "./ProjectStep";

/**
 * Step 3, Orchestrator (#2166 §3.3): the step the guide ends on. It says in
 * one sentence and a short show what the orchestrator does
 * (docs/design/onboarding-explainers), names the project and the runtime it
 * will start on, each with Change, and owns the one filled button, "Create the
 * orchestrator". A project or an engine it lacks is said
 * in that row, with the way to its step in place of Change. It writes nothing
 * to the agent mapping: the Roles step before it has already fitted the roles
 * to the accounts (docs/design/onboarding-v2.md §3.5), and this step reads the
 * orchestrator's row as that step left it.
 *
 * Create spawns nothing here. It hands the project's own create draft a
 * request with `confirm`, and the draft presses its own Confirm once it is
 * ready (`usePendingSeatConfirm`), so the one designation path, with its
 * one-key idempotency, stays the draft's.
 */

type Engine = OrchestratorDraftLaunch["engine"];

/** The orchestrator role's runtime as `/api/roles` answers it. */
function useOrchestratorRole(): { config: RoleConfig | null; settled: boolean } {
  const [state, setState] = useState<{ config: RoleConfig | null; settled: boolean }>({ config: null, settled: false });
  useEffect(() => {
    let cancelled = false;
    void fetch("/api/roles")
      .then(async (response) => response.ok ? (await response.json()) as { roles?: MappingCatalogItem[] } : null)
      .catch(() => null)
      .then((body) => {
        if (cancelled) return;
        setState({ config: body?.roles?.find((entry) => entry.id === "orchestrator")?.config ?? null, settled: true });
      });
    return () => { cancelled = true; };
  }, []);
  return state;
}

/**
 * What the orchestrator starts on (§3.3): the role's own configuration when
 * its engine is connected (Claude, Opus, high by default); otherwise the
 * connected engine with its default model at high.
 */
export function orchestratorRuntime(role: RoleConfig | null, connected: Record<Engine, boolean>): { engine: Engine; model: string; effort: string } {
  const roleEngine = role?.engine === "codex" ? "codex" : role?.engine === "claude" ? "claude" : null;
  if (role && roleEngine && connected[roleEngine]) return { engine: roleEngine, model: role.model, effort: effortWithoutMode(role.effort) || "high" };
  const engine: Engine = connected.claude || !connected.codex ? "claude" : "codex";
  if (role && roleEngine === engine) return { engine, model: role.model, effort: effortWithoutMode(role.effort) || "high" };
  return { engine, model: defaultModelFor(engine), effort: "high" };
}

function seatHeld(status: ReturnType<typeof useOrchestratorSeat>["status"]): boolean {
  return Boolean(status?.seat?.conversationId && status.exists);
}

export function OrchestratorStep(props: {
  project: GuideProject | null;
  connected: Record<Engine, boolean>;
  /** Engine sign-in states have loaded: until then no state is claimed. */
  enginesSettled: boolean;
  checkMinutes: number;
  onGoEngines: () => void;
  onGoProject: () => void;
  onCreate: (launch: OrchestratorDraftLaunch) => void;
  onReadFirst: (launch: OrchestratorDraftLaunch) => void;
  onOpenSeat: () => void;
  /** The step's create action for the dialog's footer, where "Create the orchestrator" stands: null in every state that has its own action in the body. */
  onCreateAction?: (action: { disabled: boolean; run: () => void } | null) => void;
  /** A first run: the cost estimate and the cheaper choice are offered only
      here, so an existing installation's guide reads as before. */
  newcomer?: boolean;
  /** The show has already played by itself in this opening of the guide: it stands on slide 1 until Play. */
  showPlayed?: boolean;
  onShowPlayed?: () => void;
}) {
  const role = useOrchestratorRole();
  const runtime = orchestratorRuntime(role.config, props.connected);
  /* The launch draft reads its defaults once, so it mounts on the runtime the
     role and the engines settle on, and again if that changes underneath.
     The show stands outside it, so a mount does not cut a playing show. */
  const ready = role.settled && props.enginesSettled;
  /* What the step lacks is said on the first screen at every width, so the facts then come before the show. */
  const missing = !props.project || lacksEngine(props);
  return (
    <div data-onboarding-orchestrator="" className="flex flex-col gap-4">
      {/* Below 860 px the facts always come first: what it will run on is the question, the show is not. */}
      <div data-onboarding-show="" className={`flex rounded-[12px] border border-accent/35 bg-accent-soft/40 p-3 max-[859px]:order-2 ${missing ? "order-2" : ""}`}>
        <ExplainerPlayer show="orchestrator" autoplay={props.showPlayed ? "off" : "view"} onAutoplayed={props.onShowPlayed} />
      </div>
      <StepBody key={ready ? `${runtime.engine}:${runtime.model}:${runtime.effort}` : "loading"} {...props} launchKey={ready ? "ready" : null} runtime={runtime} missingFirst={missing} />
    </div>
  );
}

/** Neither engine can run. */
const lacksEngine = ({ connected, enginesSettled }: { connected: Record<Engine, boolean>; enginesSettled: boolean }) => enginesSettled && !connected.claude && !connected.codex;

function StepBody({ project, connected, enginesSettled, checkMinutes, onGoEngines, onGoProject, onCreate, onReadFirst, onOpenSeat, onCreateAction, newcomer = false, launchKey, runtime, missingFirst }: Parameters<typeof OrchestratorStep>[0] & {
  missingFirst: boolean;
  launchKey: "ready" | null;
  runtime: { engine: Engine; model: string; effort: string };
}) {
  const { t, locale } = useLocale();
  const phone = useIsMobile();
  const launch = useAgentLaunchDraft({ initialEngine: runtime.engine, initialModel: runtime.model, initialEffort: runtime.effort });
  const readiness = useLaunchReadiness(launch);
  /* The account starts as the engine's active one; when that one is signed
     out and another of the same engine is signed in, the other is the one the
     orchestrator can start on. Once, when the accounts arrive. */
  const accountPicked = useRef(false);
  useEffect(() => {
    if (accountPicked.current || !launch.catalog) return;
    accountPicked.current = true;
    const section = launch.catalog[launch.engine];
    const current = section?.accounts.find((entry) => entry.id === launch.launchAccountId);
    const signedIn = current?.signedOut ? section?.accounts.find((entry) => !entry.signedOut) : null;
    if (signedIn) launch.setAccountId(signedIn.id);
  }, [launch]);
  const [changing, setChanging] = useState(false);
  const { status } = useOrchestratorSeat(project?.project ?? null, project?.cwd ?? undefined);
  const held = project ? seatHeld(status) : false;
  /* Neither engine can run: the runtime below is only the draft's starting value, so the step shows none of it (the
     row, the plan it would spend, the estimate) and names what is missing instead. */
  const noEngine = lacksEngine({ connected, enginesSettled });
  const engine: Engine = launch.engine === "codex" ? "codex" : "claude";
  const request = (): OrchestratorDraftLaunch => ({
    engine,
    model: launch.model,
    effort: launch.effort,
    ...(launch.launchAccountId ? { account: launch.launchAccountId } : {}),
  });
  const signedOut = readiness.kind === "signed-out" ? readiness : null;
  const createVisible = Boolean(project) && !noEngine && !held && !signedOut;
  const createDisabled = launchKey === null;
  /* The dialog's footer holds the create button; it calls the latest closure. */
  const create = () => onCreate(request());
  const createRef = useRef(create);
  useLayoutEffect(() => { createRef.current = create; });
  useEffect(() => {
    onCreateAction?.(createVisible ? { disabled: createDisabled, run: () => createRef.current() } : null);
    return () => onCreateAction?.(null);
  }, [onCreateAction, createVisible, createDisabled]);
  // Compare a stated workload at the existing standard API rates, not a
  // subscription bill.
  const aliases: Record<string, string> = CLAUDE_ALIAS_RELEASES;
  const estimate = (model: string, priceEngine = engine) => {
    const rate = tokenRate(priceEngine === "claude" ? aliases[model] ?? model : model, "standard");
    return rate ? rate.input * 0.1 + rate.output * 0.01 : null;
  };
  const cost = estimate(launch.model);
  const costFormat = new Intl.NumberFormat(locale === "uk" ? "uk-UA" : "en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  /* One cheaper step from the Claude default; once on Codex nothing further is offered. */
  const cheaperModel = CODEX_GPT61_SOL_MODEL;
  const cheaperCost = engine === "claude" ? estimate(cheaperModel, "codex") : null;

  /* With `go`, the row's action reads that label and leads to the step `testId` names, in place of Change. */
  const fact = (label: string, value: React.ReactNode, onChange: () => void, testId: string, expanded?: boolean, go?: string) => (
    <div className="flex min-w-0 items-baseline gap-3 py-2 max-[859px]:flex-wrap max-[859px]:gap-x-2 max-[859px]:gap-y-0.5">
      <span className="w-[92px] shrink-0 text-label font-semibold text-muted max-[859px]:w-auto max-[859px]:flex-1">{label}</span>
      <span className="min-w-0 flex-1 text-ui text-primary max-[859px]:order-3 max-[859px]:basis-full">{value}</span>
      <button
        type="button"
        {...(go ? { "data-onboarding-orchestrator-go": testId } : { "data-onboarding-orchestrator-change": testId })}
        aria-expanded={expanded}
        onClick={onChange}
        className="shrink-0 rounded-[6px] text-ui font-semibold text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 max-sm:inline-flex max-sm:min-h-11 max-sm:items-center"
      >
        {go ?? t(expanded ? "orchPanel.runsOnDone" : "orchPanel.runsOnChange")}
      </button>
    </div>
  );

  const primary = "inline-flex h-9 items-center justify-center gap-1.5 rounded-[8px] bg-brand px-4 text-ui font-semibold text-on-brand hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-50 max-sm:h-11";
  const secondary = "inline-flex h-9 items-center justify-center rounded-[8px] border border-border bg-card px-3.5 text-ui font-semibold text-primary hover:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 max-sm:h-11";
  const warning = (text: string) => (
    <p data-onboarding-orchestrator-warning="" className="flex items-center gap-1.5 text-ui text-warning">
      <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden />
      {text}
    </p>
  );

  /* A prerequisite the step lacks is said in its own row, where the value would stand, and the row's action leads to its step. */
  const missing = (text: string, marker: { "data-onboarding-orchestrator-no-project": "" } | { "data-onboarding-orchestrator-no-engine": "" }) => (
    <span className="inline-flex min-w-0 items-center gap-1.5 text-warning" {...marker}>
      <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden />
      <span className="min-w-0">{text}</span>
    </span>
  );

  let action: React.ReactNode;
  if (!project) {
    /* The Project row says it, with the way to Project, on the first screen at every width. */
    action = null;
  } else if (held) {
    action = (
      <div className="flex flex-col items-start gap-2 max-sm:items-stretch">
        <p className="text-ui text-secondary">{t("onboarding.orchestrator.alreadyHas", { project: project.name })}</p>
        <button type="button" data-onboarding-orchestrator-open="" onClick={onOpenSeat} className={secondary}>{t("onboarding.orchestrator.openIt")}</button>
      </div>
    );
  } else if (noEngine) {
    /* The "Runs on" row says it, with the way to Engines, on the first screen at every width. */
    action = null;
  } else if (signedOut) {
    action = (
      <div className="flex flex-col items-start gap-2 max-sm:items-stretch">
        {warning(t("onboarding.orchestrator.signedOut", { engine: launchEngineLabel(signedOut.engine), label: signedOut.label }))}
        <button type="button" data-onboarding-orchestrator-signin="" onClick={onGoEngines} className={primary}>
          <EngineMark engine={signedOut.engine} size={14} tone="inherit" />
          {t("launch.signInFirst", { engine: launchEngineLabel(signedOut.engine) })}
        </button>
      </div>
    );
  } else {
    /* "Create the orchestrator" is the dialog's footer button; the body keeps the way to read its instructions first. */
    action = (
      <button
        type="button"
        data-onboarding-orchestrator-read=""
        disabled={launchKey === null}
        onClick={() => onReadFirst(request())}
        className="self-start rounded-[6px] text-ui font-semibold text-secondary underline-offset-2 hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-50 max-sm:inline-flex max-sm:min-h-11 max-sm:items-center max-sm:justify-center max-sm:self-stretch"
      >
        {t("onboarding.orchestrator.readFirst")} →
      </button>
    );
  }

  const rolesOnCodexOnly = !connected.claude && connected.codex;
  return (
    <>
      <div className={`flex flex-col gap-2 max-[859px]:order-1 ${missingFirst ? "order-1" : ""}`}>
        <div className="flex flex-col divide-y divide-border rounded-[10px] border border-border px-3">
          {project ? fact(
            t("onboarding.orchestrator.project"),
            <>
              {project.name}
              {project.cwd ? <span className="ml-1.5 font-mono text-[11px] text-muted">{project.cwd}</span> : null}
            </>,
            onGoProject,
            "project",
          ) : fact(
            t("onboarding.orchestrator.project"),
            missing(t("onboarding.orchestrator.noProject"), { "data-onboarding-orchestrator-no-project": "" }),
            onGoProject,
            "project",
            undefined,
            t("onboarding.orchestrator.goProject"),
          )}
          <div>
            {noEngine ? fact(
              t("orchPanel.runsOn"),
              missing(t("onboarding.orchestrator.noEngine"), { "data-onboarding-orchestrator-no-engine": "" }),
              onGoEngines,
              "engines",
              undefined,
              t("onboarding.orchestrator.goEngines"),
            ) : fact(
              t("orchPanel.runsOn"),
              <span className="inline-flex min-w-0 items-center gap-1.5" data-onboarding-orchestrator-runs-on="">
                <EngineMark engine={launch.engine} size={12} />
                <span className="min-w-0">{runsOnValue(launch, t)}</span>
              </span>,
              () => setChanging((value) => !value),
              "runs-on",
              changing,
            )}
            {rolesOnCodexOnly ? (
              <div data-onboarding-orchestrator-advice="" className="-mt-1 flex flex-wrap items-baseline gap-x-2 pb-2 text-ui text-secondary min-[860px]:pl-[104px] max-sm:flex-col max-sm:items-stretch">
                <span>{t("onboarding.orchestrator.adviceClaude")}</span>
                <button type="button" data-onboarding-orchestrator-connect="claude" onClick={onGoEngines} className="self-start rounded-[6px] font-semibold text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 max-sm:inline-flex max-sm:min-h-11 max-sm:items-center">
                  {t("onboarding.agents.connect", { missing: "Claude" })}
                </button>
              </div>
            ) : null}
            {changing && !noEngine ? (
              <div className="border-t border-border py-2 max-sm:[&_button]:min-h-11 max-sm:[&_select]:min-h-11">
                <AgentLaunchControls draft={launch} stacked />
              </div>
            ) : null}
          </div>
        </div>
        {/* Settings → Roles draws the same row: whether Legatus may answer the orchestrator's forms, off until turned on here or there. */}
        <SettingsDensity.Provider value={phone ? "sheet" : "dialog"}>
          <div data-onboarding-legatus="" className="rounded-[10px] border border-border [&>*>*]:px-3">
            <LegatusRow surface="onboarding" />
            <div><LegatusExplainer /></div>
          </div>
        </SettingsDensity.Provider>
      </div>
      <div className={`flex flex-col gap-1.5 text-caption leading-[1.5] text-secondary max-[859px]:order-3 ${missingFirst ? "order-3" : ""}`}>
        {noEngine ? null : <p data-onboarding-orchestrator-plan="">{t("onboarding.orchestrator.costNote", { engine: launchEngineLabel(launch.engine), check: checkMinutes })}</p>}
        <p data-onboarding-permissions="">{t("onboarding.orchestrator.permissions")}</p>
        {newcomer && !noEngine ? <p data-onboarding-cost="">{cost === null ? t("onboarding.orchestrator.unpriced") : t("onboarding.orchestrator.estimate", { cost: costFormat.format(cost) })}</p> : null}
        {newcomer && !held && launchKey !== null && connected.codex && cost !== null && cheaperCost !== null && cheaperCost < cost ? (
          <button type="button" data-onboarding-cheaper="" className="self-start rounded-[6px] text-left text-ui font-semibold text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 max-sm:min-h-11" onClick={() => { launch.setEngine("codex"); launch.setModel(cheaperModel); }}>
            {t("onboarding.orchestrator.cheaper", { model: `${launchEngineLabel("codex")} · ${ENGINE_MODELS.codex.find((option) => option.id === cheaperModel)?.label ?? modelDisplayName("codex", cheaperModel)}` })}
          </button>
        ) : null}
      </div>
      {action ? <div className={`flex flex-col max-[859px]:order-4 ${missingFirst ? "order-4" : ""}`}>{action}</div> : null}
    </>
  );
}
