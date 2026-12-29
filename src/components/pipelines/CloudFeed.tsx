"use client";

import { useEffect, useMemo, useRef, useState, type RefObject } from "react";

import { LogFeed } from "@/components/onDemand/conversation";
import type { FeedNotice } from "@/components/LogFeed";
import { publishCloudRead } from "@/hooks/cloudReadStatus";
import { useCloudTail, type CloudTailState } from "@/hooks/useCloudTail";
import { useLocale, type Locale, type TFunction } from "@/lib/i18n";
import { cloudEngine, type CloudRuntime } from "@/lib/pipelines/cloudStage";
import type { FileEntry } from "@/lib/types";

/*
 * A cloud attempt's conversation, inside the same pane a local one has: the
 * feed every conversation uses, fed by the provider's steps while it is on
 * screen, and by the ones this machine keeps until the provider answers.
 */

const noop = () => {};

/**
 * Whether this pane is where somebody can see it: in the page, not parked for
 * another agent, not inert or under the agent window, and intersecting. The one
 * being brought into the window counts, so it is read before it is drawn, as a
 * local transcript is.
 */
export function conversationOnScreen(pane: HTMLElement | null, intersecting: boolean): boolean {
  if (!pane?.isConnected || !intersecting || pane.closest("[inert], [hidden], .reader-park")) return false;
  if (pane.closest("[data-incoming], [data-agent-window-pending]")) return true;
  if (pane.closest("[data-kanban-board][data-agent-window-open]") && !pane.closest("[data-agent-window-frame]")) return false;
  return typeof pane.checkVisibility !== "function" || pane.checkVisibility({ visibilityProperty: true });
}

/** The time of day, with its date when it is not today's: a slow-down may last longer than one. */
const clock = (at: number, locale: Locale) => new Intl.DateTimeFormat(locale === "uk" ? "uk-UA" : "en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit",
  ...(new Date(at).toDateString() === new Date().toDateString() ? {} : { day: "numeric", month: "short" }) }).format(at);

/** The one line that says why the newest steps, or the earlier ones, are not here; null when they are. */
function cloudNotice(t: TFunction, locale: Locale, runtime: CloudRuntime, tail: CloudTailState): FeedNotice | null {
  /* The name the stage's card gives the place. */
  const provider = t(cloudEngine(runtime) === "claude" ? "kanban.identity.claudeCloud" : "kanban.identity.codexCloud");
  if (tail.refused === "session_gone") return { kind: tail.refused, at: "end", words: tail.readAt !== null && tail.size
    ? t("cloudConversation.gone", { provider, time: clock(tail.readAt, locale) }) : t("cloudConversation.goneEmpty", { provider }) };
  if (tail.refused) return { kind: tail.refused, at: "end", words: t(tail.refused === "login_changed" ? "cloudConversation.loginChanged" : tail.refused === "submitter_unknown" ? "cloudConversation.submitterUnknown" : "cloudConversation.unreadableHere") };
  if (tail.late) {
    const next = clock(tail.late.retryAt, locale);
    if (tail.late.reason === "account") return { kind: "account", at: "end", words: tail.readAt === null ? t("cloudConversation.accountFirst", { next }) : t("cloudConversation.account", { time: clock(tail.readAt, locale), next }) };
    const slow = tail.late.reason === "rate_limited", kind = slow ? "rate_limited" : "late";
    if (tail.readAt === null) return { kind, at: "end", words: t(slow ? "cloudConversation.slowDownFirst" : "cloudConversation.lateFirst", { provider, next }) };
    return { kind, at: "end", words: t(slow ? "cloudConversation.slowDown" : "cloudConversation.late", { provider, time: clock(tail.readAt, locale), next }) };
  }
  if (tail.olderLate) {
    const next = clock(tail.olderLate.retryAt, locale);
    /* Said where the earlier steps were asked for. */
    return { kind: `older-${tail.olderLate.reason}`, at: "start", words: t(tail.olderLate.reason === "account" ? "cloudConversation.olderAccount" : tail.olderLate.reason === "rate_limited" ? "cloudConversation.olderSlowDown" : "cloudConversation.olderLate", { provider, next }) };
  }
  if (tail.stored) {
    const time = clock(tail.stored.at, locale);
    if (tail.stored.whole) return { kind: "stored", at: "end", words: t(tail.stored.cut ? "cloudConversation.storedCut" : "cloudConversation.stored", { provider, time }) };
    if (tail.asking) return { kind: "asking", at: "end", words: t("cloudConversation.asking", { provider, time }) };
  }
  if (runtime === "codex-cloud" && tail.live && !tail.hasSteps) return { kind: "codex-silent", at: "end", words: t("cloudConversation.codexSilent", { provider }) };
  return null;
}

export function CloudFeed({ file, pane, stepsMount }: {
  file: FileEntry;
  /** The pane the conversation is drawn in: nothing is read while it is off screen. */
  pane: RefObject<HTMLElement | null>;
  stepsMount?: HTMLElement | null;
}) {
  const source = file.cloudAttempt!;
  const { t, locale } = useLocale();
  const [follow, setFollow] = useState(true);
  const intersecting = useRef(typeof IntersectionObserver === "undefined");
  /* A cloud attempt's `activity` is the record's own word on whether it runs (`cloudConversation.ts`). */
  const tail = useCloudTail(source, follow, () => conversationOnScreen(pane.current, intersecting.current), file.activity === "live");
  const { look } = tail;
  useEffect(() => {
    const element = pane.current;
    if (!element || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      intersecting.current = entries.some((entry) => entry.isIntersecting);
      look();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [pane, look]);
  /* Nothing newer than the steps held is known while reads are late, once they are
     refused, after the newest were let go for a reader far back, or while kept
     steps that are not whole wait for the provider's first answer. */
  const stale = tail.late !== null || tail.refused !== null || tail.detached || tail.stored !== null && !tail.stored.whole;
  /* The header keeps the newest step's time when the window no longer holds it. */
  const newestStepAt = useRef<number | null>(null);
  useEffect(() => {
    if (!tail.detached) newestStepAt.current = tail.lastStepAt;
    publishCloudRead(file.path, { lastStepAt: newestStepAt.current, stale });
  }, [file.path, tail.lastStepAt, tail.detached, stale]);
  useEffect(() => () => publishCloudRead(file.path, null), [file.path]);
  const notice = useMemo(() => cloudNotice(t, locale, source.runtime, tail),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the fields the line reads
    [t, locale, source.runtime, tail.refused, tail.late, tail.olderLate, tail.readAt, tail.stored, tail.asking, tail.size, tail.live, tail.hasSteps]);
  return (
    <LogFeed file={file} tail={tail} notice={notice} showSvc={false} lineFilter="" onStatus={noop} paused={false}
      follow={follow} setFollow={setFollow} compact readOnly stale={stale} stepsMount={stepsMount} />
  );
}
