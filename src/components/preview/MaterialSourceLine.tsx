"use client";

import { useEffect, useState } from "react";
import { confirmedPicture, isMaterialReach, isMaterialSource, MATERIAL_HEADER, type MaterialReach, type MaterialReading } from "@/lib/artifact/materialSource";
import { mentionPattern } from "@/lib/reportMedia/mention";
import { useLocale } from "@/lib/i18n";

export function MaterialSourceLine({ source, reach, label }: MaterialReading & { label?: string }) {
  const { t } = useLocale();
  const parts: string[] = label ? [label] : [];
  if (!isMaterialSource(source)) parts.push(t("material.unrecorded"));
  else if (source.kind === "external") parts.push(t("material.external"));
  else {
    if (source.lane) parts.push(t("material.lane", { id: source.lane }));
    if (source.kind === "unknown") parts.push(t("material.unknown"));
    else {
      parts.push(source.branch, t("material.checkout", { revision: source.revision.slice(0, 12) }), t(`material.${source.tree}`));
      if (isMaterialReach(reach)) parts.push(t(reach.contains ? "material.in" : "material.out", { branch: reach.branch, tip: reach.tip.slice(0, 12) }));
      else parts.push(t("material.unchecked"));
    }
  }
  return <span data-material-source="" className="block text-[11px] leading-snug [overflow-wrap:anywhere]"
    title={isMaterialSource(source) && source.kind === "checkout" ? [source.revision, isMaterialReach(reach) && reach.tip].filter(Boolean).join(" · ") : undefined}>{parts.join(" · ")}</span>;
}

export function externalPicture(src: string) {
  return /^(?:https?:)?\/\//i.test(src) || src.startsWith("/api/inbox?") || src.startsWith("data:");
}

export function boundPicture(src: string) {
  if (!/^\/api\/(?:artifact|image)\?/.test(src)) return false;
  const query = new URLSearchParams(src.slice(src.indexOf("?") + 1));
  return query.has("mention") || (query.has("done") && query.has("side"));
}

/** A path can become readable after the first request. Retry only
 * pending bound objects, under the same abort signal as the consumer. */
export async function pictureResponse(src: string, init: RequestInit & { signal: AbortSignal }, proof = false,
  wait: (ms: number, signal: AbortSignal) => Promise<void> = waitForPicture) {
  if (!boundPicture(src)) return fetch(src, init);
  const mentions = new URLSearchParams(src.slice(src.indexOf("?") + 1)).getAll("mention");
  if (mentions.length && (mentions.length !== 1 || !mentionPattern.test(mentions[0]!)))
    return new Response(null, { status: 404 });
  // Missing and denied selectors are indistinguishable to a member. Every
  // retry repeats full authorization on the very same URL.
  const delays = [100, 300, 800, 2000, 4000, 8000, 8000];
  const signal = AbortSignal.any([init.signal, AbortSignal.timeout(30_000)]);
  for (let n = 0; ; n++) {
    const response = await fetch(src, { ...init, signal, cache: "no-store" });
    if (n >= delays.length || (response.status !== 403 && response.status !== 404 && !(proof && response.ok && !response.headers.has(MATERIAL_HEADER)))) return response;
    await response.body?.cancel();
    signal.throwIfAborted();
    await wait(delays[n]!, signal);
    signal.throwIfAborted();
  }
}

function waitForPicture(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const stop = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, ms);
    signal.addEventListener("abort", stop, { once: true });
  });
}

export type PictureObject = { src: string; url: string; reading: MaterialReading };

export function PicturePending({ failed }: { failed: boolean }) {
  const { t } = useLocale();
  return <span data-material-pending="" role="status" className="block text-xs text-muted">
    {t(failed ? "render.imageUnavailable" : "material.checking")}
  </span>;
}

/** A bound picture has no drawable URL until verification completes. The
 * response and its label enter React together, keyed by the exact request. */
export function usePictureSource(src: string, wait = waitForPicture) {
  const [held, setHeld] = useState<PictureObject>();
  const [failure, setFailure] = useState<string>();
  const [generation, restart] = useState(0);
  useEffect(() => {
    if (!src || failure !== src) return;
    const retry = () => restart(n => n + 1);
    window.addEventListener("focus", retry);
    window.addEventListener("online", retry);
    return () => {
      window.removeEventListener("focus", retry);
      window.removeEventListener("online", retry);
    };
  }, [src, failure]);
  useEffect(() => {
    if (!boundPicture(src)) return;
    const abort = new AbortController();
    let url: string | undefined;
    const attempt = async () => {
      const response = await pictureResponse(src, { signal: abort.signal, headers: { [MATERIAL_HEADER]: "1" } }, true, wait);
      if (!response.ok || !response.headers.has(MATERIAL_HEADER)) {
        await response.body?.cancel();
        throw new Error("unavailable picture");
      }
      if (Number(response.headers.get("content-length")) > 64 * 1024 * 1024) {
        await response.body?.cancel();
        throw new Error("oversized picture");
      }
      const blob = await response.blob();
      const reading = await confirmedPicture(response, blob);
      if (!reading) throw new Error("unverified picture");
      if (abort.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setHeld({ src, url, reading });
    };
    void attempt().catch(() => { if (!abort.signal.aborted) setFailure(src); });
    return () => {
      abort.abort();
      setFailure(undefined);
      if (url) { URL.revokeObjectURL(url); setHeld(undefined); }
    };
  }, [src, generation, wait]);
  const inspected = held?.src === src ? held : undefined;
  return { inspected, failed: !inspected && failure === src };
}

/** Refresh only on opening a different round or returning to its window.
 * The review's normal two-second delivery poll never runs Git. */
export function useRoundReach(taskId: string, reviewId: string | null) {
  const [held, setHeld] = useState<{ taskId: string; reviewId: string; reach: Record<string, MaterialReach> }>();
  useEffect(() => {
    if (!reviewId) return;
    let active: AbortController | undefined;
    const refresh = () => {
      active?.abort();
      const controller = active = new AbortController();
      const request = "/api/tasks/" + encodeURIComponent(taskId) + "/prototypes?materialReach=" + encodeURIComponent(reviewId);
      void fetch(request, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]), cache: "no-store" }).then(async response => {
        const reach = response.ok ? (await response.json()).reach : {};
        if (!controller.signal.aborted) setHeld({ taskId, reviewId, reach: reach ?? {} });
      }).catch(() => { if (!controller.signal.aborted) setHeld({ taskId, reviewId, reach: {} }); });
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => { active?.abort(); window.removeEventListener("focus", refresh); };
  }, [taskId, reviewId]);
  const current = held?.taskId === taskId && held.reviewId === reviewId ? held : undefined;
  return { reach: current?.reach ?? {}, pending: !!reviewId && !current };
}
