"use client";

import { Check, ChevronDown } from "lucide-react";
import { Fragment, useId, useState, type ReactNode } from "react";

import { InstallCommand, useNarrowRows, type ProgramStateWords } from "@/components/onboarding/ProgramRowParts";
import { INSTALL_SOURCES, INSTALL_STEPS, installFolderLabel, installSourceHost, type InstallFailure, type InstallJobView, type InstallOffer, type InstallProgram, type InstallStep } from "@/lib/agentInstall/sources";
import { useLocale, type TFunction } from "@/lib/i18n";
import { agentInstallCommand, type HostPlatform } from "@/lib/onboarding/agentInstallCommands";

/**
 * What a program's row draws around the install job (docs/design/onboarding-v2.md
 * §3.2 and §4.3): the line that says what the button will do, the three named
 * steps while it runs, and after a failure the reason, the command to run by
 * hand and Details. The states and their words live here; the row places them.
 */

/** One program's share of the install read: how the host offers it, its job, and its two presses. */
export type RowInstall = {
  mode: InstallOffer["mode"];
  job: InstallJobView | null;
  /** A press is on its way, or a finished install is being looked up. */
  busy: boolean;
  start(): void;
  cancel(): void;
};

export type InstallPhase = "idle" | "installing" | "failed";

/** Where a program that is not installed stands. An install that ended well keeps its last step until the lookup that
    follows it has answered; a canceled one leaves the row as it was. */
export function installPhase(install: Pick<RowInstall, "job" | "busy">): InstallPhase {
  const state = install.job?.state;
  if (state === "running" || (state === "succeeded" && install.busy)) return "installing";
  return state === "failed" ? "failed" : "idle";
}

const seconds = (job: InstallJobView) => Math.floor(job.elapsedMs / 1000);

/** The sentence of a failure and what it is filled with: an installer that ended by itself names its exit code, one
    that never started changed nothing, and one that was ended has neither. */
function failureWords(failure: InstallFailure): { key: string; params?: Record<string, string | number> } {
  if (failure.code !== "installer_failed") return { key: failure.code };
  if (failure.exitCode !== null) return { key: "installer_failed", params: { code: failure.exitCode } };
  return { key: failure.started ? "installer_stopped" : "installer_not_started" };
}

type Key = Parameters<TFunction>[0];

/** The state line of a row whose install runs or has failed, and what its dot adds. */
export function installStateWords(job: InstallJobView, phase: Exclude<InstallPhase, "idle">, t: TFunction): ProgramStateWords {
  if (phase === "installing") {
    const step: InstallStep = job.state === "succeeded" ? "check" : job.step;
    return { words: t(`onboarding.install.now.${step}` as Key, { seconds: seconds(job) }), tone: "warn", note: t("onboarding.install.note.running") };
  }
  const cause = failureWords(job.failure ?? { code: "installer_failed", exitCode: null, started: true });
  /* The row says the reason in full right under this line, so in a narrow card the dot opens nothing. */
  return { words: t("onboarding.install.failed"), tone: "warn", note: t(`onboarding.install.cause.${cause.key}` as Key, cause.params), inline: null };
}

/** What the button will do, before the press: the source and the folder. */
export function InstallSourceLine({ program }: { program: InstallProgram }) {
  const { t } = useLocale();
  const source = INSTALL_SOURCES[program];
  const words = source.kind === "script"
    ? t("onboarding.install.from", { host: installSourceHost(source), folder: installFolderLabel(source) })
    : t("onboarding.install.fromPackage", { name: source.name });
  return <p data-onboarding-install-source={program} className="text-pretty text-ui text-secondary">{words}</p>;
}

const TOGGLE = "inline-flex h-8 shrink-0 items-center gap-1 rounded-[8px] px-2 text-ui font-semibold text-secondary hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 max-sm:h-11";

function DetailsToggle({ open, controls, onToggle }: { open: boolean; controls: string; onToggle: () => void }) {
  const { t } = useLocale();
  return (
    <button type="button" data-onboarding-install-details-toggle="" aria-expanded={open} aria-controls={controls} onClick={onToggle} className={TOGGLE}>
      <ChevronDown className={`h-3.5 w-3.5 transition-transform motion-reduce:transition-none ${open ? "rotate-180" : ""}`} aria-hidden />
      {t("onboarding.install.details")}
    </button>
  );
}

/** An address or a folder inside Details. It breaks only after a slash, the way the install command does, so a file name
    stays whole; a piece splits only when that piece alone is longer than the line (an inline-block is as wide as its
    text up to the line, and breaks anywhere inside only past that). Words apart from a path keep their spaces. */
function PathValue({ value }: { value: string }) {
  return (
    <code className="font-mono text-primary">
      {value.split(/(\s+)/).map((word, wordIndex) => /^\s*$/.test(word) ? word : (
        <Fragment key={wordIndex}>
          {word.split(/(?<=\/)(?=[^/])/).map((piece, index) => (
            <Fragment key={index}>
              {index > 0 ? <wbr /> : null}
              <span data-path-piece="" className="inline-block max-w-full [overflow-wrap:anywhere]">{piece}</span>
            </Fragment>
          ))}
        </Fragment>
      ))}
    </code>
  );
}

