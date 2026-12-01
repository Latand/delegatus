"use client";

import { ArrowUpRight, Check } from "lucide-react";
import { useEffect, useState } from "react";

import { createUrlAllowed, validCloneUsername } from "@/lib/externalRelay/cloneNames";
import type { RelayCloneCreated, RelayCloneRequest, RelayCloneResult } from "@/lib/externalRelay/store";
import { useLocale } from "@/lib/i18n";
import { alertLine, call, Dot, LINK, ownerLine, QUIET } from "./relayUi";

function OpenCloneRequest({ request, url, owner, onChanged, errorText }: {
  request: RelayCloneRequest;
  url: string;
  owner: { display_name: string; handle: string | null };
  onChanged: () => Promise<void>;
  errorText: (code: string) => string;
}) {
  const { t, locale } = useLocale();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancel = async () => {
    setBusy(true);
    setError(null);
    const result = await call(url, "DELETE");
    if (!result.ok && result.error !== "not_pending") setError(result.error);
    else await onChanged();
    setBusy(false);
  };
  const time = new Intl.DateTimeFormat(locale === "uk" ? "uk-UA" : "en-US", {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(new Date(request.expires_at));
  return (
    <div data-clone-waiting={request.request_id} className="flex min-w-0 flex-col gap-2 rounded-control border border-border bg-card px-3 py-2.5">
      <p role="status" className="flex items-center gap-1.5 text-ui font-semibold text-primary">
        <Dot tone="warn" />{t("externalRelay.clone.waiting")}
      </p>
      <div className="flex min-w-0 items-center gap-2.5">
        {request.photo?.preview.startsWith("data:image/jpeg;base64,") ? (
          // eslint-disable-next-line @next/next/no-img-element -- private, server-normalized data URL
          <img data-clone-portrait={request.photo.kind} src={request.photo.preview} width={44} height={44} alt="" className="h-11 w-11 shrink-0 rounded-full object-cover" />
        ) : null}
        <div className="min-w-0 flex-1">
          <p className="break-words text-ui font-semibold text-primary">{request.name}</p>
          <p className="break-words text-caption text-muted">@{request.username}</p>
        </div>
      </div>
      <p className="text-caption leading-4 text-muted">{t("externalRelay.clone.waitingLead", { owner: ownerLine(owner) })}</p>
      <p className="text-caption leading-4 text-muted"><time dateTime={request.expires_at}>{t("externalRelay.clone.expires", { time })}</time></p>
      {error ? alertLine(errorText(error)) : null}
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        {createUrlAllowed(request.create_url) ? (
          <a href={request.create_url} target="_blank" rel="noopener noreferrer" data-clone-open-telegram=""
            className={`${LINK} text-ui max-sm:min-h-11`}>
            {t("externalRelay.clone.openTelegram")}<ArrowUpRight className="h-3.5 w-3.5 shrink-0" aria-hidden />
          </a>
        ) : null}
        <button type="button" data-clone-cancel="" disabled={busy} onClick={() => void cancel()} className={QUIET}>{t("common.cancel")}</button>
      </div>
    </div>
  );
}

export function CloneStatus({ relayId, request, created, result, owner, here, name, onChanged, errorText }: {
  relayId: string;
  request?: RelayCloneRequest;
  created?: RelayCloneCreated;
  result?: RelayCloneResult;
  owner: { display_name: string; handle: string | null };
  here: boolean;
  name: string | null;
  onChanged: () => Promise<void>;
  errorText: (code: string) => string;
}) {
  const { t } = useLocale();
  const requestId = request?.request_id ?? created?.request_id;
  const url = requestId ? `/api/external-relay/relays/${encodeURIComponent(relayId)}/clone-requests/${encodeURIComponent(requestId)}` : null;
  useEffect(() => {
    if (!url) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      const answer = await call<{ request: { status: string } }>(url, "GET");
      if (!active) return;
      if (answer.ok && answer.value.request.status !== "pending") await onChanged();
      if (active) timer = setTimeout(() => void read(), 3_000);
    };
    timer = setTimeout(() => void read(), 3_000);
    return () => { active = false; clearTimeout(timer); };
  }, [url, onChanged]);

  if (request && url) return <OpenCloneRequest key={request.request_id} request={request} url={url} owner={owner} onChanged={onChanged} errorText={errorText} />;

  const clone = created ?? (result?.status === "created" ? result : undefined);
  if (clone) {
    return (
      <div data-clone-created={clone.target_id ?? ""} className="flex min-w-0 flex-col gap-1">
        <p role="status" className="flex items-start gap-1.5 text-ui text-primary">
          <Check className="mt-px h-3.5 w-3.5 shrink-0 text-success" aria-hidden />
          <span className="min-w-0 break-words">{t(here ? "externalRelay.clone.created" : "externalRelay.clone.createdByService", { name: name || clone.name, username: clone.username })}</span>
        </p>
        {created?.setup ? (
          <div data-clone-setup-failed={created.setup.failed} className="pl-5">
            {alertLine(t("externalRelay.clone.setupFailed", { error: errorText(created.setup.code) }), "text-primary")}
          </div>
        ) : null}
        {clone.photo_failed ? <p data-clone-photo-failed="" className="pl-5 text-caption leading-4 text-warning">{t("externalRelay.clone.photoFailed")}</p> : null}
        {validCloneUsername(clone.username) ? (
          <a href={`https://t.me/${encodeURIComponent(clone.username)}`} target="_blank" rel="noopener noreferrer" data-clone-open-bot=""
            className={`${LINK} self-start pl-5 text-ui max-sm:min-h-11`}>
            {t("externalRelay.clone.openBot")}<ArrowUpRight className="h-3.5 w-3.5 shrink-0" aria-hidden />
          </a>
        ) : null}
      </div>
    );
  }
  if (result && result.status !== "created") {
    return (
      <div data-clone-ended={result.status} className="flex min-w-0 flex-col gap-1.5">
        <p role="status" className="flex items-start gap-1.5 text-ui text-primary">
          <Dot tone={result.status === "failed" ? "danger" : "muted"} className="mt-[5px]" />
          {t(result.status === "failed" ? "externalRelay.clone.failed" : "externalRelay.clone.expired")}
        </p>
        {result.reason === "bot_username_taken" ? <p className="pl-3 text-caption leading-4 text-muted">{t("externalRelay.clone.reason.bot_username_taken")}</p> : null}
      </div>
    );
  }
  return null;
}
