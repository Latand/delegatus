"use client";

import { useOwnerReadsWithheld } from "@/components/team/teamClient";
import { ChevronRight, Send } from "lucide-react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

import { useAnchoredBox } from "@/components/feed/SpeakMenu";
import { Z } from "@/components/layers";
import { useModalLayer } from "@/components/modalLayer";
import { ChatAvatar } from "@/components/telegram/ChatAvatar";
import { AddChatForm, ERROR_KEYS, TokenForm } from "@/components/TelegramBot";
import { useTelegramBot } from "@/hooks/useTelegramBot";
import { useLocale, type TFunction } from "@/lib/i18n";

/*
 * The orchestrator's Reports section (docs/design/orchestrator-reports.md
 * §5.6): whether this project's reports also go to Telegram, and to which
 * group. Every project is set on its own seat, so different projects report to
 * different groups; the stored choice is the project's `reportTelegram` in
 * project-settings.json, written through PUT /api/projects/settings, which
 * holds the operator-only and allowlist checks.
 *
 * The opt-in stays explicit: a project that never chose reports to the log
 * only, and switching Telegram on writes nothing until a group is picked.
 * Switching it off on a project that posts stores "Log only". The group
 * picker lists the chats the bot may post in, each with its Telegram photo
 * (`ChatAvatar`, read through the bot on the server), and a chat can be added by its
 * id or @username right there, for a post-only bot that never hears of the
 * groups it joins. The desktop opens it from a chip in the seat's own row, the
 * phone from a row in the seat sheet.
 */

export type ProjectReportSettings = {
  /** A chat, "Log only" (`chat: null`), or null when never chosen. */
  reportTelegram: { chat: string | null; name?: string; topicId?: number } | null;
  /** The chosen chat's title, which names it on the closed chip. */
  reportChatTitle: string | null;
  reportNameSuggestion: string | null;
};

/** What a write asks the server for; null is "Log only". */
export type ReportOutcome = { chat: string; name: string; topicId?: number } | { link: string; name: string } | null;

/** How one choice ended. `latest` is false once a later choice replaced it:
    its answer then says nothing about what the section shows. */
export type ReportSaveResult = { stored: boolean; latest: boolean };

type ReportsView = {
  settings: ProjectReportSettings | null;
  /** The latest choice while its answer is awaited, undefined when settled. */
  wanted: ReportOutcome | undefined;
  /** Why the latest choice was refused; empty without a reason of its own. */
  failed: string | null;
  notice: "topic_removed" | null;
};

export type ProjectReportsRead = ReportsView & {
  /** Stores the choice after any write already on its way. `drawn`, when the
      client can tell the result (Log only, a chat the bot already lists), is
      shown at once and taken back on a refusal (audit B30, B42). */
  save(outcome: ReportOutcome, drawn?: ProjectReportSettings): Promise<ReportSaveResult>;
  /** Reads the stored choice again: the overview may have moved it. */
  reload(): void;
  /** The section drew the refusal, so nothing keeps it once it closes. */
  shown(): void;
  /** Follows the choice through a slow add. The returned call ends it and says
      whether another destination was chosen meanwhile, and the latest name. */
  follow(): () => { moved: boolean; name: string | undefined };
};

function settingsOf(body: Partial<ProjectReportSettings>): ProjectReportSettings {
  return { reportTelegram: body.reportTelegram ?? null, reportChatTitle: body.reportChatTitle ?? null, reportNameSuggestion: body.reportNameSuggestion ?? null };
}

/** Where a choice sends reports, whatever its name; null is the log only. */
function destinationOf(choice: ReportOutcome | ProjectReportSettings["reportTelegram"]): string | null {
  return choice === null ? null : "link" in choice ? choice.link : choice.chat;
}

type PendingChoice = { outcome: ReportOutcome; drawn?: ProjectReportSettings; settle(result: ReportSaveResult): void };

const EMPTY_VIEW: ReportsView = { settings: null, wanted: undefined, failed: null, notice: null };
/* A link write asks Telegram on the server, 20 s per call; past this bound the
   write counts as refused, so it cannot hold a later choice back for good. */
