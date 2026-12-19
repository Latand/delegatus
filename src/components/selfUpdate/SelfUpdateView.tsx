"use client";

import { AutoDrainDecision } from "./AutoDrainDecision";
import { blockerRows, useBlockerNames } from "./blockerNames";
import { Fragment, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { useLocale, type MessageKey, type TFunction } from "@/lib/i18n";
import { parseInline, splitItem, type Inline } from "@/lib/selfUpdate/changelogMarkup";
import type { ProcessView, Snapshot, Step } from "@/lib/selfUpdate/types";

import type { Live } from "./useSelfUpdateFeed";
import {
  appliedCopy,
  clock,
  day,
  duration,
  headerStatus,
  managedRetryText,
  offeredRevision,
  checkErrorText,
  processErrorText,
  refusalText,
  revisionText,
  runningStepNumber,
  staleProcesses,
  wholeInstallationPending,
  stepLabel,
  stepFailureText,
  stepName,
  targetText,
  type ActionError,
  type IconKind,
} from "./selfUpdateCopy";

/* The Update surface's body (#2007): the prototype's four sections — the
   version header with the check, the update and its steps, what changes, and
   one block per process — rendered from one Snapshot. Pure over its props:
   the dialog owns the feed and the actions, and the DOM tests render this
   with fixture snapshots. */

/** What one action ended in: why the server refused it (worded in the
    operator's language), or which optional CI checks failed for an update it
    admitted anyway. */
export interface ActionOutcome {
  error: ActionError | null;
  optionalCheckFailures?: readonly string[];
}

export interface ViewState {
  now: number;
  armed: boolean;
  openLogs: ReadonlySet<string>;
  pending: ReadonlySet<string>;
  /** The outcome of the last action started outside the Update and install
      cards (Check now, the restarts, the auto switch). The header shows it. */
  error: ActionError | null;
  optionalCheckFailures?: readonly string[];
  /** The outcome of the Update card's own actions (Update, Retry), kept apart
      from the other actions' so a late answer lands where its button is. The
      Update card draws it on every layout: the confirmation scrolls the
      dialog to that card, and the header sits above it, off screen wherever
      the dialog scrolls (a phone, or a desktop window narrower than two
      columns). */
  updateOutcome?: ActionOutcome;
  /** The outcome of the install action (Restart launcher and its kin). Its card
      draws it, on every layout, and the confirmation scrolls to that card: the
      card sits above the header, so the header is off screen after the scroll
      to the Update card, and in the unsupported layout it has no outcome line. */
  installOutcome?: ActionOutcome;
  /** A web restart was asked for and nothing answers yet. */
  waitingForWeb: boolean;
  /** The web process answering now is not the one that served this page. */
  reloadTo: string | null;
}

export interface ViewActions {
  installAction?(): void;
  toggleAuto(): void;
  check(): void;
  update(): void;
  retry(): void;
  /** Starts the agent that finishes the failed update, or opens the live one. */
  updateAgent(): void;
  restartWeb(): void;
  armHost(): void;
  cancelHost(): void;
  confirmHost(): void;
  toggleLog(id: string): void;
  reload(): void;
}

const CARD = "flex min-w-0 flex-col gap-3 rounded-[12px] border border-border bg-card p-4 shadow-1 max-sm:p-3.5";
const EDGE: Record<"warning" | "danger" | "success" | "accent", string> = {
  warning: "shadow-[inset_0_3px_0_var(--color-warning),var(--shadow-1)]",
  danger: "shadow-[inset_0_3px_0_var(--color-danger),var(--shadow-1)]",
  success: "shadow-[inset_0_3px_0_var(--color-success),var(--shadow-1)]",
  accent: "shadow-[inset_0_3px_0_var(--color-accent),var(--shadow-1)]",
};
const BUTTON = "inline-flex h-8 shrink-0 items-center justify-center whitespace-nowrap rounded-[8px] border px-3.5 text-ui font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-55 pointer-coarse:h-11 max-sm:h-11 max-sm:w-full";
const TONE = {
  secondary: "border-border bg-card text-primary hover:enabled:border-strong focus-visible:ring-accent/40",
  primary: "border-brand bg-brand text-on-brand hover:enabled:opacity-90 focus-visible:ring-accent/40",
  warning: "border-warning bg-card text-warning focus-visible:ring-warning/40",
  warningPrimary: "border-warning bg-warning text-canvas focus-visible:ring-warning/40",
} as const;
const LINK = "inline-flex shrink-0 items-center py-0.5 text-label font-semibold text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 pointer-coarse:min-h-11 pointer-coarse:px-1";

function Icon({ kind, className = "" }: { kind: IconKind; className?: string }) {
  const tone: Record<IconKind, string> = { pending: "text-muted", running: "text-accent", done: "text-success", failed: "text-danger", warning: "text-warning" };
  const spin = kind === "running" ? "animate-spin motion-reduce:animate-none" : "";
  return (
    <svg viewBox="0 0 14 14" aria-hidden="true" data-icon={kind} className={`inline-block h-3.5 w-3.5 shrink-0 ${tone[kind]} ${spin} ${className}`}>
      {kind === "pending" ? <circle cx="7" cy="7" r="5.25" fill="none" stroke="currentColor" strokeWidth="1.5" /> : null}
      {kind === "running" ? (
        <>
          <circle cx="7" cy="7" r="5.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path d="M7 1.75a5.25 5.25 0 0 1 0 10.5z" fill="currentColor" />
        </>
      ) : null}
      {kind === "done" ? (
        <>
          <circle cx="7" cy="7" r="6" fill="currentColor" />
          <path d="M4.4 7.2l1.8 1.8 3.5-3.7" fill="none" stroke="var(--color-card)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </>
      ) : null}
      {kind === "failed" ? (
        <>
          <circle cx="7" cy="7" r="6" fill="currentColor" />
          <path d="M4.9 4.9l4.2 4.2M9.1 4.9l-4.2 4.2" stroke="var(--color-card)" strokeWidth="1.6" strokeLinecap="round" />
        </>
      ) : null}
      {kind === "warning" ? (
        <>
          <path d="M7 1.4l6 10.8H1z" fill="currentColor" />
          <path d="M7 5.4v3.2" stroke="var(--color-card)" strokeWidth="1.5" strokeLinecap="round" />
          <circle cx="7" cy="10.3" r=".85" fill="var(--color-card)" />
        </>
      ) : null}
    </svg>
  );
}

function Badge({ state, t }: { state: ProcessView["state"]; t: TFunction }) {
  const map: Record<ProcessView["state"], [string, IconKind]> = {
    healthy: ["bg-success-soft text-success", "done"],
    starting: ["bg-accent-soft text-accent", "running"],
    stopping: ["bg-accent-soft text-accent", "running"],
    failed: ["bg-danger-soft text-danger", "failed"],
    stopped: ["border border-border bg-sunken text-muted", "pending"],
  };
  const [tone, kind] = map[state];
  return (
    <span data-badge={state} className={`inline-flex h-5 shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 text-caption font-semibold ${tone}`}>
      <Icon kind={kind} className="!h-2.5 !w-2.5 !text-current" />
      {t(`selfUpdate.badge.${state}`)}
    </span>
  );
}

function Button({ label, onClick, tone = "secondary", disabled, title, action }: {
  label: string;
  onClick: () => void;
  tone?: keyof typeof TONE;
  disabled?: boolean;
  title?: string;
  action: string;
}) {
  return (
    <button type="button" data-action={action} disabled={disabled} title={title} onClick={onClick} className={`${BUTTON} ${TONE[tone]}`}>
      {label}
    </button>
  );
}

/** A log that was scrolled to its end (or is new) follows the output. */
function LogTail({ lines, wrap, label, id }: { lines: string[]; wrap: boolean; label: string; id: string }) {
  const ref = useRef<HTMLPreElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element && following.current) element.scrollTop = element.scrollHeight;
  }, [lines]);
  return (
    <pre
      ref={ref}
      data-log={id}
      tabIndex={0}
      aria-label={label}
      onScroll={(event) => {
        const element = event.currentTarget;
        following.current = element.scrollTop + element.clientHeight >= element.scrollHeight - 4;
      }}
      className={`m-0 max-h-[calc(16*1.45em+16px)] overflow-auto rounded-[8px] border border-border bg-sunken px-2.5 py-2 font-mono text-label leading-[1.45] text-secondary ${wrap ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre"}`}
    >
      {lines.join("\n")}
    </pre>
  );
}

