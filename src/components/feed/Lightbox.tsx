"use client";

import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { ChevronLeft, ChevronRight, Trash2, X } from "@/components/icons";
import { useImageGesture } from "@/hooks/useImageGesture";
import { useOverlayEscape } from "@/hooks/useOverlayEscape";
import { useLocale } from "@/lib/i18n";
import { Z } from "@/components/layers";

interface Props {
  src: string;
  alt: string;
  /** What the picture says, shown only with its source: a file's name is not shown. */
  caption?: string;
  /** Where the picture came from: with it the caption stands on a line of its own. */
  detail?: string;
  /** The picture's place among the pictures its feed row draws. */
  at?: number;
  /** The scale, against the picture's own size, the viewer opens the first picture at when that is larger than fit: the picture starts at the size the feed showed it and pans from there. */
  openScale?: number;
  /** Where it then starts, in the picture's own px from its left, for a view this many of those px wide. Left out, at its left edge. */
  openLeft?: (view: number) => number;
  /** Says under the picture that it moves and zooms: a drawing is read in parts, a photograph is not. */
  explained?: boolean;
  /** Told each picture the viewer moves to, so the surface that opened it can follow. */
  onShow?: (image: GalleryImage) => void;
  /** What the surface that opened the picture can do with that one picture. */
  action?: ReactNode;
  onClose: () => void;
}

/** A picture the viewer can step to: where its bytes load from, the words it
    shows for it, the feed row that draws it and its place in that row. */
export interface GalleryImage {
  src: string;
  alt: string;
  caption?: string;
  detail?: string;
  owner?: unknown;
  at?: number;
  /** The counter's words for it when its list numbers it its own way. */
  place?: string;
  /** The same picture before a change. A press swaps the two in place, at the
      zoom and the pan the operator is at, so one region is compared exactly. */
  before?: { src: string; alt: string; caption?: string };
}

/* The pictures of the conversation a viewer was opened from, in feed order.
   LogFeed provides one per conversation and builds the list from the feed's
   own records only when a viewer asks, so the value never changes and no row
   re-renders for it. */
const GalleryContext = createContext<(() => readonly GalleryImage[]) | null>(null);
export const ImageGalleryProvider = GalleryContext.Provider;

/* The feed row a picture is drawn in. With the picture's place in that row,
   a picture the conversation shows twice opens at the copy that was clicked. */
const OwnerContext = createContext<unknown>(null);
export const GalleryOwnerProvider = OwnerContext.Provider;

const MAX_SCALE = 8;
/** Pointer travel, in px, past which a press is a pan rather than a click. */
const CLICK_SLOP = 6;

/* Where the opened picture sits in its conversation's list. A picture the list
   does not hold (a live row the transcript has not caught up with, a document
   preview) is shown on its own. The card that opened the viewer names its own
   picture best, since it may know the loaded size. */
function openAt(images: readonly GalleryImage[], opened: GalleryImage, owner: unknown) {
  const inRow = (image: GalleryImage) => image.owner === owner && image.src === opened.src;
  let start = opened.at === undefined ? -1 : images.findIndex((image) => inRow(image) && image.at === opened.at);
  if (start < 0) start = images.findIndex(inRow);
  if (start < 0) start = images.findIndex((image) => image.src === opened.src);
  /* The original of a pair opens on its pair, showing the original. */
  if (start < 0) {
    start = images.findIndex((image) => image.before?.src === opened.src);
    if (start >= 0) return { images, start, before: true };
  }
  if (start < 0) return { images: [opened], start: 0, before: false };
  return { images: images.map((image, at) => (at === start ? { ...image, alt: opened.alt, caption: opened.caption, detail: opened.detail } : image)), start, before: false };
}

/**
 * The conversation's pictures, full screen, opened at the one pressed. The
 * list is read once, when the viewer opens: it holds still under the operator
 * while a live feed keeps growing.
 */