/** Details: the installer's address, the folder it installs into and the last lines of its own output. */
function InstallDetails({ id, job }: { id: string; job: InstallJobView }) {
  const { t } = useLocale();
  const details = job.details;
  if (!details) return null;
  return (
    <div id={id} data-onboarding-install-details="" className="flex min-w-0 flex-col gap-1.5 rounded-[8px] bg-sunken p-2 text-ui text-secondary">
      <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5">
        <dt>{t("onboarding.install.details.source")}</dt>
        <dd className="min-w-0"><PathValue value={details.source} /></dd>
        <dt>{t("onboarding.install.details.folder")}</dt>
        <dd className="min-w-0"><PathValue value={details.folder} /></dd>
      </dl>
      {details.log.length ? (
        <pre aria-label={t("onboarding.install.details.log")} className="max-h-40 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere] font-mono text-primary"><code>{details.log.join("\n")}</code></pre>
      ) : <p>{t("onboarding.install.details.noLog")}</p>}
    </div>
  );
}

/** While an install runs: the three named steps, the current one marked, and a bar that claims no percentage. A finished
    step's part is the full tint, the current one's a lighter tint that pulses where motion is allowed (still lighter
    where it is not), and a pending one's the empty track. */
export function InstallProgress({ job }: { job: InstallJobView }) {
  const { t } = useLocale();
  const id = useId();
  const [open, setOpen] = useState(false);
  /* A third of a narrow card is under 100 px, less than a long word of a label: there the steps stand one under another,
     each with its own bar. */
  const narrow = useNarrowRows();
  const current = job.state === "succeeded" ? INSTALL_STEPS.length - 1 : INSTALL_STEPS.indexOf(job.step);
  return (
    <div data-onboarding-install-progress={job.program} className="flex min-w-0 flex-col gap-1.5">
      {/* Each step stands over its own part of the bar: in a third of the row where it is wide, and in a row of its own
          where it is narrow, so a label always stands over the part that belongs to it. */}
      <ol className={`min-w-0 text-ui ${narrow ? "flex flex-col gap-2" : "grid grid-cols-3 gap-x-4"}`}>
        {INSTALL_STEPS.map((step, index) => {
          const state = index < current ? "done" : index === current ? "current" : "todo";
          return (
            <li key={step} data-install-step={step} data-install-step-state={state} aria-current={state === "current" ? "step" : undefined} className={`flex min-w-0 flex-col gap-1.5 ${state === "current" ? "font-semibold text-primary" : "text-secondary"}`}>
              <span className="flex min-w-0 items-start gap-1.5">
                <span aria-hidden className="inline-grid h-4 w-4 shrink-0 place-items-center tabular-nums">{state === "done" ? <Check className="h-3.5 w-3.5" /> : index + 1}</span>
                <span data-install-step-label="" className="min-w-0 text-pretty">{t(`onboarding.install.step.${step}` as Key)}</span>
              </span>
              <span aria-hidden data-install-step-bar="" className={`h-1 rounded-full ${state === "done" ? "bg-warning" : state === "current" ? "skeleton-pulse bg-warning/40" : "bg-sunken"}`} />
            </li>
          );
        })}
      </ol>
      {job.details ? (
        <>
          <div><DetailsToggle open={open} controls={id} onToggle={() => setOpen((value) => !value)} /></div>
          {open ? <InstallDetails id={id} job={job} /> : null}
        </>
      ) : null}
    </div>
  );
}

/** After a failure: the reason, then the command to run by hand with Details on its line. */
export function InstallFailureBody({ program, job, platform }: { program: InstallProgram; job: InstallJobView; platform: HostPlatform }) {
  const { t } = useLocale();
  const id = useId();
  const [open, setOpen] = useState(false);
  const reason = failureWords(job.failure ?? { code: "installer_failed", exitCode: null, started: true });
  /* A system with no build has no command that would work either. */
  const manual = job.failure?.code !== "unsupported_platform";
  const toggle: ReactNode = job.details ? <DetailsToggle open={open} controls={id} onToggle={() => setOpen((value) => !value)} /> : null;
  return (
    <div data-onboarding-install-failure={job.failure?.code ?? ""} className="flex min-w-0 flex-col gap-1.5">
      <p data-onboarding-install-reason="" className="text-pretty text-ui text-primary">{t(`onboarding.install.failure.${reason.key}` as Key, reason.params)}</p>
      {manual ? <InstallCommand engine={program} install={agentInstallCommand(program, platform)} sentence={t("onboarding.install.orRun")} after={toggle} /> : <div>{toggle}</div>}
      {open ? <InstallDetails id={id} job={job} /> : null}
    </div>
  );
}
