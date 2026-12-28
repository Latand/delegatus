"use client";

import { useEffect, useRef, useState } from "react";

import type { TelegramConnectionState } from "@/hooks/useTelegramConnection";
import type { TelegramReportsState } from "@/hooks/useTelegramReports";
import { type TFunction, useLocale } from "@/lib/i18n";
import type { TelegramErrorCode, TelegramPhase, TelegramStatusPayload } from "@/lib/telegram/contracts";

import { Loader2, Trash2 } from "./icons";
import { ActionButton, ConfirmingAction } from "./TelegramControls";
import { TelegramReportsSection } from "./TelegramReports";

/*
 * The personal Telegram account and its Daily Report: its state, sign-in by QR
 * and password, sign-out. The phone draws it in the panel its accounts screen
 * opens (`TelegramConnect.tsx`), the desktop as a page of Settings → Telegram.
 */

/* Every phase has a `telegram.status.<phase>` message in both dictionaries
   (proven by the render tests), so the key is derived rather than tabulated. */
export function statusKey(phase: TelegramPhase): Parameters<TFunction>[0] {
  return `telegram.status.${phase}` as Parameters<TFunction>[0];
}

export function telegramErrKey(code: TelegramErrorCode): Parameters<TFunction>[0] {
  const known: Record<TelegramErrorCode, Parameters<TFunction>[0]> = {
    credentials_missing: "telegram.err.credentials_missing",
    start_failed: "telegram.err.start_failed",
    bridge_failed: "telegram.err.bridge_failed",
    password_invalid: "telegram.err.password_invalid",
    network_failed: "telegram.err.network_failed",
    timed_out: "telegram.err.timed_out",
    canceled: "telegram.err.canceled",
    session_unsafe: "telegram.err.session_unsafe",
    connector_failed: "telegram.err.connector_failed",
    host_registration_failed: "telegram.err.host_registration_failed",
    not_read_only: "telegram.err.not_read_only",
    logout_failed: "telegram.err.logout_failed",
    health_failed: "telegram.err.health_failed",
  };
  return known[code] ?? "telegram.err.bridge_failed";
}

/** Copy for a failed ACTION (the request the operator just made), as opposed
    to the durable connection error in `status.error`. Known backend codes get
    their message; everything else gets the actionable generic. */
function failureKey(code: string): Parameters<TFunction>[0] {
  if (code === "login_busy") return "telegram.err.login_busy";
  if (code === "invalid_credentials") return "telegram.credentialsInvalid";
  if (code === "transport") return "telegram.actionUnreachable";
  return "telegram.actionFailed";
}

/** #1070: the panel asks for api_id/api_hash inline instead of dead-ending
    when the host has no credentials. Shown before the Connect flow, and on
    the credentials_missing error a failed start produced. */
export function telegramNeedsCredentials(status: TelegramStatusPayload | null): boolean {
  if (!status || status.credentialsConfigured) return false;
  return status.phase === "disconnected"
    || (status.phase === "error" && status.error?.code === "credentials_missing");
}

export function phaseColor(phase: TelegramPhase): string {
  if (phase === "connected") return "var(--color-success)";
  if (phase === "expired") return "var(--color-warning)";
  if (phase === "error") return "var(--color-danger)";
  if (phase === "disconnected") return "transparent";
  return "var(--color-accent)";
}

/** Derived polite announcement — changes exactly on the phase transition, so
    no effect and no mount-time announcement (the ClaudeLoginRow pattern). */
function announcement(status: TelegramStatusPayload | null, t: TFunction): string {
  if (!status) return "";
  if (status.phase === "awaiting_scan") return t("telegram.announceScan");
  if (status.phase === "awaiting_password") return t("telegram.announcePassword");
  if (status.phase === "connected") return t("telegram.announceConnected");
  return "";
}

function formatCheckedAt(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

/** Client-drawn QR for the tg://login token, keyed by url so a stale image
    never flashes for a refreshed token (the AccessQrButton pattern). */
async function renderQrDataUrl(url: string): Promise<string> {
  const { toDataURL } = await import("qrcode");
  return toDataURL(url, { margin: 1, width: 200 });
}

export function QrImage({ url, renderQr = renderQrDataUrl }: { url: string; renderQr?: (value: string) => Promise<string> }) {
  const { t } = useLocale();
  const [qr, setQr] = useState<{ url: string; dataUrl: string } | null>(null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    Promise.resolve()
      .then(() => renderQr(url))
      .then((dataUrl) => {
        if (!cancelled) setQr({ url, dataUrl });
      })
      .catch(() => {
        if (!cancelled) setFailedUrl(url);
      });
    return () => {
      cancelled = true;
    };
  }, [attempt, renderQr, url]);
  if (failedUrl === url) {
    return (
      <div className="mx-auto flex h-[200px] flex-col items-center justify-center gap-2 text-center">
        <p role="alert" className="text-[11px] font-semibold text-danger">{t("telegram.qrFailed")}</p>
        <ActionButton
          label={t("telegram.qrRetry")}
          onClick={() => {
            setQr(null);
            setFailedUrl(null);
            setAttempt((value) => value + 1);
          }}
        />
      </div>
    );
  }
  if (!qr || qr.url !== url) return <span className="mx-auto flex h-[200px] items-center text-[12px] text-primary">{t("telegram.qrGenerating")}</span>;
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={qr.dataUrl} alt={t("telegram.qrAlt")} className="mx-auto h-[200px] w-[200px] rounded-[8px] bg-white p-1" />;
}

