"use client";

import { useCallback, useEffect, useState } from "react";

import { LoadFailure } from "@/components/onDemand/LoadFailure";
import { onDemand } from "@/components/onDemand/onDemand";
import { classifyArtifact } from "@/lib/artifact/classify";
import { parseArtifactFragment } from "@/lib/artifact/fragment";
import { useLocale } from "@/lib/i18n";

import { artifactBasename } from "./artifactResource";
import { PreviewBar } from "./PreviewBar";
import { PreviewFrame, store, stored, usePreviewFrame, WIDE_KEY, type OpenRequest } from "./PreviewFrame";
import { onArtifactPreview } from "./previewBus";
import { previewTarget, queueFor, trackPressedLink, type PreviewQueue } from "./previewQueue";

/** The queue, width and file name are known before the document reader arrives. */
const PreviewSheet = onDemand(
  () => import("./PreviewSheet").then((file) => file.PreviewSheet),
  function LateSheet({ props: { open, mobile, onClose, onGo }, failure }) {
    const { t } = useLocale();
    const frame = usePreviewFrame(open, mobile, onClose);
    const path = open.files[open.index]!.target.path;
    const name = artifactBasename(path);
    return (
      <PreviewFrame frame={frame} open={open} mobile={mobile} name={name} state={failure ? "error" : "loading"}>
        <PreviewBar name={name} path={path} facts={[]} queue={open} actions={{}} mobile={mobile} onGo={onGo} onClose={onClose} />
        {failure
          ? <LoadFailure failure={failure} className="m-4" />
          : <div className="flex flex-1 items-center justify-center p-6 text-[13px] text-muted" role="status">{t("preview.loading")}</div>}
      </PreviewFrame>
    );
  },
);

/** Whether the file takes the whole window. Over a dialog it always does: there
    is no conversation to stand beside. Elsewhere a picture does, since it needs
    the window to be read. That is asked at every file, so a step from a document
    to a picture widens the sheet and the step back returns it; the person's own
    choice wins over it. */
function takesWindow(queue: PreviewQueue, layer: "overlay" | undefined, chosen: boolean | undefined): boolean {
  if (layer === "overlay") return true;
  if (chosen !== undefined) return chosen;
  const kept = stored(WIDE_KEY);
  if (kept !== null) return kept === "1";
  return classifyArtifact(queue.files[queue.index]!.target.path)?.kind === "image";
}

/**
 * The ONE in-app document preview surface (issue #875). Mounted once in the
 * Viewer shell; any rendered artifact link opens it through the preview bus.
 * A click-open is pure same-document React state: opening, switching and
 * closing write nothing to the URL, history, board or transcript, and trigger
 * no snapshot or scan — the only network the surface owns is /api/artifact.
 *
 * The files a link came with (`previewQueue.ts`) stay open with it: ← and →, a
 * sideways swipe, the arrows in the bar and the list under the name step
 * through them.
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
  useEffect(() => {
    const pressed = trackPressedLink();
    const stop = onArtifactPreview((request) => {
      const link = pressed.take();
      setOpen((previous) => {
        const queue = queueFor(request, link, previous);
        /* A link clicked inside the open document names no layer: the sheet
           keeps the one it has, and whoever waits for its close. */
        const layer = request.layer ?? previous?.layer;
        const onLeave = request.onLeave ?? previous?.onLeave;
        return { ...queue, wide: takesWindow(queue, layer, previous?.chosen), chosen: previous?.chosen, nonce: (previous?.nonce ?? 0) + 1, ...(layer ? { layer } : {}), ...(onLeave ? { onLeave } : {}) };
      });
    });
    return () => {
      stop();
      pressed.stop();
    };
  }, []);
  /* The initial `#a=` read IS this entry point's load: the fragment is
     invisible to the server render, so it applies exactly once on mount and
     then tracks hash navigation. */
  useEffect(() => {
    const applyFragment = () => {
      const path = parseArtifactFragment(window.location.hash);
      setOpen((previous) => {
        if (path !== null) {
          const queue: PreviewQueue = { files: [{ path, target: previewTarget(path) }], index: 0 };
          return { ...queue, wide: takesWindow(queue, undefined, previous?.chosen), chosen: previous?.chosen, nonce: (previous?.nonce ?? 0) + 1, fromFragment: true };
        }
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
    open?.onLeave?.(open.files[open.index]!);
    /* A URL still naming the artifact would resurrect it on reload. Replace
       in place — never push — so history length and Back stay untouched. */
    if (parseArtifactFragment(window.location.hash) !== null) {
      window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
    }
  }, [open]);
  const go = useCallback((index: number) => {
    setOpen((previous) => (previous && index >= 0 && index < previous.files.length
      ? { ...previous, index, wide: takesWindow({ files: previous.files, index }, previous.layer, previous.chosen), nonce: previous.nonce + 1 }
      : previous));
  }, []);
  const widen = useCallback((wide: boolean) => {
    store(WIDE_KEY, wide ? "1" : "0");
    setOpen((previous) => (previous ? { ...previous, wide, chosen: wide } : previous));
  }, []);
  if (!open) return null;
  return <PreviewSheet key="sheet" open={open} mobile={mobile} onClose={close} onGo={go} onWide={widen} />;
}
