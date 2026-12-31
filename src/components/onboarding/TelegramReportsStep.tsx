"use client";

import { ChevronRight, Send } from "lucide-react";
import { useEffect, useState, type MutableRefObject } from "react";

import { AddChatForm, ChatRow, ERROR_KEYS, TokenForm } from "@/components/TelegramBot";
import type { TelegramBotState } from "@/hooks/useTelegramBot";
import { useLocale } from "@/lib/i18n";

import type { GuideProject } from "./ProjectStep";

/**
 * The setup guide's optional step (docs/design/orchestrator-reports.md §5.6):
 * choose the Telegram chat the project's orchestrator reports also go to. It
 * is built from the bot panel's own pieces over the same operator-only routes,
 * so there is no second path to the bot: the token form when no bot is
 * connected, the chats that accept posts as choices, and the panel's own
 * switch for a chat the bot is in but may not post to yet. "Log only" is
 * always a choice, and Skip writes nothing. The operator's stored choice is
 * preselected and marked in use. A project that never chose posts to no chat,
 * however many chats the bot may post in (`effectiveReportTelegram`): the step
 * says it is not reporting to Telegram, and nothing is preselected or marked
 * in use until the operator picks. A chosen chat that agents may not post in
 * now is still where the Viewer addresses reports, so it stays in the list,
 * chosen and in use, but it cannot be picked or saved again until the
 * operator allows it or picks another.
 *
 * The step is numbered, with "Continue" in the dialog's footer, only when a bot
 * is already connected: Continue saves what is chosen (the dialog moves on once
 * the write is kept) and moves on without writing when nothing is. Without a
 * bot it sits under "Later", where connecting is the step's own action and the
 * footer's one way out is "Back to setup".
 */

const LOG_ONLY = "\u0000log-only";

export type TelegramReportsOutcome = { chat: string; name: string; topicId?: number } | { link: string; name: string } | null;

type ProjectReportSettings = {
  /** The operator's choice: a chat, "Log only" (`chat: null`), or null when never chosen. */
  reportTelegram: { chat: string | null; name?: string; topicId?: number } | null;
  /** Where reports go now besides the log: the chosen chat, else null. */
  reportDestination: { chat: string; name: string; topicId?: number; source: "chosen" } | null;
  reportNameSuggestion: string | null;
};

function settingsOf(body: Partial<ProjectReportSettings>): ProjectReportSettings {
  return {
    reportTelegram: body.reportTelegram ?? null,
    reportDestination: body.reportDestination ?? null,
    reportNameSuggestion: body.reportNameSuggestion ?? null,
  };
}

async function readSettings(project: string): Promise<ProjectReportSettings | null> {
  try {
    const response = await fetch(`/api/projects/settings?project=${encodeURIComponent(project)}`, { cache: "no-store" });
    if (!response.ok) return null;
    return settingsOf(await response.json() as Partial<ProjectReportSettings>);
  } catch {
    return null;
  }
}

/** The operator's stored choice as a radio value, null when they never chose. */
function destinationInUse(settings: ProjectReportSettings): string | null {
  const choice = settings.reportTelegram;
  return choice ? choice.chat ?? LOG_ONLY : null;
}

type StepProps = {
  project: GuideProject | null;
  /** The dialog's one read of the bot, so the step list and this step agree. */
  bot: TelegramBotState;
  /** True when the dialog's footer Continue saves the step; false under "Later", where "Use this" is in the body. */
  numbered: boolean;
  /** Set to the footer's save: null when nothing is chosen (Continue then moves on), else the write, true once kept. */
  actionRef?: MutableRefObject<(() => Promise<boolean> | null) | null>;
  /** The destination was written; null is "log only". */
  onSaved: (outcome: TelegramReportsOutcome) => void;
};

export function TelegramReportsStep(props: StepProps) {
  const { t } = useLocale();
  if (!props.project) return <p data-onboarding-telegram="no-project" className="text-body text-secondary">{t("onboarding.telegram.noProject")}</p>;
  return <TelegramReportsBody {...props} project={props.project} />;
}

