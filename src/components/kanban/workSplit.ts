import type { TFunction } from "@/lib/i18n";

/**
 * How many cards work on this machine and how many in the cloud: the one count
 * behind the column header, the phone's tabs, the timeline and the board's top
 * summary. It counts cards, not agents. A card with work in both places counts
 * once in each figure, and a card with neither is counted in none.
 */
export interface WorkSplit {
  local: number;
  cloud: number;
  /** Cards counted in both figures. */
  both: number;
}

export type WorkPlace = "local" | "cloud";

export function workSplit(cards: Iterable<{ working: number; cloud: boolean }>): WorkSplit {
  const split: WorkSplit = { local: 0, cloud: 0, both: 0 };
  for (const card of cards) {
    const local = card.working > 0;
    if (local) split.local += 1;
    if (card.cloud) split.cloud += 1;
    if (local && card.cloud) split.both += 1;
  }
  return split;
}

export interface WorkFigure {
  place: WorkPlace;
  count: number;
  /** The visible words, and the figure's accessible name. */
  label: string;
  /** The hover text: the same count in a full sentence. */
  title: string;
}

/** The figures a surface draws: local then cloud, a zero left out. */
export function workFigures(t: TFunction, split: WorkSplit): WorkFigure[] {
  const both = split.both ? t("kanban.work.both", { count: split.both }) : null;
  return (["local", "cloud"] as const).filter((place) => split[place] > 0).map((place) => ({
    place,
    count: split[place],
    label: t(`kanban.work.${place}`, { count: split[place] }),
    title: [t(`kanban.work.${place}Title`, { count: split[place] }), both].filter(Boolean).join(" · "),
  }));
}

/** One hover sentence for a surface that draws the figures as marks and numbers. */
export function workTitle(t: TFunction, split: WorkSplit): string {
  return [
    ...(["local", "cloud"] as const).filter((place) => split[place] > 0).map((place) => t(`kanban.work.${place}Title`, { count: split[place] })),
    split.both ? t("kanban.work.both", { count: split.both }) : null,
  ].filter(Boolean).join(" · ");
}
