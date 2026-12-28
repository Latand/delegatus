"use client";

import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { humanizeDuration } from "@/components/turnDuration";
import { useLocale, type Locale, type TFunction } from "@/lib/i18n";

import { contextTokenBand, contextTokensTitle, formatContextTokens } from "../contextTokens";
import { copyText } from "../CopyButton";
import { useTimeline } from "./surface";

/* The pieces every row of the timeline is made of. */

export type Tone = "done" | "small" | "running" | "live" | "danger" | "warning" | "agent";

export function Dot({ tone, label }: { tone: Tone; label?: string }) {
  return <i className="tl-dot" data-tone={tone} role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : true} />;
}

/** One point of the line: what marks it, and what stands beside it. */
export function Point({ tone, node, children, ...rest }: { tone?: Tone; node?: ReactNode; children: ReactNode } & Record<`data-${string}`, string | undefined>) {
  return (
    <div className="tl-point" {...rest}>
      <span className="tl-node">{node ?? (tone ? <Dot tone={tone} /> : null)}</span>
      <div className="tl-body">{children}</div>
    </div>
  );
}

export function CopyIcon({ text, label, ...rest }: { text: string; label: string } & Record<`data-${string}`, string | undefined>) {
  const { t } = useLocale();
  const [done, setDone] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const title = done ? t("common.copied") : label;
  return (
    <button type="button" className="tl-icon" aria-label={title} title={title} data-copy="" {...rest} onClick={(event) => {
      event.stopPropagation();
      void copyText(text).then((ok) => {
        if (!ok) return;
        setDone(true);
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setDone(false), 1_400);
      });
    }}>
      {done ? <Check aria-hidden /> : <Copy aria-hidden />}
    </button>
  );
}

const NBSP = "\u00a0";

/** How long a step took, to a tenth below ten seconds. */
export function spellDuration(ms: number, locale: Locale, t: TFunction): string {
  if (ms >= 59_500) {
    const spelled = humanizeDuration(ms / 1000, locale);
    return (locale === "uk" ? spelled : spelled.replace(/(\d)([hms])/g, (_, n: string, unit: string) => `${n} ${unit === "m" ? "min" : unit}`)).replaceAll(" ", NBSP);
  }
  const tenths = ms >= 9_950 ? Math.round(ms / 1000) : Math.max(1, Math.round(ms / 100)) / 10;
  return t("conversation.figures.lessThanSecond", { n: tenths.toLocaleString(locale === "uk" ? "uk-UA" : "en-US") }).replaceAll(" ", NBSP);
}

/** Duration and context size. The colour is the band of the heaviest call. */
export function Figures({ durationMs, context, scope = "call" }: {
  durationMs: number | null;
  context: { tokens: number; estimated: boolean; heaviest?: number } | null;
  scope?: "call" | "calls";
}) {
  const { t, locale } = useLocale();
  const { phone } = useTimeline();
  if (durationMs === null && !context) return null;
  const value = context ? { n: context.tokens, basis: context.estimated ? "estimate" as const : "measured" as const } : null;
  return (
    <span className="tl-figures" data-figures="">
      {durationMs !== null ? <span data-duration="">{spellDuration(durationMs, locale, t)}</span> : null}
      {durationMs !== null && value ? <span aria-hidden> · </span> : null}
      {value ? (
        <span className="tl-tokens" data-context-tokens="" data-band={contextTokenBand(context!.heaviest ?? value.n)} data-context-basis={value.basis} title={contextTokensTitle(value, scope, locale)}>
          {t(phone ? "conversation.figures.tokensShort" : "conversation.figures.tokens", { n: formatContextTokens(value) }).replaceAll(" ", NBSP)}
        </span>
      ) : null}
    </span>
  );
}
