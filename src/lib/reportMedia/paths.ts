/*
 * Which picture paths a written text names. The file store loads only
 * when a task actually names a picture.
 */

/** Use only the adapter's own completed-message identity. */
export function pictureItemId(item: Record<string, unknown> | undefined) {
  const message = item?.message as { id?: unknown } | undefined;
  const id = item?.type === "assistant" ? item.id || item.uuid || message?.id
    : item?.type === "acpPictures" ? item.messageId : item?.id;
  return typeof id === "string" && id.trim() && id.length <= 512 ? id : undefined;
}

/** A written path longer than this is not read as one. */
const PATH_CHARS = 1024;
/** Paths read from one written record; the rest are left alone. */
export const WRITTEN_PATHS_PER_RECORD = 512;

/* An absolute or home-relative path that ends in a picture extension, as a
   text writes it bare, as a link target or as a file URL. It starts where no
   path character precedes it and no second slash follows, so the tail of a
   relative path and the path of a web address are left alone, while a path
   written straight after a colon is read; it ends where the name
   ends, so `shot.png.bak` names no picture. The bounded run keeps the search
   linear in the text. */
const PICTURE_PATH = new RegExp(
  String.raw`(?<![\w.~/\\-])(?:file:\/\/)?(~?\/(?!\/)[^\s"'\`<>()[\]{}|*,;]{1,${PATH_CHARS}}?\.(?:png|jpe?g|gif|webp|avif|bmp))(?![\w/-]|\.\w)`,
  "gi",
);

/** Every string a record holds, at any depth: the texts of a structured
    report, whose pictures are named in its fields. */
export function recordTexts(value: unknown, into: string[] = []): string[] {
  if (typeof value === "string") into.push(value);
  else if (Array.isArray(value)) for (const item of value) recordTexts(item, into);
  else if (value && typeof value === "object") for (const item of Object.values(value)) recordTexts(item, into);
  return into;
}

/** The picture paths these texts name as written, each once, in order. */
export function writtenPicturePaths(texts: readonly (string | null | undefined)[]): string[] {
  const found = new Set<string>();
  for (const text of texts) {
    if (!text || !text.includes("/")) continue;
    for (const match of text.matchAll(PICTURE_PATH)) {
      found.add(match[1]!);
      if (found.size >= WRITTEN_PATHS_PER_RECORD) return [...found];
    }
  }
  return [...found];
}