const WRITE_TIMEOUT_MS = 60_000;

/**
 * The one writer of a project's report choice, shared by every surface that
 * shows it (the chip, its popover, the phone's row and sheet). One write is on
 * its way at a time and only the latest choice waits behind it, so the server
 * stores them in the order they were made. It lives outside React: a choice
 * made as its control closes is still sent, and the surface that stays or comes
 * back shows it, with its refusal.
 */
class ProjectReportsWriter {
  view: ReportsView = EMPTY_VIEW;
  private stored: ProjectReportSettings | null = null;
  private sending: PendingChoice | null = null;
  private waiting: PendingChoice | null = null;
  private failed: string | null = null;
  private notice: ReportsView["notice"] = null;
  /** A refusal no section has drawn yet. */
  private unshown = false;
  /** The newest read or write; an older read's answer is dropped. */
  private turn = 0;
  /** Choices that changed where reports go; a name edit is none. */
  private moves = 0;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly project: string) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    if (!writers.has(this.project)) writers.set(this.project, this);
    return () => {
      this.listeners.delete(listener);
      this.retire();
    };
  };

  readonly reload = (): void => { void this.read(); };

  readonly shown = (): void => { this.unshown = false; };

  readonly follow = (): (() => { moved: boolean; name: string | undefined }) => {
    const before = this.moves;
    /* Subscribed, so a section that opens meanwhile finds this same writer. */
    const release = this.subscribe(() => {});
    return () => {
      release();
      return { moved: this.moves !== before, name: (this.view.wanted ?? this.view.settings?.reportTelegram)?.name };
    };
  };

  readonly save = (outcome: ReportOutcome, drawn?: ProjectReportSettings): Promise<ReportSaveResult> => {
    /* A section saves as it unmounts, after its last surface let this writer
       go. The surface that comes back must find the writer that is sending. */
    const held = writers.get(this.project);
    if (held && held !== this) return held.save(outcome, drawn);
    writers.set(this.project, this);
    const latest = this.waiting ?? this.sending;
    if (destinationOf(outcome) !== destinationOf(latest ? latest.outcome : this.stored?.reportTelegram ?? null)) this.moves += 1;
    return new Promise((settle) => {
      this.turn += 1;
      this.waiting?.settle({ stored: false, latest: false });
      this.waiting = { outcome, drawn, settle };
      this.failed = null;
      this.unshown = false;
      this.notice = null;
      if (this.sending) this.emit();
      else void this.drain();
    });
  };

  /** A read under a write could answer with the choice before it. The write's
      own answer is newer, and a refusal reads again. */
  private async read(): Promise<void> {
    if (this.sending) return;
    const mine = ++this.turn;
    try {
      const response = await fetch(`/api/projects/settings?project=${encodeURIComponent(this.project)}`, { cache: "no-store" });
      if (!response.ok) return;
      const settings = settingsOf(await response.json() as Partial<ProjectReportSettings>);
      if (mine !== this.turn) return;
      this.stored = settings;
      this.emit();
    } catch {
      // The chip keeps its last face; the next open reads again.
    }
  }

  private async drain(): Promise<void> {
    let refused = false;
    while (this.waiting) {
      const choice = this.waiting;
      this.sending = choice;
      this.waiting = null;
      this.emit();
      let reason: string | null = null;
      let notice: ReportsView["notice"] = null;
      try {
        const response = await fetch("/api/projects/settings", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ project: this.project, reportTelegram: choice.outcome }),
          signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
        });
        const body = await response.json().catch(() => ({})) as Partial<ProjectReportSettings> & { notice?: unknown; message?: unknown };
        if (response.ok) {
          this.stored = settingsOf(body);
          notice = body.notice === "topic_removed" ? "topic_removed" : null;
        } else {
          reason = choice.outcome && "link" in choice.outcome && typeof body.message === "string" ? body.message : "";
        }
      } catch {
        reason = "";
      }
      refused = reason !== null;
      const latest = this.waiting === null;
      if (latest) {
        this.sending = null;
        this.failed = reason;
        this.unshown = refused;
        this.notice = notice;
        this.emit();
      }
      choice.settle({ stored: !refused, latest });
    }
    if (refused && this.listeners.size > 0) this.reload();
    this.retire();
  }

  private emit(): void {
    const latest = this.waiting ?? this.sending;
    this.view = {
      settings: this.waiting?.drawn ?? this.sending?.drawn ?? this.stored,
      wanted: latest ? latest.outcome : undefined,
      failed: this.failed,
      notice: this.notice,
    };
    for (const listener of [...this.listeners]) listener();
  }

  /** Kept only while something shows it, a write is on its way or a refusal
      waits to be shown. */
  private retire(): void {
    if (this.listeners.size === 0 && !this.sending && !this.unshown && writers.get(this.project) === this) writers.delete(this.project);
  }
}

