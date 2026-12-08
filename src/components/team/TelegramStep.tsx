"use client";

import { Send } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useLocale } from "@/lib/i18n";

import { errorText, TelegramCodeForm, type TelegramState } from "./SignInCard";
import { BUTTON, teamRequest } from "./ui";

/** Link Telegram for an already signed-in member using the bot’s one-time code. */
interface Request { id: string; proof: string; url: string; stage: "waiting" | "code" }

const POLL_MS = 3_000;

export function TelegramStep({ onDone, onMessage }: {
  /** The step reached its goal; the host reads the new state. */
  onDone: () => void;
  /** A refusal or expiry to show beside the step, or null to clear it. */
  onMessage: (message: string | null) => void;
}) {
  const { t } = useLocale();
  const [request, setRequest] = useState<Request | null>(null);
  const [busy, setBusy] = useState(false);
  const host = useRef({ onDone, onMessage, t });
  useEffect(() => { host.current = { onDone, onMessage, t }; });

  const end = (message?: string) => {
    setRequest(null);
    if (message) host.current.onMessage(message);
  };

  const settle = (state: TelegramState, message?: string) => {
    if (state.state === "waiting" || state.state === "code_sent") return;
    if (message) return end(message);
    if (state.state === "linked") { end(); return host.current.onDone(); }
    const text = host.current.t;
    end(state.state === "taken" ? text("team.error.telegramTaken") : text("team.signIn.expired"));
  };

  const start = async () => {
    setBusy(true);
    onMessage(null);
    const answer = await teamRequest<{ id: string; proof: string; url: string }>("/api/team/session/telegram", { body: { purpose: "link" } });
    setBusy(false);
    if (!answer.ok) return onMessage(answer.code === "telegram_unavailable" ? t("team.telegram.unavailable") : errorText(t, answer));
    setRequest({ ...answer.body, stage: "waiting" });
    window.open(answer.body.url, "_blank", "noopener");
  };

  /* Waiting for the bot to hear Start; the person types the code only after it is sent, so nothing polls then. */
  const waiting = request?.stage === "waiting" ? request : null;
  useEffect(() => {
    if (!waiting) return;
    let alive = true;
    let timer: number | undefined;
    const poll = async () => {
      const answer = await teamRequest<TelegramState>(`/api/team/session/telegram/${waiting.id}`, { body: { proof: waiting.proof } });
      if (!alive) return;
      if (answer.ok && answer.body.state === "code_sent") {
        setRequest((now) => (now?.id === waiting.id ? { ...now, stage: "code" } : now));
        return;
      }
      if (answer.ok && answer.body.state !== "waiting") return settle(answer.body);
      timer = window.setTimeout(poll, POLL_MS);
    };
    timer = window.setTimeout(poll, POLL_MS);
    return () => { alive = false; window.clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by the request id
  }, [waiting?.id]);

  if (request?.stage === "code") {
    return (
      <div data-telegram-step-stage="code">
        <TelegramCodeForm id={request.id} proof={request.proof} onError={onMessage} onState={settle} />
      </div>
    );
  }
  if (request) {
    return (
      <div className="flex flex-col items-start gap-2" data-telegram-step-stage="waiting">
        <p className="flex items-center gap-2 text-balance text-ui text-secondary" aria-live="polite">
          <span className="h-1.5 w-1.5 rounded-full bg-accent motion-safe:animate-pulse" aria-hidden />{t("team.telegram.waiting")}
        </p>
        <a href={request.url} target="_blank" rel="noreferrer" className={BUTTON.text} data-telegram-step-open="">
          <Send className="h-3.5 w-3.5" aria-hidden />{t("team.signIn.openTelegram")}
        </a>
      </div>
    );
  }
  return (
    <button type="button" disabled={busy} className={`${BUTTON.small} self-start`} onClick={() => void start()}
      data-telegram-step="link" data-team-link-telegram="">
      <Send className="h-3.5 w-3.5" aria-hidden />{t("team.telegram.link")}
    </button>
  );
}