function Pair({ label, value }: { label: string; value: string }) {
  return (
    <span className="whitespace-nowrap max-sm:whitespace-normal">
      <span className="mr-1.5 text-muted">{label}</span>
      <span className="text-primary">{value}</span>
    </span>
  );
}

function Header({ s, state, actions, t, locale }: { s: Snapshot; state: ViewState; actions: ViewActions; t: TFunction; locale: "en" | "uk" }) {
  const status = headerStatus(s, t);
  const checkError = checkErrorText(s.check, `origin/${s.meta.branch}`, t);
  const updating = s.busy === "update";
  const checking = s.check.state === "checking" || state.pending.has("check");
  const { web, runtimeHost } = s.serving;
  const stale = staleProcesses(s);
  const pairs: ReactNode[] = [];
  if (s.mode === "managed" || web && runtimeHost && web.sha !== runtimeHost.sha) {
    pairs.push(<Pair key="web" label={t(web ? "selfUpdate.label.webRuns" : "selfUpdate.process.web")} value={web ? revisionText(web, locale) : t("selfUpdate.label.unknownRevision")} />);
    pairs.push(<Pair key="host" label={t(runtimeHost ? "selfUpdate.label.hostRuns" : "selfUpdate.process.host")} value={runtimeHost ? revisionText(runtimeHost, locale) : t("selfUpdate.label.unknownRevision")} />);
  } else {
    const running = web ?? runtimeHost;
    pairs.push(<Pair key="running" label={t("selfUpdate.label.running")} value={running ? revisionText(running, locale) : t("selfUpdate.label.nothing")} />);
  }
  if (s.mode === "checkout" && s.installed.short && (stale.web || stale.host || (!web && !runtimeHost))) {
    pairs.push(<Pair key="built" label={t("selfUpdate.label.built")} value={revisionText(s.installed, locale)} />);
  }
  /* A managed install names only the verified revision as available. */
  const advertised = s.mode !== "managed" ? s.available : s.managedUpdate?.state === "ready" ? s.managedUpdate.target : null;
  if (advertised) pairs.push(<Pair key="available" label={t("selfUpdate.label.available")} value={revisionText(advertised, locale)} />);
  const checkButton = (
    <Button
      action="check"
      label={s.check.state === "failed" ? t("selfUpdate.retryCheck") : t("selfUpdate.checkNow")}
      onClick={actions.check}
      disabled={updating || checking}
      title={updating ? t("selfUpdate.updateInProgress") : undefined}
    />
  );
  return (
    <section data-section="header" aria-label={t("selfUpdate.title")} className={`${CARD} ${status.edge ? EDGE[status.edge] : ""}`}>
      {/* On the phone the row dissolves: Check now moves under the status,
          full width, as the last thing in the card. */}
      <div className="flex min-w-0 items-start justify-between gap-3 max-sm:contents">
        <div className="flex min-w-0 flex-wrap gap-x-6 gap-y-1.5 text-ui tabular-nums max-sm:flex-col max-sm:gap-y-1">{pairs}</div>
        <div className="max-sm:order-last">{checkButton}</div>
      </div>
      <div role="status" className="flex items-start gap-2 text-ui text-primary">
        <Icon kind={status.icon} className="mt-px" />
        <span data-status="" className="min-w-0 [overflow-wrap:anywhere]">
          {status.text}
          {status.next ? <span className="text-muted"> · {status.next}</span> : null}
        </span>
      </div>
      {s.check.state === "failed" && checkError ? <p data-error="check" className={ERROR_LINE}>{checkError}</p> : null}
      <OutcomeLines outcome={{ error: state.error, optionalCheckFailures: state.optionalCheckFailures }} t={t} />
    </section>
  );
}

const ERROR_LINE = "m-0 rounded-[8px] bg-danger-soft px-2 py-1.5 font-mono text-label text-danger [overflow-wrap:anywhere]";

/** An action's outcome as lines: why it was refused, then the optional CI
    checks that failed for an update the server admitted. Each outcome is drawn
    in the card of the action that produced it, which is the card the
    confirmation scrolls to: the Update card for Update and Retry, the install
    action's card for its own action. The header draws the other actions'
    (Check now, the restarts, the auto switch). The action picks the one place
    at every size. */
function OutcomeLines({ outcome, t }: { outcome: ActionOutcome | undefined; t: TFunction }) {
  if (!outcome) return null;
  return <>
    {outcome.error ? <p data-error="action" className={ERROR_LINE}>{refusalText(outcome.error, t)}</p> : null}
    {outcome.optionalCheckFailures?.length ? <p role="status" data-warning="optional-checks" className="m-0 rounded-[8px] bg-warning-soft px-2 py-1.5 text-label text-warning [overflow-wrap:anywhere]">
      {t("selfUpdate.warning.optionalChecks", { checks: outcome.optionalCheckFailures.join(", ") })}
    </p> : null}
  </>;
}

/** The Update card's own outcome, drawn in the card on every layout. */
function UpdateOutcome({ state, t }: { state: ViewState; t: TFunction }) {
  return <OutcomeLines outcome={state.updateOutcome} t={t} />;
}