export function Lightbox({ src, alt, caption, detail, at, openScale, openLeft, explained, onShow, action, onClose }: Props) {
  const gallery = useContext(GalleryContext);
  const owner = useContext(OwnerContext);
  const [{ images, start, before }] = useState(() => openAt(gallery?.() ?? [], { src, alt, caption, detail, at }, owner));
  const [index, setIndex] = useState(start);
  return (
    <PictureViewer images={images} index={index} startBefore={before} action={index === start ? action : undefined} openScale={openScale} openLeft={openLeft} explained={explained} onClose={onClose}
      onIndex={(next) => { setIndex(next); onShow?.(images[next]!); }} />
  );
}

/** Up to this many pictures each has its own part of the track. */
const TRACK_PARTS = 10;

/**
 * The full-screen viewer (docs/design/conversation-rewrite, "Pictures"): the
 * place among the pictures and the way out at the top, the track at the bottom,
 * and nothing on the picture. A swipe, the arrow keys and the track step and
 * stop at either end; two fingers, the wheel, `+` and `-` zoom about the
 * cursor or the fingers, a drag pans, a double tap goes between fit and 200%
 * (`useImageGesture`); a pull down or up, Escape, × and a press beside the
 * picture close.
 *
 * A picture loads when it comes within one step of the shown one, hidden, so
 * it is on screen the moment it is reached, and stays mounted until the viewer
 * closes: a picture no mounted feed row draws has no other holder, and once
 * let go the browser may download it again. A picture with an original carries
 * a two-way switch over the track: the original takes the picture's place at
 * the same zoom and pan.
 *
 * `onRemove` is given for pictures that wait to be sent.
 */
