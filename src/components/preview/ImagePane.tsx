"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import { useImageGesture } from "@/hooks/useImageGesture";
import { beginsPan, fitScale, type PictureSize } from "@/lib/imageGesture";

import { artifactContentUrl, failureOf, type ArtifactFailure, type ArtifactMeta } from "./artifactResource";
import { useAwake, ViewPill, Waiting, type PaneZoom } from "./previewControls";
import { useDocumentHand } from "./useDocumentHand";
import { useRoom } from "./useRoom";

const MAX_SCALE = 16;
/** Px kept clear around a picture at rest; on a phone it reaches the edges. */
const FIT_MARGIN = 16;
/** No phone's screen is more times taller than wide. */
const PHONE_SCREEN = 2.4;
/** A picture this wide is of a computer's page, and one this much taller than
    wide is no photograph: together they are a page that was taken whole. */
const COMPUTER_PX = 1400;
const COMPUTER_PAGE = 1.8;

/**
 * Whether a picture is a page to read from its top edge: taken whole, taller
 * than any screen, and running far past its room once its lines can be read.
 * Fitted, such a picture is a strip. A phone's screen is not one: whole, it
 * stands at about the size it has in the hand.
 */
export function isPagePicture(natural: PictureSize, room: PictureSize): boolean {
  if (!natural.width || !natural.height || !room.width || !room.height) return false;
  const shape = natural.height / natural.width;
  if (shape <= (natural.width >= COMPUTER_PX ? COMPUTER_PAGE : PHONE_SCREEN)) return false;
  return Math.min(natural.width, room.width) * shape > room.height * 1.5;
}

/**
 * A picture, as large as its room allows and never past its own pixels: whole,
 * or, for a page taken whole, as wide as the room and read from its top.
 */
