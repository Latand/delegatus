import type { ReactNode } from "react";

import { SKELETON_BAR } from "../skeletons";

/** The live cards: one under another in a narrow column, so that a card always holds a role and its model on one line. */
export const CARDS = "grid grid-cols-1 gap-2 @min-[400px]:grid-cols-2 @min-[720px]:grid-cols-3 @min-[1010px]:grid-cols-4";

/** The Overview's columns before the first answer, under their real names: the page's own loading state, and the server's first paint in both languages. */
export function OverviewColumnsSkeleton({ needs, progress }: { needs: ReactNode; progress: ReactNode }) {
  const card = (index: number) => (
    <div key={index} aria-hidden className="flex h-[104px] flex-col gap-2 rounded-surface border border-border bg-card px-3 py-2.5 shadow-1">
      <span className={`block shrink-0 ${SKELETON_BAR}`} style={{ width: `${[42, 38, 46, 40][index % 4]}%`, height: 10 }} />
      <span className={`block shrink-0 ${SKELETON_BAR}`} style={{ width: `${[78, 66, 84, 72][index % 4]}%`, height: 12 }} />
      <span className={`mt-auto block shrink-0 ${SKELETON_BAR}`} style={{ width: `${[54, 60, 48, 58][index % 4]}%`, height: 10 }} />
    </div>
  );
  const column = (name: ReactNode, cards: ReactNode) => (
    <section className="flex min-h-0 min-w-0 flex-col rounded-surface bg-well p-2">
      <header className="flex h-8 shrink-0 items-center px-1.5"><h2 className="text-body font-semibold">{name}</h2></header>
      {cards}
    </section>
  );
  return (
    <div data-overview-skeleton="" className="grid min-h-0 flex-1 grid-cols-[240px_minmax(0,1fr)] grid-rows-[minmax(0,1fr)] gap-3 bg-board p-4">
      {column(needs, card(1))}
      {column(progress, <div className="@container"><div className={CARDS}>{Array.from({ length: 6 }, (_, index) => card(index))}</div></div>)}
    </div>
  );
}