const writers = new Map<string, ProjectReportsWriter>();

function writerOf(project: string): ProjectReportsWriter {
  const held = writers.get(project);
  if (held) return held;
  const writer = new ProjectReportsWriter(project);
  writers.set(project, writer);
  return writer;
}

export function useProjectReports(project: string): ProjectReportsRead {
  /* Keyed by project, so a project switch never shows the previous one's. */
  const writer = useMemo(() => writerOf(project), [project]);
  const view = useSyncExternalStore(writer.subscribe, () => writer.view, () => EMPTY_VIEW);
  useEffect(() => { writer.reload(); }, [writer]);
  return useMemo(() => ({ ...view, save: writer.save, reload: writer.reload, shown: writer.shown, follow: writer.follow }), [view, writer]);
}

/** The chat the project posts to, or null for the log only. */
function chosenChat(settings: ProjectReportSettings | null): string | null {
  return settings?.reportTelegram?.chat ?? null;
}

/** The closed chip's value and its one-line reading. A chat is named by its
    title, as the picker and the overview name it: aliases that share a
    prefix truncate alike. */
export function seatReportsReading(settings: ProjectReportSettings | null, t: TFunction): { face: string; line: string; chat: string | null } {
  const chat = chosenChat(settings);
  const title = (settings?.reportChatTitle || chat) + (settings?.reportTelegram?.topicId ? ` · ${t("telegram.reportTopic", { id: settings.reportTelegram.topicId })}` : "");
  return chat && title
    ? { face: title, line: t("seatReports.toChat", { chat: title }), chat }
    : { face: t("seatReports.faceLog"), line: t("seatReports.logOnly"), chat: null };
}

