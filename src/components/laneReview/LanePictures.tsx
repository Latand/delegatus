"use client";

import { useLayoutEffect, useRef, useState, type RefObject } from "react";

import { FOCUS } from "@/components/preview/previewControls";
import type { TFunction } from "@/lib/i18n";
import type { LanePicture } from "./laneStory";
import { pictureRows } from "./pictureRows";

const GAP = 8;
/** `head` is what the first page keeps for the files under the pictures: their
    count, the first group's name and its first row. Where the words leave less
    than `least` above it, the files are past the first screen anyway, and the
    pictures take `room`. */
const COMPUTER = { most: 2, low: 150, high: 360, head: 124, least: 180, room: 480 } as const;
const PHONE = { most: 1, low: 104, high: 200, head: 116, least: 160, room: 300 } as const;
/** A lone picture on a phone is the whole of what there is to see. */
const LONE_ON_PHONE = 300;
/** The smallest tile a finger still hits. */
const SMALLEST = 44;

/** The width of the pictures' column, and the height from its top to the foot
    of the first screen. */
function useFirstScreen(ref: RefObject<HTMLElement | null>): { width: number; height: number } {
  const [space, setSpace] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const node = ref.current;
    const scroller = node?.closest<HTMLElement>("[data-preview-scroll]");
    const column = node?.parentElement;
    if (!node || !scroller || !column) return;
    const measure = () => {
      const width = node.clientWidth;
      const above = node.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
      const height = Math.round(scroller.clientHeight - above);
      setSpace((was) => (was.width === width && was.height === height ? was : { width, height }));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    /* The column grows and shrinks with the words above. */
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    observer.observe(column);
    return () => observer.disconnect();
  }, [ref]);
  return space;
}

/** What the work looks like, in the height the words leave to it above the
    files. The last tile says how many more pictures there are. Each opens in
    the review, as a file does. */
export function LanePictures({ t, pictures, phone, onOpen }: { t: TFunction; pictures: readonly LanePicture[]; phone: boolean; onOpen: (picture: LanePicture) => void }) {
  const sectionRef = useRef<HTMLElement | null>(null);
  const space = useFirstScreen(sectionRef);
  const [sizes, setSizes] = useState<Record<string, { width: number; height: number }>>({});
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const kept = pictures.filter((picture) => !gone.has(picture.key));
  const { most, low, high, head, least, room } = phone ? PHONE : COMPUTER;
  const left = space.height - head;
  /* An icon is not blown up to the size of a screen. */
  const pixels = Math.max(SMALLEST, ...kept.map((picture) => sizes[picture.key]?.height ?? Infinity));
  const rows = pictureRows(
    kept.map((picture) => { const size = sizes[picture.key]; return size ? size.width / size.height : picture.ratio; }),
    { width: space.width || (phone ? 358 : 936), room: left >= least ? left : room, most, low, high: Math.min(pixels, phone && kept.length === 1 ? LONE_ON_PHONE : high), gap: GAP },
  );
  const shown = rows.reduce((sum, row) => sum + row.widths.length, 0);
  const rest = kept.length - shown;
  if (!shown) return null;
  return (
    <section ref={sectionRef} className="flex flex-col" style={{ gap: GAP }} aria-label={t("laneReview.pictures")} data-lane-review-pictures={kept.length}>
      {rows.map((row, index) => {
        const from = rows.slice(0, index).reduce((sum, { widths }) => sum + widths.length, 0);
        return (
          <div key={index} className="flex" style={{ gap: GAP, height: row.height }}>
            {row.widths.map((width, at) => {
              const picture = kept[from + at]!;
              const more = from + at === shown - 1 && rest > 0;
              return (
                <button
                  key={picture.key}
                  type="button"
                  disabled={!picture.src}
                  title={picture.name}
                  aria-label={more ? t("laneReview.openMore", { name: picture.name, count: rest }) : t("laneReview.openPicture", { name: picture.name })}
                  data-lane-review-picture={picture.name}
                  data-lane-review-tile={picture.key}
                  className={`relative block min-w-0 overflow-hidden rounded-control border border-border bg-sunken ${FOCUS}`}
                  style={{ width }}
                  onClick={() => onOpen(picture)}
                >
                  {picture.src ? (
                    /* What a tile has no room for is left out at the far end: a page is known by its top left corner. */
                    /* eslint-disable-next-line @next/next/no-img-element -- committed bytes stream from the task's own route */
                    <img
                      src={picture.src}
                      alt=""
                      draggable={false}
                      className="absolute inset-0 h-full w-full object-cover object-left-top"
                      onLoad={(event) => {
                        const { naturalWidth, naturalHeight } = event.currentTarget;
                        if (naturalWidth && naturalHeight) setSizes((was) => ({ ...was, [picture.key]: { width: naturalWidth, height: naturalHeight } }));
                      }}
                      /* The files below still name it, and opening it there says why it is refused. */
                      onError={() => setGone((was) => new Set(was).add(picture.key))}
                    />
                  ) : null}
                  {more ? <span className="absolute inset-0 flex items-center justify-center bg-black/60 text-[22px] font-bold tabular-nums text-white">+{rest}</span> : null}
                </button>
              );
            })}
          </div>
        );
      })}
    </section>
  );
}
