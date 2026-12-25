"use client";

import { X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { LoadFailure } from "@/components/onDemand/LoadFailure";
import { onDemand } from "@/components/onDemand/onDemand";
import { parseArtifactFragment } from "@/lib/artifact/fragment";
import { parseFileSpelling, resolveLink, type FileLinkTarget } from "@/lib/artifact/linkTarget";
import { useLocale } from "@/lib/i18n";

import { artifactBasename } from "./artifactResource";
import { onArtifactPreview } from "./previewBus";
import { PreviewFrame, useSheetBox, type OpenRequest } from "./PreviewFrame";

/** The file a request names, read by the one link resolver: whatever shape
    the link had, the preview gets a clean path plus its line and anchor. */
export function previewTarget(spelled: string): FileLinkTarget {
  const resolved = resolveLink(spelled, { viewerHosts: typeof window === "undefined" ? [] : [window.location.host] });
  return resolved?.kind === "file" ? resolved : parseFileSpelling(spelled);
}

/** The sheet, downloaded when the first document opens; its place, name and × stand at once. */
const PreviewSheet = onDemand(
  () => import("./PreviewSheet").then((file) => file.PreviewSheet),
  function LateSheet({ props: { open, mobile, onClose }, failure }) {
    const { t } = useLocale();
    const name = artifactBasename(open.target.path);
    return (
      <PreviewFrame box={useSheetBox(mobile)} layer={open.layer} label={t("preview.dialogTitle", { name })} onClose={onClose} data-artifact-state={failure ? "error" : "loading"}>
        <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-bold text-primary" title={name}>{name}</div>
            {/* The line the document's facts come into. */}
            <div aria-hidden className="text-[11px]">&nbsp;</div>
          </div>
          <button type="button" aria-label={t("preview.close")} title={t("preview.close")} onClick={onClose}
            className={`flex shrink-0 items-center justify-center rounded-[8px] border border-border bg-canvas text-muted hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${mobile ? "h-11 w-11" : "h-7 w-7"}`}>
            <X className={mobile ? "h-5 w-5" : "h-4 w-4"} aria-hidden />
          </button>
        </div>
        {failure
          ? <LoadFailure failure={failure} className="m-4" />
          : <div className="flex flex-1 items-center justify-center p-6 text-[13px] text-muted" role="status">{t("preview.loading")}</div>}
      </PreviewFrame>
    );
  },
);

/**
 * The ONE in-app document preview surface (issue #875). Mounted once in the
 * Viewer shell; any rendered artifact link opens it through the preview bus.
 * A click-open is pure same-document React state: opening, switching and
 * closing write nothing to the URL, history, board or transcript, and trigger
 * no snapshot or scan — the only network the surface owns is /api/artifact.
 *
 * The `#a=` fragment (issue #884) is the surface's second entry point: a
 * pasted or bookmarked URL naming an artifact opens the same sheet on load,
 * through the same classifier and the same /api/artifact authorization —
 * unsupported, out-of-root and missing paths land on the explicit failure
 * states exactly as a click would. Only that entry touches the URL: hash
 * navigation away closes a fragment-opened sheet, and a user close strips the
 * fragment in place (replaceState, never push) so Back keeps the browser's
 * semantics and a reload does not resurrect the preview.
 */
export function ArtifactPreviewHost({ mobile }: { mobile: boolean }) {
  const [open, setOpen] = useState<OpenRequest | null>(null);
  useEffect(
    () =>
      onArtifactPreview((request) => {
        setOpen((previous) => ({
          path: request.path,
          target: request.target ?? previewTarget(request.path),
          ...(request.source ? { source: request.source } : {}),
          ...(request.grant ? { grant: request.grant } : {}),
          /* A link clicked inside the open document names no layer: the sheet
             keeps the one it has. */
          ...(request.layer ?? previous?.layer ? { layer: request.layer ?? previous?.layer } : {}),
          nonce: (previous?.nonce ?? 0) + 1,
        }));
      }),
    [],
  );
  /* The initial `#a=` read IS this entry point's load: the fragment is
     invisible to the server render, so it applies exactly once on mount and
     then tracks hash navigation. */
  useEffect(() => {
    const applyFragment = () => {
      const path = parseArtifactFragment(window.location.hash);
      setOpen((previous) => {
        if (path !== null) return { path, target: previewTarget(path), nonce: (previous?.nonce ?? 0) + 1, fromFragment: true };
        /* The hash moved elsewhere (Back included): a preview the fragment
           opened follows it closed; a click-opened one is URL-independent
           state and stays. */
        return previous?.fromFragment ? null : previous;
      });
    };
    applyFragment();
    window.addEventListener("hashchange", applyFragment);
    return () => window.removeEventListener("hashchange", applyFragment);
  }, []);
  const close = useCallback(() => {
    setOpen(null);
    /* A URL still naming the artifact would resurrect it on reload. Replace
       in place — never push — so history length and Back stay untouched. */
    if (parseArtifactFragment(window.location.hash) !== null) {
      window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
    }
  }, []);
  if (!open) return null;
  return <PreviewSheet key="sheet" open={open} mobile={mobile} onClose={close} onReload={setOpen} />;
}
