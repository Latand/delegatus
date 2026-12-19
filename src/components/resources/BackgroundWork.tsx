"use client";

import { useLocale, type MessageKey } from "@/lib/i18n";
import type { BackgroundPass, BackgroundWork, BackgroundWorker } from "@/lib/maintenance/types";

import { fmtAgeWith } from "../utils";
import { fmtBytes } from "./fmtBytes";

type Translate = ReturnType<typeof useLocale>["t"];

const key = (name: string) => `resources.background.${name}` as MessageKey;

/** What a job's last result says, in words that tell each ending apart. */
export function passOutcomeText(pass: BackgroundPass, t: Translate): string {
  if (pass.outcome !== "done") return t(key(`outcome.${pass.outcome}`));
  // A scan or an account check removes nothing by design.
  if (pass.kind === "file-scan" || pass.kind === "account-migrations") return t(key("outcome.done"));
  if (pass.removed > 0) return pass.errors > 0
    ? t(key("outcome.removedErrors"), { n: pass.removed, errors: pass.errors }) : t(key("outcome.removed"), { n: pass.removed });
  return pass.errors > 0 ? t(key("outcome.errors"), { errors: pass.errors }) : t(key("outcome.nothing"));
}

function retryText(nextAt: string, now: number, t: Translate): string {
  const minutes = Math.max(1, Math.ceil((Date.parse(nextAt) / 1000 - now) / 60));
  return minutes < 90 ? t(key("nextMinutes"), { n: minutes }) : t(key("nextHours"), { n: Math.round(minutes / 60) });
}

function WorkerRows({ worker, now }: { worker: BackgroundWorker; now: number }) {
  const { t } = useLocale();
  const pass = (kind: string) => t(key(`pass.${kind}`));
  const usage = !worker.running ? t(key("idle"))
    : worker.cpuPercent === null || worker.rssBytes === null ? t(key("running"))
      : t(key("usage"), { cpu: Math.round(worker.cpuPercent), memory: fmtBytes(worker.rssBytes) });
  return (
    <li className="py-1" data-background-worker={worker.id} data-running={worker.running ? "true" : "false"}>
      <div className="flex items-baseline gap-2">
        <span className="min-w-0 flex-1 break-words text-[11px] font-semibold text-primary">{t(key(`worker.${worker.id}`))}</span>
        <span className="shrink-0 text-right text-[11px] tabular-nums text-muted" data-background-usage="">{usage}</span>
      </div>
      {worker.job && worker.id === "disk-cleanup" ? (
        <p className="break-words text-[10.5px] leading-snug text-muted">{t(key("now"), { pass: pass(worker.job) })}</p>
      ) : null}
      {worker.passes.map((row) => {
        const failed = row.outcome !== "done" || row.errors > 0 && row.removed === 0;
        return (
          <p key={row.kind} className={`break-words text-[10.5px] leading-snug ${failed ? "text-warning" : "text-muted"}`} data-background-pass={row.kind}>
            {[
              `${pass(row.kind)}: ${passOutcomeText(row, t)}`,
              fmtAgeWith(t, now - Date.parse(row.at) / 1000),
              row.nextAt ? retryText(row.nextAt, now, t) : null,
            ].filter(Boolean).join(" · ")}
          </p>
        );
      })}
      {worker.waiting.map((row) => (
        <p key={row.kind} className="break-words text-[10.5px] leading-snug text-muted" data-background-waiting={row.kind}>
          {t(key(`waiting.${row.reason}`), { pass: pass(row.kind) })}
        </p>
      ))}
    </li>
  );
}

/** Delegatus's background maintenance in the System panel: which processes run,
    what they hold, and how each job last ended. */
export function BackgroundWorkSection({ work, now }: {
  work: BackgroundWork;
  /** Unix seconds of the snapshot poll. */
  now: number;
}) {
  const { t } = useLocale();
  return (
    <section className="mt-1 border-t border-border px-3 pb-1 pt-2" data-testid="resources-background" aria-label={t(key("title"))}>
      <span className="text-[11.5px] font-bold text-primary">{t(key("title"))}</span>
      <p className="mt-0.5 text-[10.5px] leading-snug text-muted">{t(key("hint"))}</p>
      {work.cleaner !== "on" ? (
        <p className="mt-0.5 text-[10.5px] font-semibold leading-snug text-warning" data-background-cleaner={work.cleaner}>{t(key(`cleaner.${work.cleaner}`))}</p>
      ) : null}
      <ul className="mt-1">
        {work.workers.map((worker) => <WorkerRows key={worker.id} worker={worker} now={now} />)}
      </ul>
    </section>
  );
}