export function PictureViewer({ images, index, onIndex, startBefore = false, action, openScale, openLeft, explained = false, onRemove, onClose }: {
  images: readonly GalleryImage[];
  index: number;
  onIndex: (next: number) => void;
  /** Opens on the original of a pair. */
  startBefore?: boolean;
  /** What the surface that opened the picture can do with that one picture. */
  action?: ReactNode;
  /** See `Lightbox`. */
  openScale?: number;
  openLeft?: (view: number) => number;
  explained?: boolean;
  onRemove?: (index: number) => void;
  onClose: () => void;
}) {
  const { t } = useLocale();
  const root = useRef<HTMLDivElement>(null);
  const [before, setBefore] = useState(startBefore);
  /* The first and the last picture shown so far. A move is one step, so every
     picture between them has been shown too. */
  const [reach, setReach] = useState({ from: index, to: index });
  if (index < reach.from || index > reach.to) setReach({ from: Math.min(reach.from, index), to: Math.max(reach.to, index) });
  const press = useRef<{ x: number; y: number; backdrop: boolean } | null>(null);

  useOverlayEscape(onClose);

  const step = (direction: -1 | 1) => show(index + direction);
  const { frameRef, imageRef, bind, fit, view, moving, measured, zoomBy, reset } = useImageGesture({ maxScale: MAX_SCALE, zoomedScale: () => 2, swipe: { step, close: onClose } });

  /* Opened at the size the feed showed the picture at, when fit would shrink it
     below that, from the place its owner names and from its top. */
  const settled = useRef(!openScale);
  const [coarse] = useState(() => typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches === true);
  const settleOpen = (image: HTMLImageElement | null) => {
    if (settled.current || !openScale || !measured || !image?.complete || !image.naturalWidth || !image.offsetWidth) return;
    settled.current = true;
    /* A little over, so the whole-pixel size the browser lays the picture out at never opens it under the feed's size. */
    const zoom = (openScale / (image.offsetWidth / image.naturalWidth)) * 1.01;
    const frame = frameRef.current;
    if (zoom <= 1.012 || !frame) return;
    /* The point that stays put under the zoom is the one that brings `left` and the top to the frame's edges. */
    const hold = (side: number, size: number, from: number) => (side / 2 - (size / 2 - from) * zoom) / (zoom - 1);
    const left = (openLeft?.(frame.clientWidth / (openScale * 1.01)) ?? 0) * (image.offsetWidth / image.naturalWidth);
    /* A side the picture does not fill keeps it in the middle. */
    zoomBy(zoom, {
      x: image.offsetWidth * zoom > frame.clientWidth ? hold(frame.clientWidth, image.offsetWidth, left) : 0,
      y: image.offsetHeight * zoom > frame.clientHeight ? hold(frame.clientHeight, image.offsetHeight, 0) : 0,
    });
  };
  useLayoutEffect(() => { settleOpen(imageRef.current); });

  /* Every move, by key, by the track or by a swipe, starts the next picture unzoomed, on its changed side. */
  const show = (next: number) => {
    if (next < 0 || next >= images.length || next === index) return;
    setBefore(false);
    reset();
    onIndex(next);
  };

  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, []);

  /* The viewer takes the focus, so a phone's keyboard goes away under it, and
     gives it back to what had it. */
  useLayoutEffect(() => {
    const own = root.current;
    const opener = document.activeElement as HTMLElement | null;
    own?.focus({ preventScroll: true });
    return () => {
      const now = document.activeElement;
      if (opener?.isConnected && (!now || now === document.body || own?.contains(now))) opener.focus?.({ preventScroll: true });
    };
  }, []);

  /* Claimed in the window's capture phase, like Escape, so the board under the
     viewer never moves on the same press. A text field keeps its keys. */
  const keys = useRef({ show, zoomBy, reset, index });
  useEffect(() => { keys.current = { show, zoomBy, reset, index }; });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      const el = event.target as HTMLElement | null;
      if (el && (["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName) || el.isContentEditable)) return;
      const now = keys.current;
      if (event.key === "ArrowLeft") now.show(now.index - 1);
      else if (event.key === "ArrowRight") now.show(now.index + 1);
      else if (event.key === "+" || event.key === "=") now.zoomBy(1.4);
      else if (event.key === "-") now.zoomBy(1 / 1.4);
      else if (event.key === "0") now.reset();
      else if (event.key === "Tab") {
        /* Tab goes round the viewer's own controls. */
        const stops = [...(root.current?.querySelectorAll<HTMLElement>("button:not([disabled])") ?? [])].filter((stop) => stop.getClientRects().length > 0);
        const at = stops.indexOf(document.activeElement as HTMLElement);
        const next = event.shiftKey ? (at <= 0 ? stops.length - 1 : at - 1) : at === stops.length - 1 ? 0 : at + 1;
        stops[next]?.focus();
      } else return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const image = images[index]!;
  const showing = before && image.before ? { ...image, ...image.before } : image;
  const first = Math.max(0, reach.from - 1);
  const mounted = Array.from({ length: Math.min(images.length - 1, reach.to + 1) - first + 1 }, (_, at) => first + at);
  const onPicture = (target: EventTarget) => (target as Element).closest("img, button, [data-lightbox-compare], [data-viewer-track]") !== null;

  /* Panes on the scheme canvas sit under a CSS transform, which turns the
     transformed ancestor into the containing block for fixed elements — the
     overlay would fill the pane, not the screen. Portal to <body> escapes it. */
  return createPortal(
    <div
      ref={root}
      className={`viewer ${Z.overlay}`}
      data-theme="dark"
      data-picture-viewer=""
      role="dialog"
      aria-modal="true"
      aria-label={showing.alt}
      tabIndex={-1}
      onPointerDown={(event) => {
        press.current = { x: event.clientX, y: event.clientY, backdrop: !onPicture(event.target) };
      }}
      onClick={(event) => {
        /* React bubbles a portal's events to the control that opened it. */
        event.stopPropagation();
        /* The area beside the picture closes the viewer: a press that began
           off the picture and its controls and did not travel. A pan ends with
           a click wherever the pointer was released, so it never closes. */
        const pressed = press.current;
        press.current = null;
        if (!pressed?.backdrop || onPicture(event.target)) return;
        if (Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) > CLICK_SLOP) return;
        onClose();
      }}
    >
      <div className="viewer-bar">
        <span className="viewer-lead">
          {onRemove ? (
            <button type="button" className="viewer-word" data-viewer-remove="" onClick={() => onRemove(index)}><Trash2 aria-hidden />{t("viewer.remove")}</button>
          ) : action}
        </span>
        {images.length > 1 ? (
          <span data-lightbox-position className="viewer-at" aria-live="polite">{image.place ?? `${index + 1} / ${images.length}`}</span>
        ) : null}
        <button type="button" className="viewer-close" aria-label={t("common.close")} onClick={onClose}><X aria-hidden /></button>
      </div>
      {image.detail ? (
        <p data-lightbox-caption className="viewer-caption">
          <span>{showing.caption ?? showing.alt}</span>
          <span data-lightbox-detail>{image.detail}</span>
        </p>
      ) : null}
      {/* The hand is read here rather than on the frame, so a finger that
          lands beside the picture still pinches with one on it. */}
      <div className="viewer-stage" {...bind}>
        <div ref={frameRef} className="viewer-frame">
          {mounted.flatMap((at) => {
            const entry = images[at];
            if (!entry) return [];
            /* An original is loaded with its pair, so the switch shows it at once. */
            const sides = entry.before ? [{ side: "before" as const, ...entry.before }, { side: "after" as const, ...entry }] : [{ side: "after" as const, ...entry }];
            return sides.map((picture) => {
              const current = at === index && (picture.side === "before") === (before && Boolean(entry.before));
              return (
                /* eslint-disable-next-line @next/next/no-img-element */
                <img
                  key={`${picture.src}:${at}:${picture.side}`}
                  ref={current ? imageRef : undefined}
                  src={picture.src}
                  alt={picture.alt}
                  hidden={!current}
                  data-lightbox-side={entry.before ? picture.side : undefined}
                  data-moving={moving ? "" : undefined}
                  data-fit={fit ? "" : undefined}
                  draggable={false}
                  onLoad={current ? (event) => settleOpen(event.currentTarget) : undefined}
                  style={current ? { transform: `translate(${view.tx}px, ${view.ty}px) scale(${view.scale})` } : undefined}
                />
              );
            });
          })}
        </div>
      </div>
      {explained ? <p className="viewer-hint" data-viewer-hint="">{t(`viewer.hint.${coarse ? "touch" : "mouse"}.${fit ? "fit" : "zoomed"}`)}</p> : null}
      {image.before ? (
        <div role="group" aria-label={t("lightbox.compare")} data-lightbox-compare="" className="viewer-compare">
          {([["before", "lightbox.original"], ["after", "lightbox.changed"]] as const).map(([side, key]) => (
            <button key={side} type="button" data-lightbox-compare-side={side} aria-pressed={before === (side === "before")} onClick={() => setBefore(side === "before")}>{t(key)}</button>
          ))}
        </div>
      ) : null}
      {images.length > 1 ? (
        <div className="viewer-track" data-viewer-track={images.length > TRACK_PARTS ? "many" : ""}>
          {index > 0 ? <button type="button" className="viewer-step" data-lightbox-step="previous" aria-label={t("lightbox.previous")} onClick={() => show(index - 1)}><ChevronLeft aria-hidden /></button> : <span className="viewer-step" />}
          {images.length > TRACK_PARTS ? (
            <span className="viewer-share" aria-hidden><i style={{ width: `${((index + 1) / images.length) * 100}%` }} /></span>
          ) : images.map((entry, at) => (
            <button key={at} type="button" className="viewer-part" aria-label={t("viewer.picture", { n: at + 1 })} aria-current={at === index || undefined} onClick={() => show(at)}><i /></button>
          ))}
          {index < images.length - 1 ? <button type="button" className="viewer-step" data-lightbox-step="next" aria-label={t("lightbox.next")} onClick={() => show(index + 1)}><ChevronRight aria-hidden /></button> : <span className="viewer-step" />}
        </div>
      ) : null}
    </div>,
    document.body,
  );
}