function StepRow({ step, short, state, actions, t, managed }: { step: Step; short: string; state: ViewState; actions: ViewActions; t: TFunction; managed: boolean }) {
  const kind: IconKind = step.state === "pending" ? "pending" : step.state === "running" ? "running" : step.state === "done" ? "done" : "failed";
  const elapsed = step.state === "running" && step.startedAt ? state.now - Date.parse(step.startedAt) : step.durationMs;
  const label = stepLabel(step.name, short, t);
  let title = label;
  if (elapsed !== null && step.state !== "pending") title += ` · ${duration(elapsed, t)}`;
  if (step.state === "failed" && step.exitCode !== null) title += ` · ${t("selfUpdate.step.exit", { code: step.exitCode })}`;
  const id = `step-${step.name}`;
  const open = state.openLogs.has(id);
  const hasOutput = step.tail.length > 0;
  const tone = step.state === "pending" ? "text-muted" : step.state === "running" ? "font-semibold text-accent" : step.state === "failed" ? "font-semibold text-danger" : "text-primary";
  return (
    <li data-step={step.name} data-state={step.state} className="flex flex-col gap-1.5 py-1.5 [&+&]:border-t [&+&]:border-border">
      <div className="flex min-h-[22px] min-w-0 items-center gap-2">
        <Icon kind={kind} />
        <span title={title} className={`min-w-0 flex-1 truncate text-ui tabular-nums ${tone}`}>{title}</span>
        {hasOutput ? (
          <button type="button" data-action="toggle-log" aria-expanded={open} onClick={() => actions.toggleLog(id)} className={LINK}>
            {open ? t("selfUpdate.log.hide") : t("selfUpdate.log.show")}
          </button>
        ) : null}
      </div>
      {open && hasOutput ? (
        <div className="flex flex-col gap-1.5">
          <LogTail id={id} lines={step.tail} wrap={step.state === "failed"} label={t("selfUpdate.log.aria", { step: label, count: step.tail.length })} />
          {managed ? null : (
            <div className="flex justify-end">
              <a href={`/api/self-update/steps/${step.name}/log`} target="_blank" rel="noopener" className="text-label font-semibold text-accent no-underline hover:underline">{t("selfUpdate.log.full")}</a>
            </div>
          )}
        </div>
      ) : null}
    </li>
  );
}

/* What a restart would land on, as the last reading saw it (#2594). The
   installation answers first; until that reading lands nothing is said about
   the work, so it never reads as none. */
function WorkLine({ s, t }: { s: Snapshot; t: TFunction }) {
  const evidence = s.workEvidence;
  if (!evidence) return null;
  if (evidence.state === "pending") {
    return <p data-work="pending" className="m-0 flex items-center gap-2 text-ui text-secondary"><Icon kind="running" />{t("selfUpdate.work.pending")}</p>;
  }
  /* A reading that stopped at an unreadable journal counted only what it read
     before it stopped: no count is shown for it. */
  if (evidence.state === "unavailable" || !s.resumeWork || s.resumeWork.unreadable) {
    return <p data-work="unavailable" className={ERROR_LINE}>{t("selfUpdate.auto.block.unreadable", { detail: evidence.error ?? s.resumeWork?.unreadable ?? "" })}</p>;
  }
  const work = s.resumeWork;
  const parts = [t("selfUpdate.auto.block.turns", { count: work.turns }), t("selfUpdate.auto.block.stages", { count: work.stages }), t("selfUpdate.work.readAt", { time: clock(evidence.at) })];
  return <p data-work="ready" className="m-0 text-ui text-secondary tabular-nums">{parts.join(" · ")}</p>;
}

const NOTE = "m-0 text-ui text-secondary";
const ACTIONS = "flex flex-wrap justify-end gap-2";
const MACHINE_NOTE = "m-0 font-mono text-label text-muted [overflow-wrap:anywhere]";

/** What a managed install's last check found, where the heading names no
    verified revision: why Update is, or is not, offered. */
function ManagedSelection({ s, state, actions, t }: { s: Snapshot; state: ViewState; actions: ViewActions; t: TFunction }) {
  const selection = s.managedUpdate;
  const settled = s.check.state !== "checking" && s.check.state !== "failed" ? selection : undefined;
  if (!settled) {
    return <p className={NOTE}>{s.check.state === "checking" ? t("selfUpdate.status.checking", { branch: `origin/${s.meta.branch}` })
      : s.check.state === "failed" ? t("selfUpdate.update.lastCheckFailed") : t("selfUpdate.update.runCheck")}</p>;
  }
  if (settled.state === "ready") return <p data-selection="ready" className={NOTE}>{t("selfUpdate.managed.installs", { target: targetText(settled.target.short, settled.target.version || null) })}</p>;
  if (settled.state === "measuring") return <p data-selection="measuring" className={NOTE}>{t("selfUpdate.managed.measuring")}</p>;
  if (settled.state === "up-to-date") return <p data-selection="up-to-date" className={NOTE}>{t("selfUpdate.managed.upToDate")}</p>;
  /* The later of the schedule and GitHub's own reset: an earlier check cannot succeed. */
  const due = settled.state === "unavailable" ? [settled.nextAt, s.check.nextPollAt].filter((value): value is string => Boolean(value)).sort().at(-1) : undefined;
  const reason: MessageKey = settled.state === "none" ? "selfUpdate.managed.none"
    : settled.state === "unavailable" && settled.source === "github" ? "selfUpdate.managed.unavailableGithub" : "selfUpdate.managed.unavailable";
  const open = state.openLogs.has("selection");
  return (
    <div data-selection={settled.state} className="flex flex-col gap-1">
      <p className={settled.state === "none" ? "m-0 text-ui text-warning" : NOTE}>{t(reason)}</p>
      {due ? <p className={NOTE}>{t("selfUpdate.status.nextCheck", { time: clock(due) })}</p> : null}
      {/* The server's own words are English machine output: they wait behind the log toggle. */}
      {settled.detail ? (
        <button type="button" data-action="toggle-log" aria-expanded={open} onClick={() => actions.toggleLog("selection")} className={`${LINK} self-start`}>
          {t(open ? "selfUpdate.log.hide" : "selfUpdate.log.show")}
        </button>
      ) : null}
      {settled.detail && open ? <p data-selection-detail="" className={MACHINE_NOTE}>{settled.detail}</p> : null}
    </div>
  );
}

