import { attachmentMegabytes } from "@/lib/filePolicy";
import { getLocale, translate } from "@/lib/i18n";

/** The words, in the reader's language, for an upload the server turned down.
 * The server answers in English, so the words are chosen by the status. */
export function uploadRefusalText(status: number, limitBytes: number): string {
  const locale = getLocale();
  if (status === 401) return translate(locale, "attach.refusedSignIn");
  if (status === 403) return translate(locale, "attach.refusedAccess");
  if (status === 408) return translate(locale, "attach.uploadInterrupted");
  if (status === 413) return translate(locale, "attach.tooLarge", { max: attachmentMegabytes(limitBytes) });
  if (status === 503) return translate(locale, "attach.refusedUnavailable");
  return translate(locale, "attach.refusedUpload", { status });
}
