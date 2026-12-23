"use client";

import { intlLocale } from "@/components/activity/format";
import { compact, modelName } from "@/components/activity/tokenParts";
import { EngineMark } from "@/components/EngineMark";
import type { TaskSpendProvider, TaskSpendSummary } from "@/lib/activity/taskLimitSpendTypes";
import { PRICE_TABLE_DATE } from "@/lib/activity/tokenPrices";
import { ENGINE_MODELS } from "@/lib/agent/models";
import { dateTimeFormatter } from "@/lib/dateTimeFormatter";
import { useLocale, type Locale, type TFunction } from "@/lib/i18n";

import { useTaskSpend } from "./taskSpendSummaries";

const ENGINE_NAME = { claude: "Claude", codex: "Codex" } as const;

/** What a screen reader hears for the marks: one clause per provider. */
export function taskSpendAria(t: TFunction, summary: TaskSpendSummary, locale: Locale): string {
  const parts = summary.providers.map(provider => t("taskSpend.aria.tokens", {
    engine: ENGINE_NAME[provider.engine], tokens: compact(provider.tokens, locale),
  }));
  return t("taskSpend.aria", { parts: parts.join(", ") });
}

function Marks({ summary }: { summary: TaskSpendSummary }) {
  const { locale } = useLocale();
  return summary.providers.map(provider => (
    <span key={provider.engine} className="spend-p" data-engine={provider.engine}>
      <EngineMark engine={provider.engine} size={12} />
      <span className="spend-n">{compact(provider.tokens, locale)}</span>
    </span>
  ));
}

function SpendProvider({ provider }: { provider: TaskSpendProvider }) {
  const { t, locale } = useLocale();
  const dollars = new Intl.NumberFormat(intlLocale(locale), { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const price = (usd: number | null, partial: boolean) => {
    if (usd === null) return t("taskSpend.noApi");
    const value = usd > 0 && usd < 0.01 ? `<$${dollars.format(0.01)}` : `≈$${dollars.format(usd)}`;
    return partial ? t("taskSpend.partialApi", { value }) : value;
  };
  const tokens = (n: number) => t("taskSpend.tokens", { tokens: compact(n, locale) });
  const label = (id: string, priced = false) =>
    priced || provider.engine === "claude" || ENGINE_MODELS.codex.some(option => option.id === id)
      ? modelName(id, provider.engine, t) : id;
  const models = provider.models ?? [];
  const single = models.length === 1 && models[0].tokens === provider.tokens;
  const missing = provider.tokens - models.reduce((sum, m) => sum + m.tokens, 0);
  return (
    <span className="pop-block" data-spend-provider={provider.engine}>
      <span className="pop-row">
        <EngineMark engine={provider.engine} size={12} />
        <span className="pop-main">
          <b>{ENGINE_NAME[provider.engine]}</b>{" "}{tokens(provider.tokens)} ·{" "}
          <span className="spend-unit">{price(provider.apiUsd, provider.apiPricedTokens < provider.tokens)}</span>
        </span>
      </span>
      {models.map(m => (
        <span key={m.model} className="pop-sub meter-note" data-spend-model={m.model}>
          <span className="model-id">{label(m.model, m.apiUsd !== null)}</span>
          {single ? null : <> · {tokens(m.tokens)} · {price(m.apiUsd, m.apiPricedTokens < m.tokens)}</>}
          {m.apiUsd !== null && m.apiPricedTokens < m.tokens
            ? <> · {t("taskSpend.unpriced", { tokens: compact(m.tokens - m.apiPricedTokens, locale) })}</> : null}
        </span>
      ))}
      {missing > 0 && models.length > 0 ? <span className="pop-sub meter-note">
        {t("taskSpend.other", { tokens: compact(missing, locale) })}
      </span> : null}
      {!models.length && provider.unpricedTokens > 0 ? <span className="pop-sub meter-note">
        {provider.apiUsd !== null ? t("taskSpend.unpriced", { tokens: compact(provider.unpricedTokens, locale) }) : null}
        {provider.unpricedModels.length ? " " + provider.unpricedModels.map(id => label(id)).join(", ") : null}
      </span> : null}
      {provider.floor ? <span className="pop-sub meter-note pop-warn">{t("taskSpend.floor.before-counting")}</span> : null}
      {provider.issues.includes("historicalPriceCoverage")
        ? <span className="pop-sub meter-note">{t("taskSpend.issue.historicalPriceCoverage")}</span> : null}
    </span>
  );
}

function SpendTitle({ summary }: { summary: TaskSpendSummary }) {
  const { t, locale } = useLocale();
  const tokens = summary.providers.reduce((sum, p) => sum + p.tokens, 0);
  return (
    <>
      {t("taskSpend.title")}
      {summary.providers.length > 1 ? <span className="pop-total"> · {t("taskSpend.tokens", { tokens: compact(tokens, locale) })}</span> : null}
    </>
  );
}

/** One explanation for all engines. */
function SpendLines({ summary }: { summary: TaskSpendSummary }) {
  const { t, locale } = useLocale();
  const date = dateTimeFormatter(intlLocale(locale), "UTC", { day: "numeric", month: "short", year: "numeric" })
    .format(new Date(PRICE_TABLE_DATE));
  return (
    <>
      {summary.providers.map(provider => <SpendProvider key={provider.engine} provider={provider}/>)}
      <span className="pop-note">{t("taskSpend.comparison", { date })}</span>
    </>
  );
}

/** The marks on the phone's card face, which is one button: passive, and the task screen lists the numbers. A task with no counted work draws nothing. */
export function TaskSpendMarks({ taskId }: { taskId: string }) {
  const summary = useTaskSpend(taskId);
  if (!summary?.providers.length) return null;
  return <span className="spend" data-spend={taskId} aria-hidden><Marks summary={summary} /></span>;
}

/** The phone card face reads its spend into the face's one label. */
export function useTaskSpendLabel(taskId: string | null): string | null {
  const { t, locale } = useLocale();
  const summary = useTaskSpend(taskId);
  return summary?.providers.length ? taskSpendAria(t, summary, locale) : null;
}

/** The phone task screen's usage section: every engine and model, always open. */
export function PhoneTaskSpend({ taskId, headingClass }: { taskId: string; headingClass: string }) {
  const summary = useTaskSpend(taskId);
  if (!summary?.providers.length) return null;
  return (
    <section data-phone-task-spend={taskId} className="flex shrink-0 flex-col gap-2">
      <h2 className={`${headingClass} m-0`}><SpendTitle summary={summary} /></h2>
      <div className="phone-spend"><SpendLines summary={summary} /></div>
    </section>
  );
}
