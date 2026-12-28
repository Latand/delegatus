import { artifactBasename, artifactContentUrl, type FileGrant } from "../preview/artifactResource";
import { tr, type ImageSource } from "./parse";

/* How the feed and the viewer name a picture and where its bytes load from.
   A loaded picture's natural size stands in for dimensions the transcript did
   not carry. */
export function imageCardText(source: ImageSource, natural: { w: number; h: number } | null = null, grant: FileGrant | null = null) {
  const width = source.w ?? natural?.w;
  const height = source.h ?? natural?.h;
  const dims = width && height ? `${width}×${height}` : "";
  /* An `<img>` cannot read a file's length, and a request only for a byte
     count is not worth it, so a picture from disk shows its dimensions only. */
  const kb = source.data !== undefined ? Math.round((source.bytes ?? (source.data.length * 3) / 4) / 1024) : source.bytes !== undefined ? Math.round(source.bytes / 1024) : null;
  const size = kb === null ? "" : `${kb} ${tr("common.kb")}`;
  const name = source.path !== undefined ? artifactBasename(source.path) : "";
  return {
    dims,
    size,
    name,
    caption: [dims, size].filter(Boolean).join(" · "),
    label: `${tr("render.image")} ${dims || name}`.trim(),
    src: source.path !== undefined ? artifactContentUrl(source.path, { grant }) : `data:${source.media};base64,${source.data}`,
  };
}
