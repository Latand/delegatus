"use client";

import { useEffect, useState } from "react";

import { useIsMobile } from "@/hooks/useIsMobile";
import { useLocale } from "@/lib/i18n";

import { GlyphIcon, Trash2 } from "../icons";
import { MaterialSourceLine } from "@/components/preview/MaterialSourceLine";
import { useFileGrant } from "./fileGrant";
import { Lightbox } from "./Lightbox";
import { ownPictureMeasure } from "./measure";

type View = "chip" | "thumb" | "full";
type Gone = "deleted" | "missing";

/** A workspace member reads a pasted picture for the task that shows it. */
export const inboxImageSrc = (name: string, taskId: string | null = null) =>
  `/api/inbox?name=${encodeURIComponent(name)}${taskId ? `&taskId=${encodeURIComponent(taskId)}` : ""}`;

/**
 * Attachment card for an image the composer stored in the viewer inbox dir
 * and delivered to the agent as a file path. The transcript only carries the
 * path, so the bytes stream through /api/inbox; the card also offers a
 * confirmed delete that removes the file from disk — inbox files otherwise
 * pile up forever, since nothing else ever cleans them.
 */
export function InboxImageCard({ name, path }: { name: string; path: string }) {
  const { t } = useLocale();
  /* The operator's own picture, at the size their own message may take. */
  const measure = ownPictureMeasure(useIsMobile());
  const [view, setView] = useState<View>("thumb");
  const [gone, setGone] = useState<Gone | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!confirming) return;
    const timer = window.setTimeout(() => setConfirming(false), 5_000);
    return () => window.clearTimeout(timer);
  }, [confirming]);

  const src = inboxImageSrc(name, useFileGrant()?.taskId ?? null);

  const remove = async () => {
    setDeleting(true);
    setError("");
    try {
      const res = await fetch(inboxImageSrc(name), { method: "DELETE" });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) {
        setError(json.error ?? t("common.failedDelete"));
        return;
      }
      setGone("deleted");
    } catch {
      setError(t("common.serverUnavailable"));
    } finally {
      setDeleting(false);
      setConfirming(false);
    }
  };

  if (gone) {
    return (
      <div className="my-2 flex justify-end">
        <span
          className="inline-flex max-w-[75%] items-center gap-1.5 rounded-full border border-border bg-sunken px-2.5 py-1 text-[11.5px] font-semibold text-muted"
          title={path}
        >
          <GlyphIcon name="image" className="h-3.5 w-3.5" />
          <span className="truncate">{name}</span>
          <span className="shrink-0">· {gone === "deleted" ? t("inbox.deleted") : t("inbox.fileGone")}</span>
        </span>
      </div>
    );
  }

  if (view === "chip") {
    return (
      <div className="my-2 flex justify-end">
        <button
          type="button"
          onClick={() => setView("thumb")}
          className="inline-flex max-w-[75%] items-center gap-2 rounded-[14px] border border-border bg-card px-3.5 py-2 text-[13px] shadow-1"
          title={path}
        >
          <span className="flex h-6.5 w-6.5 shrink-0 items-center justify-center rounded-lg bg-sunken">
            <GlyphIcon name="image" className="h-4 w-4" />
          </span>
          <span className="truncate font-mono text-[12px]">{name}</span>
          <span className="shrink-0 text-[12px] font-semibold text-accent">{t("common.show")}</span>
        </button>
      </div>
    );
  }

  return (
    <div className="my-2 flex justify-end" data-own-picture="">
      <div className={`min-w-0 ${measure.box}`}>
        {/* The file lives outside the app; next/image cannot serve it. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={src}
          alt={t("inbox.attachedAlt", { name })}
          onClick={() => setView("full")}
          onError={() => setGone("missing")}
          title={name}
          className={`ml-auto block ${measure.image} max-w-full cursor-zoom-in rounded-[14px] border border-border object-contain`}
        />
        <MaterialSourceLine source={{ kind: "external" }} />
        <div className="mt-1 flex flex-wrap items-center justify-end gap-1.5 text-[11px]">
          {/* The stored name is the inbox's, not the one the operator attached;
              it stays in the picture's tooltip and the full-size viewer. */}
          <button type="button" onClick={() => setView("chip")} className="shrink-0 text-muted hover:text-primary">
            {t("common.collapse")}
          </button>
          {confirming ? (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-[10px] border border-danger/30 bg-danger-soft px-1.5 py-0.5">
              <span className="px-1 font-semibold text-danger">{t("inbox.confirmDelete")}</span>
              <button
                type="button"
                className="rounded-lg bg-danger px-2 py-0.5 font-bold text-white disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-danger/50"
                disabled={deleting}
                onClick={remove}
              >
                {deleting ? t("trash.deleting") : t("trash.confirmYes")}
              </button>
              <button
                type="button"
                className="rounded-lg border border-border bg-card px-2 py-0.5 font-semibold text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                onClick={() => setConfirming(false)}
              >
                {t("common.cancel")}
              </button>
            </span>
          ) : (
            <button
              type="button"
              onClick={() => setConfirming(true)}
              aria-label={t("inbox.deleteAria", { name })}
              className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-card px-2 py-0.5 font-semibold text-muted hover:border-danger/40 hover:text-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            >
              <Trash2 className="h-3 w-3" aria-hidden /> {t("inbox.deleteFromDisk")}
            </button>
          )}
          {error ? <span className="shrink-0 font-semibold text-danger">{error}</span> : null}
        </div>
      </div>
      {view === "full" ? <Lightbox src={src} alt={t("inbox.attachedAlt", { name })} caption={name} onClose={() => setView("thumb")} /> : null}
    </div>
  );
}