function UpdateSection({ s, state, actions, t }: { s: Snapshot; state: ViewState; actions: ViewActions; t: TFunction }) {
  const update = s.update;
  const managed = s.mode === "managed";
  const branch = `origin/${s.meta.branch}`;
  const offered = offeredRevision(s);
  const freshTarget = offered && offered.sha !== update.target ? offered : null;
  const heading = (text: string) => <h2 className="m-0 min-w-0 text-body font-semibold leading-tight text-primary">{text}</h2>;
  const steps = (short: string, list: Step[]) => (
    <ol className="m-0 flex list-none flex-col p-0">
      {list.map((step) => <StepRow key={step.name} step={step} short={short} state={state} actions={actions} t={t} managed={managed} />)}
    </ol>
  );

  if (update.state === "idle" || (update.state === "done" && freshTarget)) {
    if (!offered) {
      if (managed && s.managedUpdate && s.check.state !== "checking" && s.check.state !== "failed") {
        return (
          <section data-section="update" data-update="idle" className={`${CARD} ${s.managedUpdate.state === "none" ? EDGE.warning : ""}`}>
            {heading(t("selfUpdate.update.heading"))}
            <UpdateOutcome state={state} t={t} />
            <ManagedSelection s={s} state={state} actions={actions} t={t} />
          </section>
        );
      }
      const rebuildCheckout = s.mode === "checkout" && s.auto?.availability === "hand-managed" && s.check.relation === "equal";
      const copy = rebuildCheckout ? t("selfUpdate.update.rebuildNote") : s.check.state === "up-to-date"
        ? t(managed ? "selfUpdate.update.nothingToDeploy" : "selfUpdate.update.nothingToBuild", { sha: s.installed.short, branch })
        : s.check.state === "failed" ? t("selfUpdate.update.lastCheckFailed")
        : s.check.state === "checking" ? t("selfUpdate.status.checking", { branch })
        : t("selfUpdate.update.runCheck");
      return (
        <section data-section="update" data-update="idle" className={CARD}>
          {heading(t("selfUpdate.update.heading"))}
          <UpdateOutcome state={state} t={t} />
          <p className="m-0 text-ui text-secondary">{copy}</p>
          {rebuildCheckout ? <Button action="update" tone="primary" label={t("selfUpdate.update.rebuildCheckout")} onClick={actions.update} disabled={s.busy !== null || state.pending.has("update")} /> : null}
        </section>
      );
    }
    const target = offered;
    const newer = managed && s.managedUpdate?.state === "ready" ? s.managedUpdate.newer : null;
    /* A published package that names no revision cannot be verified, so it is
       named and installed with its package manager. */
    if (s.mode === "package" && !target.sha) {
      return (
        <section data-section="update" data-update="package-manual" className={CARD}>
          {heading(t("selfUpdate.update.to", { target: target.version }))}
          <UpdateOutcome state={state} t={t} />
          <p className="m-0 text-ui text-secondary">{t("selfUpdate.update.packageManual")}</p>
        </section>
      );
    }
    return (
      <section data-section="update" data-update="available" className={CARD}>
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
          {heading(t("selfUpdate.update.to", { target: targetText(target.short, target.version || null) }))}
          <div className="flex justify-end max-sm:w-full">
            <Button action="update" tone="primary" label={t("selfUpdate.update.button")} onClick={actions.update} disabled={s.busy !== null || state.pending.has("update")} />
          </div>
        </div>
        <UpdateOutcome state={state} t={t} />
        {newer ? <p data-newer={newer.state} className={NOTE}>{t(newer.state === "measuring" ? "selfUpdate.managed.newerMeasuring" : "selfUpdate.managed.newerFailed", { sha: newer.revision.short })}</p> : null}
        <p className="m-0 text-ui text-secondary">{t(managed ? "selfUpdate.update.noteManaged" : s.action ? "selfUpdate.update.note" : "selfUpdate.update.noteApply")}</p>
        {s.mode === "package" ? <p data-note="package-manual" className="m-0 text-ui text-secondary">{t("selfUpdate.update.packageManual")}</p> : null}
        <WorkLine s={s} t={t} />
        {steps(target.short, update.steps.map((step) => ({ ...step, state: "pending", tail: [], durationMs: null, startedAt: null })))}
      </section>
    );
  }

  const short = update.targetShort ?? "";
  const target = targetText(short, update.targetVersion);
  const elapsed = update.startedAt ? (update.finishedAt ? Date.parse(update.finishedAt) : state.now) - Date.parse(update.startedAt) : 0;

  if (update.state === "running") {
    return (
      <section data-section="update" data-update="running" className={`${CARD} ${EDGE.accent}`}>
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
          {heading(t("selfUpdate.update.to", { target }))}
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-ui font-semibold text-accent">
            <Icon kind="running" />
            {t("selfUpdate.update.progress", { n: runningStepNumber(update.steps), total: update.steps.length })}
          </span>
        </div>
        <UpdateOutcome state={state} t={t} />
        {update.trigger === "auto" ? <p className="m-0 text-ui text-secondary">{t("selfUpdate.auto.started")}</p> : null}
        {steps(short, update.steps)}
      </section>
    );
  }
  if (update.state === "done") {
    return (
      <section data-section="update" data-update="done" className={`${CARD} ${EDGE.success}`}>
        {heading(t("selfUpdate.update.updatedTo", { target }))}
        <UpdateOutcome state={state} t={t} />
        {update.trigger === "auto" ? <p className="m-0 text-ui text-secondary">{t("selfUpdate.auto.started")}</p> : null}
        <p data-outcome="done" className="m-0 rounded-[8px] bg-success-soft px-2.5 py-2 text-ui text-success">
          {t(managed ? "selfUpdate.update.deployed" : "selfUpdate.update.built", { sha: short, duration: duration(elapsed, t) })} {appliedCopy(s, short, t)}
        </p>
        {steps(short, update.steps)}
      </section>
    );
  }
  const agent = s.updateAgent;
  const liveAgent = agent?.live === true;
  const blocked = s.busy !== null || state.pending.has("update") || state.pending.has("agent");
  /* Managed Update takes the newest verified revision at the press, so it is
     offered while one is selected, and before any check has said. */
  const offersUpdate = managed && (!s.managedUpdate || s.managedUpdate.state === "ready");
  /* While an agent works on this update, opening it is the one primary action. */
  const lead = liveAgent ? "secondary" : "primary";
  const agentNote = agent ? <p data-agent={liveAgent ? "live" : "offered"} className={NOTE}>{t(liveAgent ? "selfUpdate.agent.liveNote" : "selfUpdate.agent.note")}</p> : null;
  const agentButton = agent ? <Button action="update-agent" tone={liveAgent ? "primary" : "secondary"} label={t(liveAgent ? "selfUpdate.agent.open" : "selfUpdate.agent.start")} onClick={actions.updateAgent} disabled={blocked} /> : null;
  const updateButton = offersUpdate ? <Button action="update" tone={lead} label={t("selfUpdate.update.button")} onClick={actions.update} disabled={blocked || s.check.state === "checking"} /> : null;

  /* A request the host stopped while its revision was still being checked is
     history: no red, and nothing restarts it. The card names that revision
     apart from the one Update installs. */
  if (managed && update.state === "failed" && update.retryReason === "artifact-evidence") {
    return (
      <section data-section="update" data-update="held" className={CARD}>
        {heading(t("selfUpdate.held.title"))}
        <p data-held="" className={NOTE}>{t("selfUpdate.held.reason", { target })}</p>
        <ManagedSelection s={s} state={state} actions={actions} t={t} />
        {liveAgent ? agentNote : null}
        {liveAgent || offersUpdate ? (
          <div className={ACTIONS}>
            {liveAgent ? agentButton : null}
            {updateButton}
          </div>
        ) : null}
        <UpdateOutcome state={state} t={t} />
      </section>
    );
  }
  const failed = update.steps.find((step) => step.state === "failed") ?? update.steps[0]!;
  const remoteMoved = !managed && failed.failure?.kind === "remote-moved";
  const failedName = stepName(failed.name, t);
  const cause = stepFailureText(failed, t);
  const retryGuidance = managed ? managedRetryText(failed, t) : undefined;
  const copy = managed
    ? t(update.rollback === "running" ? "selfUpdate.update.rollbackPending" : update.rolledBack ? "selfUpdate.update.rolledBack" : "selfUpdate.update.failedManaged", { step: failedName, duration: duration(elapsed, t) })
    : t(failed.name === "switch" ? update.rolledBack ? "selfUpdate.update.rolledBackApply" : "selfUpdate.update.failedApply"
      : "selfUpdate.update.failed", { step: failedName, duration: duration(elapsed, t) });
  /* The heading already names the failed revision: when Update would install
     that same one, it is not named again. */
  const sameRevision = s.check.state !== "checking" && s.check.state !== "failed"
    && s.managedUpdate?.state === "ready" && s.managedUpdate.target.sha === update.target;
  return (
    <section data-section="update" data-update="failed" className={`${CARD} ${EDGE.danger}`}>
      {update.trigger === "auto" ? <p className="m-0 text-ui text-secondary">{t("selfUpdate.auto.started")}</p> : null}
      {heading(t("selfUpdate.update.failedTitle", { target }))}
      <div data-outcome="failed" className="flex flex-col gap-1 rounded-[8px] bg-danger-soft px-2.5 py-2 text-ui text-danger">
        <p className="m-0">{copy}</p>
        {cause ? <p data-cause="" className="m-0 font-mono text-label [overflow-wrap:anywhere]">{cause}</p> : null}
        {retryGuidance ? <p data-retry-guidance="" className="m-0 text-label [overflow-wrap:anywhere]">{retryGuidance}</p> : null}
      </div>
      {managed && !sameRevision ? <ManagedSelection s={s} state={state} actions={actions} t={t} /> : null}
      {agentNote}
      {!managed || offersUpdate || agent ? (
        <div data-failed-actions="" className={ACTIONS}>
          {liveAgent ? agentButton : null}
          {updateButton}
          {!managed && freshTarget ? <Button action="update-checked" tone={lead} label={t("selfUpdate.update.checkedTarget", { target: freshTarget.short })} onClick={actions.update} disabled={blocked} /> : null}
          {remoteMoved && !freshTarget ? <Button action="check-failed" tone={lead} label={t("selfUpdate.update.checkAgain")} onClick={actions.check} disabled={s.busy !== null || s.check.state === "checking" || state.pending.has("check")} /> : null}
          {!managed && !remoteMoved ? <Button action="retry" tone={freshTarget ? "secondary" : lead} label={t("selfUpdate.update.retryFrom", { step: failedName })} onClick={actions.retry} disabled={blocked} /> : null}
          {liveAgent ? null : agentButton}
        </div>
      ) : null}
      <UpdateOutcome state={state} t={t} />
      {steps(short, update.steps)}
    </section>
  );
}

