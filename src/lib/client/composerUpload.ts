import { getLocale, translate } from "@/lib/i18n";
import { isComposerUploadRef, MAX_INBOX_FILE_BYTES, type ComposerUploadRef } from "@/lib/filePolicy";
import { uploadRefusalText } from "./uploadRefusal";

type Answer = { upload?: unknown } | null;

/** XHR exposes upload progress on desktop and mobile Safari. The File goes
 * straight to the network, without a base64 or JSON copy. `project` is the
 * conversation's, which a teammate's upload is admitted against. */
export function uploadComposerFile(file: File, signal: AbortSignal, progress: (percent: number) => void, project?: string): Promise<ComposerUploadRef> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    let settled = false;
    const finish = (error?: Error, upload?: ComposerUploadRef) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve(upload!);
    };
    const abort = () => { request.abort(); finish(new Error(translate(getLocale(), "attach.uploadInterrupted"))); };
    request.open("POST", project ? `/api/composer-upload?project=${encodeURIComponent(project)}` : "/api/composer-upload");
    request.timeout = 15 * 60 * 1000;
    request.setRequestHeader("content-type", "application/octet-stream");
    request.upload.onprogress = event => {
      if (event.lengthComputable && event.total > 0 && !settled) progress(Math.min(99, Math.floor(event.loaded / event.total * 100)));
    };
    request.onload = () => {
      let answer: Answer = null;
      try { answer = JSON.parse(request.responseText) as Answer; } catch { /* a refusal is read from its status */ }
      if (request.status < 200 || request.status >= 300) finish(new Error(uploadRefusalText(request.status, MAX_INBOX_FILE_BYTES)));
      else if (isComposerUploadRef(answer?.upload) && answer.upload.bytes === file.size) finish(undefined, answer.upload);
      else finish(new Error(translate(getLocale(), "attach.uploadUnverified")));
    };
    request.onerror = () => finish(new Error(translate(getLocale(), "attach.uploadFailed")));
    request.ontimeout = () => { finish(new Error(translate(getLocale(), "attach.uploadTimedOut"))); request.abort(); };
    request.onabort = () => finish(new Error(translate(getLocale(), "attach.uploadInterrupted")));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    else {
      progress(0);
      try { request.send(file); } catch { finish(new Error(translate(getLocale(), "attach.uploadFailed"))); }
    }
  });
}