export function TelegramAccount({ state, reports, titled = true, onClose }: {
  state: TelegramConnectionState;
  reports?: TelegramReportsState;
  /** Off where the page around it already names the account. */
  titled?: boolean;
  /** A report's link leads away: what holds this closes. */
  onClose: () => void;
}) {
  const { t } = useLocale();
  const { status, busy, failure } = state;
  const phase = status?.phase ?? "disconnected";
  const passwordRef = useRef<HTMLInputElement>(null);
  const apiIdRef = useRef<HTMLInputElement>(null);
  const apiHashRef = useRef<HTMLInputElement>(null);
  const needsCredentials = telegramNeedsCredentials(status);

  /* Keep the credential outside React state. Phase transitions and an invalid
     attempt clear the live field directly; submission clears it before the
     async request starts. */
  useEffect(() => {
    if (passwordRef.current) passwordRef.current.value = "";
  }, [phase, status?.login?.passwordError]);

  const cancelButton = (
    <ActionButton label={t("telegram.cancel")} onClick={() => void state.cancel()} disabled={busy} />
  );
  const spinnerLine = (label: string) => (
    <div className="flex items-center gap-2">
      <Loader2 className="h-3 w-3 shrink-0 animate-spin motion-reduce:animate-none text-muted" aria-hidden />
      <span className="min-w-0 flex-1 text-[11px] text-muted">{label}</span>
      {cancelButton}
    </div>
  );
  const checkedAt = formatCheckedAt(status?.lastHealthCheckAt ?? null);

  return (
    <>
      <p className="sr-only" role="status" aria-live="polite">{announcement(status, t)}</p>
      {/* The read-only note describes the personal account only: the bot writes. */}
      <div className="flex min-w-0 items-baseline gap-2">
        {titled ? <h3 className="shrink-0 text-[11.5px] font-bold text-primary">{t("telegram.personalTitle")}</h3> : null}
        <span className="min-w-0 truncate text-[9.5px] font-medium text-muted">{t("telegram.readOnlyNote")}</span>
      </div>
      <div className="flex items-center gap-2">
        <span
          aria-hidden
          className="h-2 w-2 shrink-0 rounded-full"
          style={{ backgroundColor: phaseColor(phase), boxShadow: phase === "disconnected" ? "inset 0 0 0 1.5px var(--color-border)" : "none" }}
        />
        <span className="text-[11.5px] font-semibold text-primary">{t(statusKey(phase))}</span>
      </div>

      {/* A failed request never disappears silently: the backend's
          sanitized code (or the transport failure) renders right here,
          and the controls below stay available to try again. */}
      {failure ? (
        <p role="alert" className="rounded-[6px] bg-danger-soft px-2 py-1 text-[10.5px] font-semibold leading-snug text-danger">
          {t(failureKey(failure.code))}
        </p>
      ) : null}

      {needsCredentials ? (
        <>
          <p className="text-[10.5px] leading-snug text-muted">{t("telegram.credentialsHint")}</p>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              const apiId = apiIdRef.current?.value.trim() ?? "";
              const apiHash = apiHashRef.current?.value.trim() ?? "";
              if (busy || apiId === "" || apiHash === "") return;
              void state.saveCredentials(apiId, apiHash);
            }}
            className="flex flex-col gap-1.5"
          >
            <input
              ref={apiIdRef}
              type="text"
              required
              inputMode="numeric"
              autoComplete="off"
              aria-label={t("telegram.credentialsIdLabel")}
              placeholder={t("telegram.credentialsIdLabel")}
              className="h-11 min-w-0 rounded-[8px] border border-border bg-canvas px-2 text-[11.5px] outline-none focus-visible:ring-2 focus-visible:ring-accent/40 sm:h-8"
            />
            <input
              ref={apiHashRef}
              type="password"
              required
              autoComplete="off"
              aria-label={t("telegram.credentialsHashLabel")}
              placeholder={t("telegram.credentialsHashLabel")}
              className="h-11 min-w-0 rounded-[8px] border border-border bg-canvas px-2 text-[11.5px] outline-none focus-visible:ring-2 focus-visible:ring-accent/40 sm:h-8"
            />
            <button
              type="submit"
              disabled={busy}
              className="h-11 shrink-0 rounded-[8px] border border-border bg-canvas px-2.5 text-[11px] font-semibold hover:bg-sunken disabled:cursor-not-allowed disabled:opacity-45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 sm:h-8"
            >
              {t("telegram.credentialsSave")}
            </button>
          </form>
          <p className="text-[10px] leading-snug text-muted">{t("telegram.credentialsSource")}</p>
        </>
      ) : null}

      {phase === "disconnected" && !needsCredentials ? (
        <>
          <p className="text-[10.5px] leading-snug text-muted">{t("telegram.connectHint")}</p>
          <ActionButton label={t("telegram.connect")} onClick={() => void state.connect()} disabled={busy} />
        </>
      ) : null}

      {phase === "starting" ? spinnerLine(t("telegram.status.starting")) : null}
      {phase === "verifying" ? spinnerLine(t("telegram.status.verifying")) : null}

      {phase === "awaiting_scan" && status?.login ? (
        <>
          {status.login.qr ? <QrImage url={status.login.qr.url} /> : <span className="mx-auto text-[12px] text-primary">{t("telegram.qrGenerating")}</span>}
          <p className="text-[10.5px] leading-snug text-muted">{t("telegram.qrHint")}</p>
          <div className="flex justify-end">{cancelButton}</div>
        </>
      ) : null}

      {phase === "awaiting_password" && status?.login ? (
        <>
          {status.login.passwordError ? (
            <p role="alert" className="text-[10.5px] font-semibold text-danger">{t("telegram.passwordInvalid")}</p>
          ) : null}
          <form
            onSubmit={(event) => {
              event.preventDefault();
              const input = passwordRef.current;
              if (busy || !input || input.value === "") return;
              const entered = input.value;
              input.value = "";
              void state.submitPassword(entered);
            }}
            className="flex items-center gap-2"
          >
            <input
              ref={passwordRef}
              type="password"
              required
              autoComplete="off"
              aria-label={t("telegram.passwordLabel")}
              placeholder={t("telegram.passwordPlaceholder")}
              className="h-11 min-w-0 flex-1 rounded-[8px] border border-border bg-canvas px-2 text-[11.5px] outline-none focus-visible:ring-2 focus-visible:ring-accent/40 sm:h-8"
            />
            <button
              type="submit"
              disabled={busy}
              className="h-11 shrink-0 rounded-[8px] border border-border bg-canvas px-2.5 text-[11px] font-semibold hover:bg-sunken disabled:cursor-not-allowed disabled:opacity-45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 sm:h-8"
            >
              {t("telegram.passwordSubmit")}
            </button>
          </form>
          <p className="text-[10px] leading-snug text-muted">{t("telegram.passwordHint")}</p>
          <div className="flex justify-end">{cancelButton}</div>
        </>
      ) : null}

      {phase === "connected" ? (
        <>
          <div className="flex min-w-0 items-baseline gap-1.5 text-[11px]">
            <span className="shrink-0 text-muted">{t("telegram.connectedAs")}</span>
            <span className="truncate font-semibold text-primary">{status?.identity?.name}</span>
            {status?.identity?.username ? <span className="truncate font-mono text-[10px] text-muted">@{status.identity.username}</span> : null}
          </div>
          {checkedAt ? <p className="text-[9.5px] font-semibold text-secondary">{t("telegram.lastCheck", { time: checkedAt })}</p> : null}
        </>
      ) : null}

      {phase === "expired" ? (
        <>
          <p className="text-[10.5px] leading-snug text-muted">{t("telegram.expiredHint")}</p>
          <ActionButton label={t("telegram.reconnect")} onClick={() => void state.connect()} disabled={busy} />
        </>
      ) : null}

      {/* #1070: while the credentials form is up, the error card and its
          Retry would restart enrollment without credentials — the form's
          own hint already explains the state, so they stay hidden. */}
      {phase === "error" && !needsCredentials ? (
        <>
          <p role="alert" className="text-[10.5px] font-semibold leading-snug text-danger">
            {t(telegramErrKey(status?.error?.code ?? "bridge_failed"))}
          </p>
          <ActionButton
            label={t("telegram.retry")}
            onClick={() => void (status?.credentialRef ? state.refresh(true) : state.connect())}
            disabled={busy}
          />
        </>
      ) : null}

      {/* #1086: the Daily Report lives in this same panel — settings,
          history and one rendered report — and only once an account is
          actually connected, which is also the condition its telegram
          grant is tied to. */}
      {phase === "connected" && reports ? <TelegramReportsSection state={reports} onClose={onClose} /> : null}

      {(phase === "connected" || phase === "expired"
        || (phase === "error" && (status?.credentialRef || status?.error?.code === "session_unsafe"))) ? (
        <div className="flex flex-col gap-1 border-t border-border pt-1.5">
          {phase !== "expired" && !(phase === "error" && status?.error?.code === "session_unsafe") ? (
            <div className="flex items-center">
              <ConfirmingAction
                label={t("telegram.logout")}
                prompt={t("telegram.logoutConfirm")}
                onConfirm={() => void state.logout()}
                disabled={busy}
              />
            </div>
          ) : null}
          <div className="flex items-center">
            <ConfirmingAction
              label={t("telegram.deleteLocal")}
              prompt={t("telegram.deleteLocalConfirm")}
              onConfirm={() => void state.deleteLocal()}
              disabled={busy}
              icon={<Trash2 className="h-3 w-3" aria-hidden />}
            />
          </div>
        </div>
      ) : null}
    </>
  );
}