function AutoSection({ s, state, actions, t, locale }: { s: Snapshot; state: ViewState; actions: ViewActions; t: TFunction; locale: "en" | "uk" }) {
  const auto = s.auto;
  const names = useBlockerNames();
  if (!auto) return null;
  const available = auto.availability === "available";
  const failed = auto.off?.stage === "build" ? s.update.steps.find((step) => step.state === "failed") : null;
  const offReason = failed ? `${stepName(failed.name, t)}: ${stepFailureText(failed, t) ?? auto.off!.reason}` : auto.off?.reason ?? "";
  const phase = auto.off ? t(s.mode === "managed" ? "selfUpdate.auto.offReasonManaged" : "selfUpdate.auto.offReason", { reason: offReason, sha: auto.target?.short ?? auto.off.target.slice(0, 7) })
    : auto.enabled && auto.deferred ? t(auto.deferred.reason === "candidate-retry" ? "selfUpdate.status.nextCheck" : "selfUpdate.auto.deferred", { time: clock(auto.deferred.until) })
    : auto.phase === "waiting" ? t(s.mode === "managed" ? "selfUpdate.auto.waitingManaged" : "selfUpdate.auto.waiting", { sha: auto.target?.short ?? "" })
    : auto.phase === "building" ? t("selfUpdate.auto.building", { sha: auto.target?.short ?? "" })
    : auto.phase === "deploying" ? t("selfUpdate.auto.deploying", { sha: auto.target?.short ?? "" })
    : auto.phase === "restarting-web" ? t("selfUpdate.auto.restartingWeb", { sha: auto.target?.short ?? "" })
    : auto.phase === "restarting-host" ? t("selfUpdate.auto.restartingHost", { sha: auto.target?.short ?? "" })
    : auto.phase === "not-green" ? t("selfUpdate.auto.notGreen", { sha: auto.target?.short ?? "", reason: auto.green?.detail ?? auto.green?.state ?? "" })
    : auto.phase === "checks" ? t("selfUpdate.auto.checking", { sha: auto.target?.short ?? "" })
    : t(auto.enabled ? s.mode === "managed" ? "selfUpdate.auto.readyManaged" : "selfUpdate.auto.ready"
      : s.mode === "managed" ? "selfUpdate.auto.disabledManaged" : "selfUpdate.auto.disabled");
  const blockers = auto.blockers;
  const drainKey: MessageKey = auto.drain?.state !== "overran" ? "selfUpdate.auto.drain.draining"
    : auto.drain.choice === "keep-waiting" ? "selfUpdate.auto.drain.keptWaiting"
    : auto.drain.choice === "deploy-now" ? "selfUpdate.auto.drain.deployChosen" : "selfUpdate.auto.drain.overran";
  return (
    <section data-section="auto" className={CARD}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-body font-semibold text-primary">{t("selfUpdate.auto.heading")}</h2>
        <Button action="toggle-auto" label={t(auto.enabled ? "selfUpdate.auto.turnOff" : "selfUpdate.auto.turnOn")} onClick={actions.toggleAuto}
          disabled={state.pending.has("auto") || (!available && !auto.enabled)} />
      </div>
      <p className="m-0 text-ui text-secondary">{available || auto.off || auto.phase === "deploying" ? phase : t(`selfUpdate.auto.unavailable.${auto.availability}` as MessageKey)}</p>
      {auto.enabled && blockers && auto.phase === "waiting" && !auto.decision ? (
        <ul data-auto-blockers className="m-0 list-disc pl-5 text-ui text-secondary [overflow-wrap:anywhere]">
          {blockerRows(blockers, names, t).map((row) => <li key={row.key}>{row.text}</li>)}
          {blockers.operatorActiveAt ? <li>{t("selfUpdate.auto.block.operator")}</li> : null}
          {blockers.busy ? <li>{t(blockers.busyReason ? `selfUpdate.auto.busy.${blockers.busyReason}` as MessageKey : "selfUpdate.auto.block.busy")}</li> : null}
          {blockers.memoryMb !== null ? <li>{t("selfUpdate.auto.block.memory", { mb: Math.floor(blockers.memoryMb) })}</li> : null}
          {blockers.unreadable ? <li>{t("selfUpdate.auto.block.unreadable", { detail: blockers.unreadable })}</li> : null}
        </ul>
      ) : null}
      {/* A pending decision carries the list and the choice; once it is answered the line below says what was chosen. */}
      {auto.decision ? <AutoDrainDecision key={auto.decision.id} decision={auto.decision} /> : null}
      {auto.enabled && auto.drain && !auto.decision ? <p className="m-0 text-ui text-secondary" data-drain-state={auto.drain.state} data-drain-choice={auto.drain.choice}>
        {t(drainKey, { time: `${day(auto.drain.at, locale)} ${clock(auto.drain.at)}` })}
      </p> : !auto.decision && auto.phase === "waiting" && auto.longWait ? <p className="m-0 text-ui text-warning">{t("selfUpdate.auto.longWait")}</p> : null}
      {s.mode === "checkout" && auto.target?.short && (s.serving.web?.short !== auto.target.short || s.serving.runtimeHost?.short !== auto.target.short) ? (
        <p className="m-0 text-ui text-secondary">{t("selfUpdate.auto.serving", { web: s.serving.web?.short ?? "—", host: s.serving.runtimeHost?.short ?? "—", built: auto.target.short })}</p>
      ) : null}
      {s.history?.length ? (
        <details>
          <summary className="cursor-pointer text-ui font-semibold">{t("selfUpdate.auto.history")}</summary>
          <ol className="m-0 mt-2 flex list-none flex-col gap-1 p-0 text-label text-secondary">
            {s.history.map((entry, index) => <li key={`${entry.at}-${index}`}>{entry.kind === "auto-on" || entry.kind === "auto-off"
              /* A switch of the setting: who made it and when. */
              ? <>{t(`selfUpdate.auto.history.${entry.kind}`)} · {t(entry.by === "seat" ? "selfUpdate.auto.bySeat" : "selfUpdate.auto.byOperator")} · {day(entry.at, locale)} {clock(entry.at)}</>
              : <>{t(`selfUpdate.auto.history.${entry.kind}`)} · {entry.target.slice(0, 7)} · {t(entry.by === "auto" ? "selfUpdate.auto.byAuto" : "selfUpdate.auto.byOperator")} · {t(`selfUpdate.auto.outcome.${entry.outcome}`)}</>}</li>)}
          </ol>
        </details>
      ) : null}
    </section>
  );
}