export function ImagePane({
  path,
  meta,
  mobile,
  onFailure,
  onStep,
  onClose,
  onZoom,
  onFacts,
  contentUrl = artifactContentUrl(path),
}: {
  path: string;
  meta: ArtifactMeta;
  mobile: boolean;
  onFailure: (failure: ArtifactFailure) => void;
  onStep: (direction: -1 | 1) => void;
  onClose: () => void;
  onZoom: (zoom: PaneZoom | null) => void;
  /** The picture's own size, once its bytes are decoded. */
  onFacts: (facts: { pixels: PictureSize }) => void;
  /** Where the bytes come from; a local link reads `/api/artifact`. */
  contentUrl?: string;
}) {
  const paneRef = useRef<HTMLDivElement | null>(null);
  const room = useRoom(paneRef);
  const [src, setSrc] = useState<string | null>(null);
  const [natural, setNatural] = useState<PictureSize | null>(null);

  /* The bytes come through fetch because a bare <img src> hides the HTTP
     answer: a 413 or 412 would collapse into the generic error state. The
     fetch is pinned to the meta validator; the img renders a bounded object
     URL. Closing the preview aborts the in-flight read. */
  useEffect(() => {
    const controller = new AbortController();
    let url: string | null = null;
    void fetch(contentUrl, { signal: controller.signal, headers: { "if-match": meta.etag } })
      .then(async (response) => {
        if (!response.ok) {
          onFailure(await failureOf(response));
          return;
        }
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(blob);
        setSrc(url);
      })
      .catch(() => {
        if (!controller.signal.aborted) onFailure("error");
      });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [contentUrl, meta.etag, onFailure]);

  const shown = { src: src ?? "", name: meta.name, natural: natural ?? { width: 0, height: 0 }, mobile, onStep, onClose, onZoom };
  return (
    <div ref={paneRef} className="relative flex min-h-0 flex-1 overflow-hidden bg-canvas">
      {!src || !natural ? <Waiting /> : isPagePicture(natural, room) ? <PagePicture {...shown} room={room} /> : <WholePicture {...shown} />}
      {src && !natural ? (
        /* Measured out of sight, so it is drawn once, at its place. */
        /* eslint-disable-next-line @next/next/no-img-element -- local artifact bytes stream from /api/artifact, next/image cannot serve them */
        <img
          src={src}
          alt={meta.name}
          className="invisible absolute left-0 top-0"
          onLoad={(event) => {
            const image = event.target as HTMLImageElement;
            const pixels = { width: image.naturalWidth, height: image.naturalHeight };
            setNatural(pixels);
            onFacts({ pixels });
          }}
          onError={() => onFailure("error")}
        />
      ) : null}
    </div>
  );
}

interface PictureProps {
  src: string;
  name: string;
  natural: PictureSize;
  mobile: boolean;
  onStep: (direction: -1 | 1) => void;
  onClose: () => void;
  onZoom: (zoom: PaneZoom | null) => void;
}

/**
 * A picture whole. The hand on it is the fullscreen viewer's
 * (`useImageGesture`): wheel and pinch zoom about the cursor or the fingers, a
 * drag pans a zoomed picture, a double click or tap goes between fit and the
 * picture's own pixels; at fit a finger drawn sideways steps to the next file
 * and one drawn down closes.
 */
function WholePicture({ src, name, natural, mobile, onStep, onClose, onZoom }: PictureProps) {
  const paneRef = useRef<HTMLDivElement | null>(null);
  const { frameRef, imageRef, bind, fit, view, moving, zoomBy, reset } = useImageGesture({
    natural,
    margin: mobile ? 0 : FIT_MARGIN,
    maxScale: MAX_SCALE,
    zoomedScale: (fitted) => Math.max(1, fitted * 2),
    swipe: { step: onStep, close: onClose },
  });
  const awake = useAwake(paneRef, view.scale);
  const by = useRef(zoomBy);
  useEffect(() => { by.current = zoomBy; });
  const zoom = useMemo<PaneZoom>(() => ({ by: (factor) => by.current(factor), reset }), [reset]);
  useEffect(() => {
    onZoom(zoom);
    return () => onZoom(null);
  }, [zoom, onZoom]);
  return (
    <div ref={paneRef} className="relative flex min-h-0 min-w-0 flex-1" data-preview-picture="whole">
      <div ref={frameRef} className={`relative min-h-0 flex-1 touch-none overflow-hidden ${fit ? "" : moving ? "cursor-grabbing" : "cursor-grab"}`} {...bind}>
        <div className="flex h-full w-full items-center justify-center">
          {/* eslint-disable-next-line @next/next/no-img-element -- the object URL of the bytes above */}
          <img ref={imageRef} src={src} alt={name} draggable={false} className="max-w-none shrink-0 select-none" style={{ transform: `translate(${view.tx}px, ${view.ty}px) scale(${view.scale})` }} />
        </div>
      </div>
      <ViewPill zoom={zoom} scale={view.scale} zoomed={!fit} awake={awake} mobile={mobile} />
    </div>
  );
}

/**
 * A page that was taken whole, read as a page: it scrolls by wheel, finger and
 * key, and a mouse may drag it. A pinch, ctrl+wheel and the − button go down to
 * the whole picture; a double click or tap goes to its own pixels, or to the
 * whole of it where it already rests at them.
 */
function PagePicture({ src, name, natural, room, mobile, onStep, onClose, onZoom }: PictureProps & { room: PictureSize }) {
  const paneRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const margin = mobile ? 0 : FIT_MARGIN;
  /* What the scroll bar leaves; the pane's own room until it is measured. */
  const inner = useRoom(scrollRef);
  const free = inner.width ? inner : room;
  const resting = fitScale({ width: natural.width, height: 1 }, free, margin);
  const whole = fitScale(natural, free, margin) / resting;
  const { scale, zoom } = useDocumentHand(scrollRef, {
    min: whole,
    max: MAX_SCALE / resting,
    closer: resting < 0.98 ? 1 / resting : whole,
    onStep,
    onClose: mobile ? onClose : undefined,
  });
  const awake = useAwake(paneRef, scale);
  useEffect(() => {
    onZoom(zoom);
    return () => onZoom(null);
  }, [zoom, onZoom]);
  return (
    <div ref={paneRef} className="relative flex min-h-0 min-w-0 flex-1" data-preview-picture="page">
      <div ref={scrollRef} data-preview-scroll="" className={`flex min-h-0 min-w-0 flex-1 touch-pan-x touch-pan-y overflow-auto overscroll-contain [scrollbar-gutter:stable] ${mobile ? "pb-[var(--sheet-foot,0px)]" : "p-4"}`}>
        {/* eslint-disable-next-line @next/next/no-img-element -- the object URL of the bytes above */}
        <img
          src={src}
          alt={name}
          draggable={false}
          className="m-auto block max-w-none shrink-0 cursor-grab select-none active:cursor-grabbing"
          style={{ width: natural.width * resting * scale, height: natural.height * resting * scale }}
          onPointerDown={(event) => { if (event.pointerType === "mouse" && beginsPan(event)) event.currentTarget.setPointerCapture?.(event.pointerId); }}
          onPointerMove={(event) => { if (event.pointerType === "mouse" && event.buttons & 1) scrollRef.current?.scrollBy(-event.movementX, -event.movementY); }}
        />
      </div>
      <ViewPill zoom={zoom} scale={resting * scale} zoomed={scale !== 1} awake={awake} mobile={mobile} />
    </div>
  );
}