function TelegramReportsBody({ project, bot, numbered, actionRef, onSaved }: StepProps & { project: GuideProject }) {
  const { t } = useLocale();
  /* What the operator clicked or typed here; until then the step shows what
     is in use now. */
  const [picked, setPicked] = useState<string | null>(null);
  const [typedName, setTypedName] = useState<string | null>(null);
  const [link, setLink] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<TelegramReportsOutcome | undefined>(undefined);
  const [failed, setFailed] = useState<string | null>(null);
  const [settings, setSettings] = useState<ProjectReportSettings | null>(null);

  useEffect(() => {
    let cancelled = false;
    void readSettings(project.project).then((settings) => {
      if (cancelled || !settings) return;
      setSettings(settings);
    });
    return () => { cancelled = true; };
  }, [project]);

  const status = bot.status;
  const connected = status?.connected === true;
  const members = status?.chats.filter((chat) => chat.member) ?? [];
  const postable = members.filter((chat) => chat.postable && chat.alias);
  /* A private chat agents may write to by default needs no switching on; it
     becomes a destination by its id, in the field above. */
  const notYet = members.filter((chat) => !(chat.postable && (chat.alias || chat.type === "private")));
  const inUse = settings && status ? destinationInUse(settings) : null;
  /* Settings read and nothing chosen: no chat receives reports yet. */
  const notReporting = settings !== null && status !== null && inUse === null;
  /* The chosen chat when it refuses posts now: the switch was turned off, the
     alias changed, or the bot left. */
  const refused = inUse && inUse !== LOG_ONLY && !postable.some((chat) => chat.alias === inUse) ? inUse : null;
  const refusedChat = refused ? status?.chats.find((chat) => chat.alias === refused || chat.chatId === refused) ?? null : null;
  /* The step starts on the stored choice; a project that never chose starts
     on nothing, and the operator picks. A pick of a chat that no longer
     accepts posts is gone with its radio. */
  const pickedLive = picked === LOG_ONLY || postable.some((chat) => chat.alias === picked) ? picked : null;
  const choice = pickedLive ?? inUse;
  /* The name in the field is the chosen chat's, else GitHub's to suggest. */
  const name = typedName ?? (settings?.reportTelegram?.name || settings?.reportNameSuggestion || "");
  const chatChosen = choice !== null && choice !== LOG_ONLY;
  const nameMissing = (chatChosen || link.trim() !== "") && name.trim() === "";
  const canSave = (link.trim() !== "" || choice !== null && choice !== refused) && !nameMissing && !saving;

  const save = async (): Promise<boolean> => {
    if (!canSave) return false;
    setSaving(true);
    setFailed(null);
    const outcome: TelegramReportsOutcome = link.trim() ? { link: link.trim(), name: name.trim() }
      : chatChosen ? { chat: choice!, name: name.trim(), ...(choice === inUse && settings?.reportTelegram?.topicId ? { topicId: settings.reportTelegram.topicId } : {}) } : null;
    /* «Log only» or a chat the bot already lists shows as stored at once; a
       refusal puts the stored choice back beside the reason (audit B30, B42).
       A pasted link waits: the server proves the chat with Telegram. */
    const before = { settings, saved };
    if (!outcome || !("link" in outcome)) {
      if (settings) setSettings({ ...settings, reportTelegram: outcome ?? { chat: null } });
      setSaved(outcome ? { chat: outcome.chat, name: outcome.name, topicId: outcome.topicId } : null);
    }
    try {
      const response = await fetch("/api/projects/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ project: project.project, reportTelegram: outcome }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { message?: unknown };
        throw new Error("link" in (outcome ?? {}) && typeof body.message === "string" ? body.message : "");
      }
      const updated = settingsOf(await response.json().catch(() => ({})) as Partial<ProjectReportSettings>);
      setSettings(updated);
      if (outcome && "link" in outcome) await bot.refresh();
      setLink("");
      setPicked(updated.reportTelegram?.chat ?? LOG_ONLY);
      setSaved(updated.reportTelegram?.chat ? { chat: updated.reportTelegram.chat, name: updated.reportTelegram.name ?? name.trim(), topicId: updated.reportTelegram.topicId } : null);
      onSaved(outcome);
      return true;
    } catch (error) {
      if (!outcome || !("link" in outcome)) { setSettings(before.settings); setSaved(before.saved); }
      setFailed(error instanceof Error ? error.message : "");
      return false;
    } finally {
      setSaving(false);
    }
  };
  /* Continue saves what is chosen; with nothing chosen it has nothing to write. */
  const somethingChosen = link.trim() !== "" || (choice !== null && choice !== refused);
  useEffect(() => {
    if (!actionRef) return;
    actionRef.current = connected && somethingChosen ? () => save() : null;
    return () => { actionRef.current = null; };
  });

  const radio = (value: string, label: string, detail: string | null) => {
    const on = choice === value;
    const used = inUse === value;
    const refusing = value === refused;
    return (
      <button
        key={value}
        type="button"
        role="radio"
        aria-checked={on}
        disabled={refusing}
        data-onboarding-report-chat={value === LOG_ONLY ? "log-only" : value}
        onClick={() => { setPicked(value); setLink(""); setSaved(undefined); }}
        className={`flex w-full items-center gap-3 rounded-[10px] border px-3 py-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:cursor-not-allowed max-sm:py-3 ${on ? "border-accent/50 bg-accent-soft/50" : "border-border bg-card hover:bg-sunken"}`}
      >
        <span aria-hidden className={`grid h-4 w-4 shrink-0 place-items-center rounded-full border-2 ${on ? "border-accent" : "border-strong"}`}>
          {on ? <span className="h-2 w-2 rounded-full bg-accent" /> : null}
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-body font-semibold text-primary">{label}</span>
          {detail ? <span className="truncate font-mono text-[11px] text-muted">{detail}</span> : null}
          {used ? (
            <span data-onboarding-report-in-use="chosen" className="text-caption font-semibold leading-snug text-accent">
              {t("onboarding.telegram.inUse")}
            </span>
          ) : null}
          {refusing ? (
            <span data-onboarding-report-refused="" className="text-caption leading-snug text-warning">{t("onboarding.telegram.refused")}</span>
          ) : null}
        </span>
      </button>
    );
  };

  const action = "inline-flex h-8 items-center justify-center rounded-[8px] px-4 text-ui font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:cursor-not-allowed disabled:opacity-45 max-sm:h-11 max-sm:flex-1";

  return (
    <div data-onboarding-telegram="" className="flex flex-col gap-4">
      {bot.failure ? (
        <p role="alert" className="rounded-[6px] bg-danger-soft px-2 py-1 text-ui font-semibold leading-snug text-danger">
          {t(ERROR_KEYS[bot.failure.code] ?? "telegram.actionFailed")}
        </p>
      ) : null}

      {!connected ? (
        <div className="flex max-w-[420px] flex-col gap-2">
          <p className="text-body leading-[1.45] text-secondary">{t("onboarding.telegram.connectLead")}</p>
          <TokenForm busy={bot.busy} onConnect={(token) => void bot.connect(token)} />
        </div>
      ) : (
        <>
          <div className="flex min-w-0 items-center gap-2 text-ui font-semibold text-secondary">
            <Send className="h-4 w-4 shrink-0 text-accent" aria-hidden />
            <span className="min-w-0 truncate">{t("onboarding.telegram.bot", { name: status?.bot?.name ?? "" })}</span>
          </div>
          <div className="flex flex-col gap-2">
            <div className="text-label font-semibold uppercase tracking-[0.06em] text-muted">{t("onboarding.telegram.choose")}</div>
            {notReporting ? <p data-onboarding-report-not-reporting="" className="text-ui leading-snug text-secondary">{t("onboarding.telegram.notReporting")}</p> : null}
            <div role="radiogroup" aria-label={t("onboarding.telegram.choose")} className="flex flex-col gap-2">
              {refused ? radio(refused, `${refusedChat?.title ?? refused}${settings?.reportTelegram?.topicId ? ` · ${t("telegram.reportTopic", { id: settings.reportTelegram.topicId })}` : ""}`, refused) : null}
              {postable.map((chat) => radio(chat.alias!, `${chat.title}${inUse === chat.alias && settings?.reportTelegram?.topicId ? ` · ${t("telegram.reportTopic", { id: settings.reportTelegram.topicId })}` : ""}`, chat.alias))}
              {radio(LOG_ONLY, t("onboarding.telegram.logOnly"), null)}
            </div>
            <input type="text" value={link} onChange={(event) => { setLink(event.target.value); setSaved(undefined); }}
              aria-label={t("telegram.reportLink")} placeholder={t("telegram.reportLink")}
              className="h-11 w-full min-w-0 rounded-[8px] border border-border bg-card px-2 text-body text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40" />
          </div>
          {members.length === 0 ? <p className="text-ui text-muted">{t("onboarding.telegram.noChats")}</p> : null}
          <details data-onboarding-report-add="" open={postable.length === 0 ? true : undefined} className="group max-w-[480px]">
            <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1 text-ui font-semibold text-secondary sm:min-h-8 [&::-webkit-details-marker]:hidden">
              <ChevronRight className="h-3.5 w-3.5 shrink-0 transition-transform group-open:rotate-90" aria-hidden />
              {t("telegram.bot.addTitle")}
            </summary>
            <div className="pt-1">
              <AddChatForm state={bot} onAdded={(alias) => { setPicked(alias); setSaved(undefined); }} />
            </div>
          </details>
          {notYet.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              <div className="text-label font-semibold uppercase tracking-[0.06em] text-muted">{t("onboarding.telegram.allowMore")}</div>
              <ul className="flex max-w-[480px] flex-col gap-1">
                {notYet.map((chat) => (
                  <ChatRow key={chat.chatId} chat={chat} botSeesAll={status?.bot?.canReadAllGroupMessages === true} busy={bot.busy} onSave={(chatId, alias, postAllowed) => void bot.setChat(chatId, alias, postAllowed)} />
                ))}
              </ul>
            </div>
          ) : null}
          <label className="flex max-w-[420px] flex-col gap-1">
            <span className="text-label font-semibold uppercase tracking-[0.06em] text-muted">{t("onboarding.telegram.name")}</span>
            <input
              type="text"
              value={name}
              maxLength={60}
              autoComplete="off"
              data-onboarding-report-name=""
              aria-invalid={nameMissing}
              onChange={(event) => { setTypedName(event.target.value); setSaved(undefined); }}
              className={`h-11 rounded-[8px] border bg-canvas px-2.5 text-body outline-none focus-visible:ring-2 focus-visible:ring-accent/40 sm:h-9 ${nameMissing ? "border-danger" : "border-border"}`}
            />
            {chatChosen ? <span className={`text-caption leading-snug ${nameMissing ? "text-danger" : "text-muted"}`}>{t("onboarding.telegram.nameHint")}</span> : null}
          </label>
        </>
      )}

      <p className="max-w-[520px] text-ui leading-[1.45] text-secondary">{t("onboarding.telegram.rule")}</p>

      {failed !== null ? <p role="alert" className="text-ui font-semibold text-danger">{failed || t("onboarding.telegram.failed")}</p> : null}
      {saved !== undefined ? (
        <p role="status" data-onboarding-report-saved="" className="text-ui font-semibold text-success">
          {saved && "chat" in saved ? t("onboarding.telegram.savedChat", { chat: `${saved.chat}${saved.topicId ? ` · ${t("telegram.reportTopic", { id: saved.topicId })}` : ""}` }) : t("onboarding.telegram.savedLog")}
        </p>
      ) : null}

      {/* Numbered: the footer's Continue saves. Under "Later" with a bot the
          body keeps its own filled action; with no bot connecting is the action. */}
      {connected && !numbered ? (
        <div className="flex gap-2">
          <button type="button" data-onboarding-telegram-save="" disabled={!canSave} onClick={() => void save()} className={`${action} bg-brand text-on-brand hover:opacity-90`}>
            {t("onboarding.telegram.save")}
          </button>
        </div>
      ) : null}
    </div>
  );
}
