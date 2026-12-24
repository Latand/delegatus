import { translate, type TFunction } from "@/lib/i18n";

import { callTitle, projectItems } from "../items";
import type { ToolEvent } from "../parse";

const t: TFunction = (key, params) => translate("en", key, params);

/** What the feed's row of one parsed call reads, in English. */
export function rowTitle(event: ToolEvent): string {
  const [item] = projectItems([{ key: event.id, anchorKey: null, item: event }], { running: false });
  if (item?.kind !== "call") throw new Error(`expected a call, got ${item?.kind}`);
  return callTitle(item, t);
}