/* Raised over the expand's grown hit area, which reaches into the lines
   around it: a tap on a link always opens the link. */
const INLINE_LINK = "relative z-[1] rounded-[2px] text-accent underline decoration-accent/40 underline-offset-2 hover:decoration-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";
/* Inline in the item's line; the hit area grows past the text, more on touch. */
const ENTRY_TOGGLE = "relative whitespace-nowrap rounded-[4px] text-label font-semibold text-accent before:absolute before:-inset-x-1.5 before:-inset-y-1 before:content-[''] pointer-coarse:before:-inset-y-2.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";

/** Changelog markup as elements (`changelogMarkup.ts`). Text only ever
    becomes a text node, and a link opens its PR or issue in a new tab. */
function Inlines({ nodes }: { nodes: readonly Inline[] }): ReactNode {
  return nodes.map((node, index) => {
    switch (node.kind) {
      case "text": return <Fragment key={index}>{node.text}</Fragment>;
      case "code": return <code key={index} className="rounded-[4px] border border-border bg-sunken px-[3px] font-mono text-[0.92em]">{node.text}</code>;
      case "strong": return <strong key={index} className="font-semibold"><Inlines nodes={node.children} /></strong>;
      case "em": return <em key={index}><Inlines nodes={node.children} /></em>;
      case "link": return <a key={index} href={node.href} target="_blank" rel="noopener noreferrer" title={node.href} className={INLINE_LINK}><Inlines nodes={node.children} /></a>;
    }
  });
}

/** One changelog item: its bold lead (or first sentence), and the rest
    behind its own expand, so nothing is cut inside a span. */
function ChangelogItem({ text, t }: { text: string; t: TFunction }) {
  const [open, setOpen] = useState(false);
  const { lead, rest, cut } = useMemo(() => splitItem(parseInline(text)), [text]);
  const more = rest.length > 0;
  return (
    <li data-entry={open ? "open" : more ? "collapsed" : "whole"} className="[overflow-wrap:anywhere]">
      <Inlines nodes={lead} />
      {more && open ? <Inlines nodes={rest} /> : null}
      {more && !open && cut ? "…" : null}
      {more ? (
        <>
          {" "}
          <button type="button" data-action="toggle-entry" aria-expanded={open} onClick={() => setOpen((value) => !value)} className={ENTRY_TOGGLE}>
            {t(open ? "selfUpdate.changes.collapse" : "selfUpdate.changes.expand")}
          </button>
        </>
      ) : null}
    </li>
  );
}

function ChangesSection({ s, t }: { s: Snapshot; t: TFunction }) {
  /* A managed install lists what the verified revision brings, up to it. */
  const delta = s.mode !== "managed" ? s.check.delta : s.managedUpdate?.state === "ready" ? s.managedUpdate.delta : null;
  if (!delta || s.check.state !== "update-available") return null;
  const { summary } = delta;
  const commits = t("selfUpdate.changes.commits", { count: summary.commitCount });
  const line = summary.entryCount === 0
    ? `${commits} · ${t("selfUpdate.changes.none")}`
    : `${commits} · ${t("selfUpdate.changes.entries", { count: summary.entryCount })} (${summary.counts.map((entry) => `${entry.count} ${entry.type}`).join(", ")})`;
  const shown = delta.commits.slice(0, 20);
  return (
    <section data-section="changes" aria-label={t("selfUpdate.changes.heading")} className={CARD}>
      <div>
        <h2 className="m-0 text-body font-semibold leading-tight text-primary">{t("selfUpdate.changes.heading")}</h2>
        <p data-summary="" className="m-0 mt-1 text-label text-muted">{line}</p>
      </div>
      {summary.groups.length > 0 ? (
        <div className="flex flex-col gap-2">
          {summary.groups.map((group) => (
            <div key={group.type}>
              <h3 className="m-0 mt-1 text-label font-semibold text-secondary">{group.type}</h3>
              <ul className="m-0 flex list-disc flex-col gap-1 pl-4 text-ui text-primary marker:text-muted">
                {group.items.map((item, index) => <ChangelogItem key={`${index}:${item}`} text={item} t={t} />)}
              </ul>
              {group.more > 0 ? <p className="m-0 text-label text-muted">{t("selfUpdate.changes.more", { count: group.more })}</p> : null}
            </div>
          ))}
        </div>
      ) : null}
      <div>
        <h3 className="m-0 mt-1 text-label font-semibold text-secondary">{t("selfUpdate.changes.commitList")}</h3>
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
          {shown.map((commit, index) => (
            <li key={`${commit.short}-${index}`} className="flex min-w-0 gap-2.5 text-ui">
              <span data-commit="" className="shrink-0 pt-px font-mono text-label text-muted">{commit.short}</span>
              <span title={commit.subject} className="min-w-0 truncate text-primary">{commit.subject}</span>
            </li>
          ))}
        </ul>
        {delta.commits.length > shown.length ? <p className="m-0 text-label text-muted">{t("selfUpdate.changes.more", { count: delta.commits.length - shown.length })}</p> : null}
      </div>
    </section>
  );
}