export function SeatReportsBody({ project, projectName, reports, surface }: {
  project: string;
  projectName: string;
  reports: ProjectReportsRead;
  surface: "desktop" | "mobile";
}) {
  const { t } = useLocale();
  const withheld = useOwnerReadsWithheld();
  const bot = useTelegramBot(!withheld);
  const phone = surface === "mobile";
  const settings = reports.settings;
  const stored = chosenChat(settings);
  const wanted = reports.wanted;
  /* A pasted link the server is still resolving: no chat to show yet, and the
     destination every later edit starts from. */
  const wantedLink = wanted && "link" in wanted ? wanted.link : null;
  /* What the operator did here and has not sent; null shows what is stored or
     on its way. */
  const [draftOn, setDraftOn] = useState<boolean | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [typedName, setTypedName] = useState<string | null>(null);
  const [typedLink, setTypedLink] = useState<string | null>(null);
  /* The link last refused stays in its field; only that field sends it again. */
  const [refusedLink, setRefusedLink] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const status = withheld ? null : bot.status;
  const connected = status?.connected === true;
  const postable = status?.chats.filter((chat) => chat.member && chat.postable && chat.alias) ?? [];
  const on = draftOn ?? (stored !== null || wantedLink !== null);
  /* The chosen chat when agents may not post in it now: it stays listed as
     chosen, so the section says where the Viewer addresses reports. */
  const refused = stored && status && !postable.some((chat) => chat.alias === stored) ? stored : null;
  /* A write can add its chat to the bot on the server, and the section that
     sent it may be closed by then, so whichever section shows the chat as
     missing reads the bot's chats again. */
  useEffect(() => {
    if (refused) void bot.refresh();
    // Once for each missing chat; the hook's own poll follows.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refused]);
  const pickedLive = picked !== null && postable.some((chat) => chat.alias === picked) ? picked : null;
  const choice = pickedLive ?? stored;
  const link = typedLink ?? wantedLink ?? "";
  const storedName = wanted?.name ?? settings?.reportTelegram?.name ?? "";
  const name = typedName ?? (storedName || settings?.reportNameSuggestion || "");
  const nameMissing = (choice !== null || link.trim() !== "") && name.trim() === "";
  const title = (alias: string) => status?.chats.find((chat) => chat.alias === alias || chat.chatId === alias)?.title ?? alias;

  const toggle = async () => {
    setSaved(false);
    if (!on) { setDraftOn(true); return; }
    setDraftOn(null);
    setPicked(null);
    setTypedName(null);
    setTypedLink(null);
    /* Off: a project that posts stores "Log only"; one that never chose, or
       already chose the log, keeps its record untouched. */
    if (stored === null && wantedLink === null) return;
    /* «Log only» shows at once; a refusal brings the stored chat back. */
    setSaved(true);
    const result = await reports.save(null, { ...settings!, reportTelegram: { chat: null }, reportChatTitle: null });
    if (result.latest && !result.stored) setSaved(false);
  };
  /* Every edit is stored as it is made: a group when it is pressed, the name
     and a pasted link on blur, on Enter and when the section closes. `pick` is
     the group just pressed, which the render has not applied yet; `fromLink`
     is the link field's own blur or Enter; `latestName` replaces the name a
     closed section last drew. */
  const save = async ({ pick, fromLink = false, latestName }: { pick?: string; fromLink?: boolean; latestName?: string } = {}) => {
    const typed = typedLink?.trim() ?? "";
    const pasted = pick !== undefined || (typed === refusedLink && !fromLink) ? "" : typed;
    const chosen = pick ?? pickedLive;
    const target = chosen ?? stored;
    const named = (latestName ?? name).trim();
    /* A later edit of the name keeps the link still being resolved. */
    const destination = pasted || (chosen === null ? wantedLink ?? "" : "");
    const moved = pasted !== "" || (chosen !== null && (chosen !== stored || wantedLink !== null));
    const renamed = typedName !== null && named !== storedName;
    if (!on || named === "" || !(moved || renamed)) return;
    if (!destination && target === null) return;
    const outcome: NonNullable<ReportOutcome> = destination ? { link: destination, name: named } : { chat: target!, name: named, ...(target === stored && settings?.reportTelegram?.topicId ? { topicId: settings.reportTelegram.topicId } : {}) };
    const byLink = "link" in outcome;
    setDraftOn(null);
    setPicked(null);
    setTypedName(null);
    if (byLink) setTypedLink(null);
    /* A chat the bot already lists is stored without a Telegram request, so it
       shows at once; a pasted link shows once the server resolved it. */
    setSaved(!byLink);
    const result = await reports.save(outcome, byLink ? undefined : { ...settings!, reportTelegram: outcome, reportChatTitle: title(outcome.chat) });
    if (!result.latest) return;
    setSaved(result.stored);
    if (result.stored) return;
    /* The stored choice is back; the typed text returns to its field unless
       something newer was typed there. */
    setDraftOn((held) => held ?? true);
    setTypedName((held) => held ?? outcome.name);
    if (byLink) {
      setTypedLink((held) => held ?? outcome.link);
      setRefusedLink(outcome.link);
    }
  };
  const pickChat = (value: string, latestName?: string) => { setPicked(value === stored ? null : value); setTypedLink(null); setSaved(false); void save({ pick: value, latestName }); };

  /* A press outside, Escape or the sheet's × unmounts a focused field before
     it blurs, so closing sends what is typed. */
  const current = useRef({ save, pickChat });
  useEffect(() => { current.current = { save, pickChat }; });
  const closed = useRef(false);
  useEffect(() => {
    closed.current = false;
    return () => { closed.current = true; void current.current.save(); };
  }, []);

  /* An added chat becomes the choice when Telegram answers, which can be after
     this section closed. A destination chosen meanwhile is the later choice and
     stays, and so does a name saved meanwhile. */
  const addChat = async (chat: string, alias?: string) => {
    const end = reports.follow();
    const added = await bot.addChat(chat, alias);
    const { moved, name: latestName } = end();
    if (added !== null && !moved) current.current.pickChat(added, closed.current ? latestName : undefined);
    return added;
  };

  useEffect(() => { if (reports.failed !== null) reports.shown(); }, [reports]);
  /* A refusal shows beside the list it came from. */
  const failure = reports.failed !== null ? <p role="alert" className="text-ui font-semibold text-danger">{reports.failed || t("seatReports.failed")}</p> : null;
  const control = phone
    ? "h-11 rounded-control border bg-card px-2.5 text-body text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
    : "h-7 rounded-control border bg-card px-2 text-ui text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";

  const radio = (value: string, disabled: boolean) => {
    const checked = choice === value;
    return (
      <button
        key={value}
        type="button"
        role="radio"
        aria-checked={checked}
        disabled={disabled}
        data-seat-reports-chat={value}
        onClick={() => pickChat(value)}
        className={`flex w-full min-w-0 items-center gap-2.5 rounded-control border px-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:cursor-not-allowed ${phone ? "min-h-11 py-2" : "min-h-8 py-1.5"} ${checked ? "border-accent/50 bg-accent-soft/50" : "border-border bg-card hover:bg-sunken"}`}
      >
        <span aria-hidden className={`grid h-4 w-4 shrink-0 place-items-center rounded-full border-2 ${checked ? "border-accent" : "border-strong"}`}>
          {checked ? <span className="h-2 w-2 rounded-full bg-accent" /> : null}
        </span>
        <ChatAvatar chat={value} name={title(value)} size={phone ? 32 : 28} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className={`truncate font-semibold text-primary ${phone ? "text-body" : "text-ui"}`}>{title(value)}{value === stored && settings?.reportTelegram?.topicId ? ` · ${t("telegram.reportTopic", { id: settings.reportTelegram.topicId })}` : ""}</span>
          <span className="truncate font-mono text-caption text-muted">{value}</span>
          {value === refused ? <span data-seat-reports-refused="" className="text-caption leading-snug text-warning">{t("onboarding.telegram.refused")}</span> : null}
        </span>
      </button>
    );
  };

  return (
    <div data-seat-reports-body={project} data-seat-reports-state={stored ? "chat" : "log"} className={`flex min-w-0 flex-col gap-3 ${phone ? "px-4 pb-3" : "p-3"}`}>
      {phone ? null : (
        <p className="min-w-0 truncate text-label font-semibold text-secondary" title={projectName}>
          {t("seatReports.sheetTitle", { project: projectName })}
        </p>
      )}
      <div className={`flex min-w-0 items-center gap-2 ${phone ? "min-h-11" : "min-h-7"}`}>
        <span className="min-w-0 flex-1 text-ui font-semibold text-primary">{t("seatReports.telegram")}</span>
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-label={t("seatReports.telegram")}
          data-seat-reports-switch={on ? "on" : "off"}
          disabled={settings === null}
          onClick={() => void toggle()}
          /* The phone's hit area is 44 px around the tick sheet's own track. */
          className={`inline-flex shrink-0 items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-50 ${phone ? "-mr-1 h-11 w-14" : "h-5 w-9"}`}
        >
          <span aria-hidden className={`relative ${phone ? "h-7 w-12" : "h-5 w-9"} shrink-0 rounded-full border transition-colors ${on ? "border-accent bg-accent" : "border-border bg-sunken"}`}>
            <span className={`absolute top-0.5 ${phone ? "h-5 w-5" : "h-3.5 w-3.5"} rounded-full bg-card shadow-1 transition-all ${on ? (phone ? "left-6" : "left-[18px]") : "left-0.5"}`} />
          </span>
        </button>
      </div>
      <p role="status" data-seat-reports-line="" className="-mt-2 text-ui leading-snug text-secondary">
        {stored ? t("seatReports.toChat", { chat: `${title(stored)}${settings?.reportTelegram?.topicId ? ` · ${t("telegram.reportTopic", { id: settings.reportTelegram.topicId })}` : ""}` }) : on ? t("seatReports.pick") : t("seatReports.logOnly")}
      </p>

      {bot.failure ? (
        <p role="alert" className="rounded-control border border-danger/40 bg-danger/10 px-2 py-1.5 text-ui leading-4 text-danger">
          {t(ERROR_KEYS[bot.failure.code] ?? "telegram.actionFailed")}
        </p>
      ) : null}

      {on && status && !connected ? (
        <div className="flex min-w-0 flex-col gap-2">
          <p className="text-ui leading-snug text-secondary">{t("seatReports.noBot")}</p>
          <TokenForm busy={bot.busy} onConnect={(token) => void bot.connect(token)} />
        </div>
      ) : null}

      {on && connected ? (
        <>
          <div className="flex min-w-0 flex-col gap-1.5">
            <p className="text-label font-semibold uppercase tracking-wide text-muted">{t("seatReports.group")}</p>
            {postable.length === 0 && !refused ? <p className="text-ui leading-snug text-muted">{t("seatReports.noChats")}</p> : null}
            <div role="radiogroup" aria-label={t("seatReports.group")} className="flex min-w-0 flex-col gap-1.5">
              {refused ? radio(refused, true) : null}
              {postable.map((chat) => radio(chat.alias!, false))}
            </div>
            {failure}
            <input type="text" value={link} onChange={(event) => { setTypedLink(event.target.value); setSaved(false); }}
              onBlur={() => void save({ fromLink: true })} onKeyDown={(event) => { if (event.key === "Enter") void save({ fromLink: true }); }}
              aria-label={t("telegram.reportLink")} placeholder={t("telegram.reportLink")}
              className={`${control} w-full min-w-0 border-border`} />
          </div>
          <details data-seat-reports-add="" open={postable.length === 0 ? true : undefined} className="group min-w-0">
            <summary className={`flex cursor-pointer list-none items-center gap-1 text-ui font-semibold text-secondary [&::-webkit-details-marker]:hidden ${phone ? "min-h-11" : "min-h-7"}`}>
              <ChevronRight className="h-3.5 w-3.5 shrink-0 transition-transform group-open:rotate-90" aria-hidden />
              {t("telegram.bot.addTitle")}
            </summary>
            <div className="pt-1">
              <AddChatForm state={{ ...bot, addChat }} />
            </div>
          </details>
          <label className="flex min-w-0 flex-col gap-1">
            <span className="text-label font-semibold uppercase tracking-wide text-muted">{t("onboarding.telegram.name")}</span>
            <input
              type="text"
              value={name}
              maxLength={60}
              autoComplete="off"
              data-seat-reports-name=""
              aria-invalid={nameMissing}
              onChange={(event) => { setTypedName(event.target.value); setSaved(false); }}
              onBlur={() => void save()}
              onKeyDown={(event) => { if (event.key === "Enter") void save(); }}
              className={`${control} w-full ${nameMissing ? "border-danger" : "border-border"}`}
            />
            <span className={`text-caption leading-snug ${nameMissing ? "text-danger" : "text-muted"}`}>{t("onboarding.telegram.nameHint")}</span>
          </label>
          <p data-seat-reports-warning="" className="text-caption leading-snug text-warning">{t("onboarding.telegram.rule")}</p>
        </>
      ) : null}

      {on && connected ? null : failure}
      {saved && reports.failed === null ? (
        <>
          <p data-seat-reports-saved="" className="text-ui font-semibold text-success">
            {stored ? t("onboarding.telegram.savedChat", { chat: title(stored) }) : t("onboarding.telegram.savedLog")}
          </p>
          {reports.notice === "topic_removed" ? <p data-seat-reports-notice="" className="text-ui text-warning">{t("seatReports.topicRemoved")}</p> : null}
        </>
      ) : null}
    </div>
  );
}

const POPOVER_WIDTH = 340;

/**
 * The Reports chip in the seat's own row, beside the tick (#1681's pattern):
 * a send glyph, the setting's name and where reports go, the chat's title or
 * "Log", as the phone's seat-sheet row reads it. Without the name a closed
 * "Log" read as a way to open the report log. Where the row is tight the value
 * gives way first and the name stays (globals.css, `incumbent-host`).
 * Its popover is portalled for the same reason the tick's is: both hosts of
 * the row clip an in-flow popover.
 */
export function SeatReportsChip({ project, projectName, labelled = true }: {
  project: string;
  projectName: string;
  /** Off in a row of settings that names the reports beside the chip. */
  labelled?: boolean;
}) {
  const { t } = useLocale();
  const [openFor, setOpenFor] = useState<string | null>(null);
  const open = openFor === project;
  const anchorRef = useRef<HTMLButtonElement>(null);
  const reports = useProjectReports(project);
  const reading = seatReportsReading(reports.settings, t);
  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        data-seat-reports-chip={reading.chat ? "chat" : "log"}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t("seatReports.chipAria", { line: reading.line })}
        title={reading.line}
        onClick={() => setOpenFor((previous) => (previous === project ? null : project))}
        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-control border border-border bg-card px-2 text-caption font-semibold text-secondary hover:border-accent/45 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
      >
        <Send className={`h-3 w-3 shrink-0 ${reading.chat ? "text-accent" : ""}`} aria-hidden />
        {labelled ? <span data-seat-reports-label>{t("seatReports.label")}</span> : null}
        <span data-seat-reports-value className="inline-flex min-w-0 items-center gap-1 font-normal">
          {labelled ? <span aria-hidden className="text-muted">·</span> : null}
          <span data-seat-reports-face className="max-w-[112px] truncate">{reading.face}</span>
        </span>
      </button>
      {open ? (
        <SeatReportsPopover anchorRef={anchorRef} project={project} projectName={projectName} reports={reports} onClose={() => setOpenFor(null)} />
      ) : null}
    </>
  );
}

