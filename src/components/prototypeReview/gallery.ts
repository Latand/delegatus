import type { GalleryImage } from "@/components/feed/Lightbox";
import type { TFunction } from "@/lib/i18n";
import type { PrototypeMediaView, PrototypeRoundView } from "@/lib/prototypeReview/types";

/* A round's pictures as tiles and as the viewer's gallery, apart from the
   review window: a card in the «Рішення» column shows them without it. */

type Variant = PrototypeRoundView["variants"][number];
type Frame = Variant["frames"][number];

/** One gallery tile: a picture, an original with its change, or a video. */
export interface Slide {
  key: string;
  variant: Variant;
  /** Its place among its variant's slides, from 0. */
  at: number;
  of: number;
  caption: string;
  frame?: Frame;
  video?: PrototypeMediaView;
}

export const variantLabel = (variant: Variant) => `${variant.number} · ${variant.name}`;
export const slideLabel = (slide: Slide) => (slide.caption ? `${variantLabel(slide.variant)} — ${slide.caption}` : variantLabel(slide.variant));

export function slidesOf(round: PrototypeRoundView): Slide[] {
  return round.variants.flatMap((variant) => {
    const of = variant.frames.length + variant.videos.length;
    return [
      ...variant.frames.map((frame, at): Slide => ({ key: `${variant.number}:f${at}`, variant, at, of, caption: frame.caption, frame })),
      ...variant.videos.map((video, at): Slide => ({ key: `${variant.number}:v${at}`, variant, at: variant.frames.length + at, of, caption: video.caption, video: video.media })),
    ];
  });
}

export const shown = (media: PrototypeMediaView | undefined, broken: ReadonlySet<string>): media is PrototypeMediaView & { url: string } =>
  Boolean(media?.available && media.url && !broken.has(media.id));

/** The pictures the full-screen viewer steps through: every frame of the
    round in tile order. A pair is one picture whose original the viewer swaps in place. */
export function galleryOf(t: TFunction, round: PrototypeRoundView, slides: readonly Slide[], broken: ReadonlySet<string>): GalleryImage[] {
  return slides.flatMap((slide): GalleryImage[] => {
    if (!slide.frame) return [];
    const label = slideLabel(slide);
    const named = (side?: "original" | "changed") => (side ? `${label} · ${t(`proto.pair.${side}`)}` : label);
    const { image, original } = slide.frame;
    const frames = slides.filter(s => s.frame);
    const at = frames.indexOf(slide);
    const place = `${at + 1} / ${frames.length}`;
    const changed = shown(image, broken);
    const before = shown(original, broken);
    if (changed && before) return [{ src: image.url, alt: named("changed"), caption: named("changed"), detail: round.title, place, owner: null, at, before: { src: original.url, alt: named("original"), caption: named("original") } }];
    if (changed) return [{ src: image.url, alt: named(original ? "changed" : undefined), caption: named(original ? "changed" : undefined), detail: round.title, place, owner: null, at }];
    if (before) return [{ src: original.url, alt: named("original"), caption: named("original"), detail: round.title, place, owner: null, at }];
    return [];
  });
}

/** Every frame of a round, for a surface that shows its pictures without the
    review window (a seat's taskless round in the «Рішення» column). The viewer
    steps across the variants, so it counts the round's frames itself. */
export const roundGallery = (t: TFunction, round: PrototypeRoundView): GalleryImage[] =>
  galleryOf(t, round, slidesOf(round), new Set()).map(({ place: _place, ...image }) => image);
