import { getLocale, translate } from "@/lib/i18n";

/* Feed labels resolve against the active locale at build/render time; a locale
   flip rebuilds the feed (see LogFeed's memo), so cached items re-localize. */
export const tr = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) => translate(getLocale(), key, params);