function SeatReportsPopover({ anchorRef, project, projectName, reports, onClose }: {
  anchorRef: React.RefObject<HTMLButtonElement | null>;
  project: string;
  projectName: string;
  reports: ProjectReportsRead;
  onClose: () => void;
}) {
  const { t } = useLocale();
  const rootRef = useRef<HTMLDivElement>(null);
  const { style, onScreen } = useAnchoredBox(anchorRef, rootRef, POPOVER_WIDTH);
  useModalLayer({ containerRef: rootRef, onClose, lockScroll: false });
  /* A fresh read on open, as the tick's popover does. */
  useEffect(() => {
    reports.reload();
    // Once, on open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    const away = (event: Event) => {
      const target = event.target as Node | null;
      if (rootRef.current?.contains(target ?? null) || anchorRef.current?.contains(target ?? null)) return;
      onClose();
    };
    window.addEventListener("pointerdown", away);
    return () => window.removeEventListener("pointerdown", away);
  }, [anchorRef, onClose]);
  useEffect(() => {
    if (!onScreen) onClose();
  }, [onScreen, onClose]);

  if (typeof document === "undefined" || !onScreen) return null;
  return createPortal(
    <div
      ref={rootRef}
      role="dialog"
      aria-modal="false"
      aria-label={t("seatReports.dialogAria", { project: projectName })}
      tabIndex={-1}
      data-seat-reports-popover={project}
      style={style}
      className={`fixed ${Z.popover} flex max-h-[80vh] w-[340px] max-w-[calc(100vw-16px)] flex-col overflow-y-auto rounded-surface border border-border bg-card shadow-2 outline-none`}
    >
      <SeatReportsBody key={project} project={project} projectName={projectName} reports={reports} surface="desktop" />
    </div>,
    document.body,
  );
}