/** One line of facts, dot-separated; a line that does not fit ends in an
    ellipsis instead of wrapping a lone separator onto the next line. */
function Facts({ lines }: { lines: (ReactNode | null)[][] }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 text-ui tabular-nums text-secondary">
      {lines.map((line, row) => {
        const parts = line.filter((part) => part !== null);
        if (parts.length === 0) return null;
        return (
          <p key={row} className="m-0 min-w-0 truncate">
            {parts.map((part, index) => (
              <span key={index}>
                {index > 0 ? <span aria-hidden="true" className="mx-1.5 text-muted">·</span> : null}
                {part}
              </span>
            ))}
          </p>
        );
      })}
    </div>
  );
}

function ProcessBlock({ s, role, state, actions, t }: { s: Snapshot; role: "web" | "runtimeHost"; state: ViewState; actions: ViewActions; t: TFunction }) {
  const status = s.processes[role];
  const isHost = role === "runtimeHost";
  const managed = s.mode === "managed";
  const busyKey = isHost ? "restart-runtime-host" : "restart-web";
  const acting = s.busy === busyKey || state.pending.has(busyKey);
  const blocked = s.busy !== null || state.pending.has(busyKey);
  const target = s.update.targetShort ?? s.installed.short;

  const pid = status.pid !== null ? <span className="whitespace-nowrap">PID <span className="font-mono">{status.pid}</span></span> : null;
  const where = isHost
    ? (status.socket ? <span className="whitespace-nowrap font-mono">{status.socket.split("/").pop()}</span> : null)
    : (status.port !== null ? <span className="whitespace-nowrap">{t("selfUpdate.process.port", { port: status.port })}</span> : null);
  const up = status.startedAt ? t("selfUpdate.process.up", { duration: duration(state.now - Date.parse(status.startedAt), t) }) : null;
  const checked = status.lastHealthAt ? t("selfUpdate.process.checked", { time: clock(status.lastHealthAt, true) }) : null;
  const errorText = processErrorText(status.error, role, t);

  let body: ReactNode;
  if (status.state === "healthy") {
    body = <Facts lines={[[pid, where], [up, checked]]} />;
  } else if (status.state === "stopping") {
    body = <p className="m-0 text-ui tabular-nums text-primary">{t(isHost ? "selfUpdate.process.stoppingHost" : "selfUpdate.process.stoppingWeb", { pid: status.pid ?? "…" })}</p>;
  } else if (status.state === "starting") {
    const copy = managed
      ? t(isHost ? "selfUpdate.process.handingOverHost" : "selfUpdate.process.switchingWeb", { sha: target })
      : isHost ? t("selfUpdate.process.startingHost") : t("selfUpdate.process.startingWeb", { port: status.port ?? "…" });
    body = (
      <>
        <p className="m-0 text-ui tabular-nums text-primary">{copy}</p>
        {pid ? <Facts lines={[[pid, where]]} /> : null}
      </>
    );
  } else if (status.state === "failed") {
    body = pid ? <Facts lines={[[pid, where], [checked]]} /> : null;
  } else {
    body = <p className="m-0 text-ui text-primary">{t("selfUpdate.process.notRunning")}</p>;
  }

  /* Once an update is built and published, a process started earlier serves
     the previous release until it restarts. Never mid-build: the installed
     release moves only when a build is ready. */
  const stale = !managed && status.revision && status.pid !== null && s.installed.short
    && status.revision !== s.installed.short && status.state !== "stopping";

  const running = status.pid !== null;
  const label = running ? (isHost ? t("selfUpdate.action.restartHost") : t("selfUpdate.action.restartWeb")) : (isHost ? t("selfUpdate.action.startHost") : t("selfUpdate.action.startWeb"));
  const otherTitle = s.busy && s.busy !== busyKey ? t("selfUpdate.otherAction") : undefined;
  const disabled = blocked || status.state === "stopping" || status.state === "starting";

  let action: ReactNode = null;
  if (managed || s.meta.maintenanceRestart === false || wholeInstallationPending(s)) {
    action = null;
  } else if (isHost && state.armed && !acting) {
    action = (
      <div role="alertdialog" aria-label={t("selfUpdate.confirm.aria")} data-confirm="" className="flex flex-col gap-2.5 rounded-[8px] border border-warning bg-warning-soft p-3 text-ui text-primary">
        <p className="m-0">{t("selfUpdate.confirm.text")}</p>
        <div className="flex flex-wrap gap-2 max-sm:flex-col">
          <Button action="confirm-host" tone="warningPrimary" label={t("selfUpdate.confirm.go")} onClick={actions.confirmHost} disabled={blocked} />
          <Button action="cancel-host" label={t("selfUpdate.confirm.cancel")} onClick={actions.cancelHost} />
        </div>
      </div>
    );
  } else if (isHost) {
    /* A stopped or failed host supervises nobody, so starting it drops
       nothing and asks nothing. */
    action = (
      <div className="flex justify-end">
        <Button action={running ? "arm-host" : "start-host"} tone="warning" label={label} onClick={running ? actions.armHost : actions.confirmHost} disabled={disabled} title={otherTitle} />
      </div>
    );
  } else {
    action = (
      <div className="flex justify-end">
        <Button action="restart-web" label={label} onClick={actions.restartWeb} disabled={disabled} title={otherTitle} />
      </div>
    );
  }

  const edge = status.state === "failed" ? EDGE.danger : isHost ? EDGE.warning : "";
  return (
    <section data-section={isHost ? "host" : "web"} data-process-state={status.state} aria-label={t(isHost ? "selfUpdate.process.host" : "selfUpdate.process.web")} className={`${CARD} ${edge}`}>
      <div className="flex min-w-0 items-center justify-between gap-3">
        <h2 className="m-0 min-w-0 truncate text-body font-semibold leading-tight text-primary">{t(isHost ? "selfUpdate.process.host" : "selfUpdate.process.web")}</h2>
        <Badge state={status.state} t={t} />
      </div>
      {isHost ? (
        <p className="m-0 flex items-start gap-2 text-ui text-warning">
          <Icon kind="warning" className="mt-0.5" />
          <span>{t(managed ? "selfUpdate.process.hostWarningManaged" : "selfUpdate.process.hostWarning")}</span>
        </p>
      ) : !managed ? <p className="m-0 text-ui text-warning">{t("selfUpdate.process.webWarning")}</p> : null}
      {body}
      {errorText ? (
        <p data-error="process" className={status.state === "failed" ? ERROR_LINE : "m-0 rounded-[8px] bg-warning-soft px-2 py-1.5 text-label text-warning [overflow-wrap:anywhere]"}>{errorText}</p>
      ) : null}
      {stale ? <p data-stale="" className="m-0 rounded-[8px] bg-accent-soft px-2 py-1.5 text-ui text-primary">{t(wholeInstallationPending(s) ? "selfUpdate.process.staleInstallation" : "selfUpdate.process.stale", { old: status.revision!, new: s.installed.short })}</p> : null}
      {action}
    </section>
  );
}

function Footer({ s, live, t }: { s: Snapshot; live: Live; t: TFunction }) {
  const liveText = live === "sse" ? t("selfUpdate.footer.live") : live === "polling" ? t("selfUpdate.footer.polling") : t("selfUpdate.footer.connecting");
  return (
    <footer className="flex flex-wrap gap-x-3 gap-y-1 px-1 text-label text-muted">
      <span className={live === "polling" ? "text-warning" : ""}>{liveText}</span>
      {s.mode === "checkout" && s.meta.checkout ? (
        <span className="[overflow-wrap:anywhere]">{t("selfUpdate.footer.checkout", { path: "" })}<span className="font-mono">{s.meta.checkout}</span></span>
      ) : null}
      {s.mode === "managed" ? <span>{t("selfUpdate.footer.managed")}</span> : null}
      {s.mode !== "unsupported" ? <span>{t("selfUpdate.footer.every", { minutes: s.meta.pollMinutes })}</span> : null}
    </footer>
  );
}

/** The install action's card. A confirmed Restart launcher relaunches the
    Viewer, and the snapshot that answers afterwards carries no action: the
    relaunch-capable launcher needs none. The card the person pressed in then
    stays for as long as it holds the answer (the optional CI checks that
    failed for the build it started), without the action's own text and
    button, so that answer does not vanish with the action beside the new-
    version banner. */
function InstallActionCard({ s, actions, state, t }: { s: Snapshot; actions: ViewActions; state: ViewState; t: TFunction }) {
  const action = s.action;
  const outcome = state.installOutcome;
  if (!action && !outcome?.error && !outcome?.optionalCheckFailures?.length) return null;
  return <section data-section="install-action" className={CARD}>
    <OutcomeLines outcome={outcome} t={t} />
    {action ? <>
      <p className="m-0 text-ui text-secondary">{t(action.terminalEveryUpdate ? "selfUpdate.action.restart-terminal-windows" : `selfUpdate.action.${action.id}`, { unit: action.unit ?? "" })}</p>
      {action.command ? <code className="text-label text-primary [overflow-wrap:anywhere] whitespace-pre-wrap">{action.command}</code> : null}
      {action.button ? <Button action="install-action" tone="primary" disabled={state.pending.has("install-action")}
        label={t(`selfUpdate.actionButton.${action.id}` as MessageKey)} onClick={action.id === "update-first" ? actions.update : () => actions.installAction?.()} /> : null}
    </> : null}
  </section>;
}

export function SelfUpdateView({ snapshot: s, live, state, actions }: { snapshot: Snapshot; live: Live; state: ViewState; actions: ViewActions }) {
  const { t, locale } = useLocale();
  const updateFailed = s.update.state === "failed";
  if (s.selfUpdateDisabled) return (
    <section data-section="updates-disabled" role="status" className={CARD}>
      <h2 className="m-0 text-body font-semibold text-primary">{t("selfUpdate.disabled.title")}</h2>
      <p className="m-0 text-ui text-secondary">{t("selfUpdate.refusal.updates-disabled")}</p>
    </section>
  );
  const banner = state.waitingForWeb
    ? <p data-banner="waiting" role="status" className="m-0 flex items-center gap-2 rounded-[8px] bg-accent-soft px-3 py-2 text-ui text-primary"><Icon kind="running" />{t("selfUpdate.reconnect.waiting")}</p>
    : state.reloadTo
      ? (
        <div data-banner="reload" role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] bg-accent-soft px-3 py-2 text-ui text-primary">
          <span className="min-w-0">{t("selfUpdate.reconnect.newVersion", { sha: state.reloadTo })}</span>
          <Button action="reload" tone="primary" label={t("selfUpdate.reconnect.reload")} onClick={actions.reload} />
        </div>
      )
      : null;
  if (s.mode === "unsupported") {
    return (
      <div data-mode="unsupported" className="flex flex-col gap-4 max-sm:gap-3">
        <section data-section="header" className={CARD}>
          <p data-unsupported={s.unsupportedReason ?? ""} className="m-0 text-ui text-secondary">{t(`selfUpdate.unsupported.${s.unsupportedReason ?? "no-launcher"}`)}</p>
        </section>
        <InstallActionCard s={s} actions={actions} state={state} t={t} />
        <Footer s={s} live={live} t={t} />
      </div>
    );
  }
  return (
    <div data-mode={s.mode} className="flex flex-col gap-4 max-sm:gap-3">
      {banner}
      <InstallActionCard s={s} actions={actions} state={state} t={t} />
      <Header s={s} state={state} actions={actions} t={t} locale={locale} />
      <AutoSection s={s} state={state} actions={actions} t={t} locale={locale} />
      {/* On phones process health comes before the update log tails. */}
      <div className="flex flex-col gap-4 max-sm:gap-3 min-[900px]:grid min-[900px]:grid-cols-[minmax(0,2fr)_minmax(0,1fr)] min-[900px]:items-start">
        <div className="contents min-[900px]:flex min-[900px]:min-w-0 min-[900px]:flex-col min-[900px]:gap-4">
          <div className={`${updateFailed ? "order-1" : "order-3"} flex min-w-0 flex-col gap-3 min-[900px]:order-none`}>
            <UpdateSection s={s} state={state} actions={actions} t={t} />
            {s.previousAttempt?.state === "failed" ? <section data-section="previous-attempt" className={`${CARD} ${EDGE.danger}`}>
              <p className="m-0 text-ui text-danger">{t("selfUpdate.update.previousFailed", { target: s.previousAttempt.targetShort ?? "" })}</p>
              {s.previousAttempt.steps.filter(step => step.state === "failed").map(step => <p key={step.name} className="m-0 text-label text-secondary [overflow-wrap:anywhere]">{stepFailureText(step, t)}</p>)}
            </section> : null}
          </div>
          <div className="order-4 min-w-0 empty:hidden min-[900px]:order-none"><ChangesSection s={s} t={t} /></div>
        </div>
        <div className="contents min-[900px]:flex min-[900px]:min-w-0 min-[900px]:flex-col min-[900px]:gap-4">
          <div className="order-1 min-w-0 min-[900px]:order-none"><ProcessBlock s={s} role="web" state={state} actions={actions} t={t} /></div>
          <div className="order-2 min-w-0 min-[900px]:order-none"><ProcessBlock s={s} role="runtimeHost" state={state} actions={actions} t={t} /></div>
        </div>
      </div>
      <Footer s={s} live={live} t={t} />
    </div>
  );
}
