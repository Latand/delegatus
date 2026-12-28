"use client";

import { ArrowLeftRight, Flag } from "lucide-react";
import { useRef, useState } from "react";

import { requestSeatTickPanel } from "@/components/orchestrator/openSeatTick";
import type { ConversationDrafts } from "@/components/pipelines/conversationDraftClient";
import { conversationRefusalText, useConversationDraftAttempt, useDroppedFocus } from "@/components/pipelines/useConversationDraft";
import { cleanTitle, fmtAge } from "@/components/utils";
import { useLocale, type TFunction } from "@/lib/i18n";
import { taskFinishWaitCount } from "@/lib/pipelines/taskFinish";
import type { FileEntry } from "@/lib/types";

import { withinEdit, type CardEditField } from "./CardInlineText";
import { ChevronDown, ChevronRight } from "./kanbanGlyphs";
import type { KanbanCard, KanbanPipeline, KanbanUnstartedLaunch } from "./kanbanModel";
import { useSeatSignal } from "./kanbanSeatStore";
import type { RemoteCard } from "./remoteFeed";
import { useManagedOnText } from "./RemoteLanes";

/*
 * What a card says when something needs a decision of the operator's right on
 * it: launches that did not start, a draft being made from its conversation,
 * an edit the server refused or an agent overtook. Each is a line with its
 * own buttons, on the opened card.
 */

/** An edit the server refused, and a text an agent wrote to the field being edited. */
export function EditNotices({ cardId, failed, incoming, onRetry, onDiscard, onUseTheirs, onKeepMine, onCommit }: {
  cardId: string;
  failed: { field: CardEditField; message: string } | null;
  incoming: { field: CardEditField; value: string } | null;
  onRetry: (cardId: string) => void;
  onDiscard: (cardId: string) => void;
  onUseTheirs: (cardId: string) => void;
  onKeepMine: (cardId: string) => void;
  onCommit: (cardId: string) => void;
}) {
  const { t } = useLocale();
  return <>
    {failed ? (
      <div className="notice error" role="alert" data-edit-failed={failed.field}>
        <span className="msg">{t("kanban.notSaved", { error: failed.message })}</span>
        <button type="button" onClick={() => onRetry(cardId)}>{t("kanban.retry")}</button>
        <button type="button" onClick={() => onDiscard(cardId)}>{t("kanban.discard")}</button>
      </div>
    ) : null}
    {incoming ? (
      /* Part of the edit: pressing its buttons, however slowly, never counts
         as leaving the field, and only leaving both saves. */
      <div
        className="notice info"
        role="status"
        data-edit-incoming={incoming.field}
        data-edit-scope=""
        onBlur={(event) => {
          const card = event.currentTarget.closest<HTMLElement>("[data-kanban-card]");
          setTimeout(() => {
            if (!card?.isConnected || withinEdit(card, document.activeElement)) return;
            onCommit(cardId);
          }, 0);
        }}
      >
        <span className="msg">{t(incoming.field === "title" ? "kanban.incomingTitle" : "kanban.incomingDescription", { value: incoming.value })}</span>
        <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => onUseTheirs(cardId)}>{t("kanban.useTheirs")}</button>
        <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => onKeepMine(cardId)}>{t("kanban.keepMine")}</button>
      </div>
    ) : null}
  </>;
}

/** A draft being made from the card's conversation, or the answer that it was not (variant 3). */
export function ConversationDraftNotice({ store, taskId }: { store: ConversationDrafts; taskId: string }) {
  const { t } = useLocale();
  const attempt = useConversationDraftAttempt(store, taskId);
  const ref = useRef<HTMLDivElement>(null);
  useDroppedFocus(ref, attempt?.phase ?? null);
  if (!attempt) return null;
  const title = cleanTitle(attempt.source.title, 90);
  if (attempt.phase === "creating") {
    return (
      <div ref={ref} className="draft-notice info" role="status" data-conversation-draft="creating">
        <span className="msg-text">{t("kanban.fromConversation.preparing", { title, branch: attempt.source.branch })}</span>
      </div>
    );
  }
  if (attempt.phase === "checking") {
    return (
      <div ref={ref} className="draft-notice info" role="status" data-conversation-draft="checking">
        <span className="msg-text">{t("kanban.fromConversation.checking", { title })}</span>
      </div>
    );
  }
  if (attempt.phase === "checked" && attempt.checked) {
    /* What the conversation reads now, before anything is posted for it. */
    const checked = attempt.checked;
    return (
      <div ref={ref} className="draft-notice info" role="status" data-conversation-draft="checked">
        <span className="msg-text">{t("kanban.fromConversation.checked", { title, branch: attempt.source.branch })}</span>
        <span className="acts">
          <button type="button" data-conversation-draft-create="" onClick={() => void store.create(taskId, checked)}>{t("kanban.fromConversation.create")}</button>
          <button type="button" data-conversation-draft-dismiss="" onClick={() => store.dismiss(taskId)}>{t("common.close")}</button>
        </span>
      </div>
    );
  }
  if (attempt.phase === "unknown") {
    return (
      <div ref={ref} className="draft-notice warn" role="status" data-conversation-draft="unknown">
        <span className="msg-text">{t("kanban.fromConversation.unknown")}</span>
        <button type="button" data-conversation-draft-check="" onClick={() => void store.retry(taskId)}>{t("kanban.pipelineAct.checkAgain")}</button>
      </div>
    );
  }
  const changed = !attempt.refusal?.retryable;
  return (
    <div ref={ref} className="draft-notice error" role="alert" data-conversation-draft="refused" data-conversation-draft-code={attempt.refusal?.code ?? ""}>
      <span className="msg-text">{t("kanban.fromConversation.notCreated", { reason: conversationRefusalText(t, attempt.refusal) })}</span>
      <span className="acts">
        <button type="button" data-conversation-draft-retry="" onClick={() => void store.retry(taskId)}>{changed ? t("kanban.fromConversation.refresh") : t("kanban.retry")}</button>
        <button type="button" data-conversation-draft-dismiss="" onClick={() => store.dismiss(taskId)}>{t("common.close")}</button>
      </span>
    </div>
  );
}

function ageLabel(t: TFunction, updatedAtMs: number, nowMs: number): string {
  if (!updatedAtMs) return "";
  if (nowMs - updatedAtMs < 60_000) return t("kanban.justNow");
  return fmtAge(updatedAtMs / 1000);
}

/** The launches of a task that did not start. One is its own row; more fold
    behind one summary row that opens on click, with Dismiss all beside it. */
export function UnstartedLaunches({ card, title, nowMs, onOpen, onDismiss }: {
  card: KanbanCard;
  title: string;
  nowMs: number;
  onOpen: (file: FileEntry) => void;
  onDismiss?: (card: KanbanCard, launches: readonly KanbanUnstartedLaunch[]) => void;
}) {
  const { t } = useLocale();
  const [open, setOpen] = useState(false);
  const launches = card.unstarted;
  const row = (launch: KanbanUnstartedLaunch) => (
    <div
      key={launch.key}
      role="listitem"
      className={`unstarted-row${launch.failed ? " failed" : ""}`}
      data-launch-not-started={launch.key}
      data-launch-failed={launch.failed ? launch.key : undefined}
      title={t(launch.failed ? "kanban.launchFailedHint" : "kanban.launchNotStartedHint")}
    >
      <span className="what">{t(launch.failed ? "kanban.launchFailed" : "kanban.launchNotStarted")}</span>
      <span className="age num">{ageLabel(t, launch.atMs, nowMs)}</span>
      {/* A failed launch opens its launch view: the error in full and Retry. */}
      {launch.failed ? (
        <button
          type="button"
          className="open"
          data-launch-open={launch.key}
          aria-label={t("kanban.openFailedLaunchAria", { title })}
          onClick={() => onOpen(launch.failed!.file)}
        >
          {t("kanban.openFailedLaunch")}
        </button>
      ) : null}
      {onDismiss && launch.dismissable ? (
        <button
          type="button"
          className="dismiss"
          data-launch-dismiss={launch.key}
          aria-label={t("kanban.dismissLaunchAria", { title })}
          onClick={() => onDismiss(card, [launch])}
        >
          {t("kanban.dismissLaunch")}
        </button>
      ) : null}
      {launch.failed?.error ? <span className="error" data-launch-error={launch.key}>{launch.failed.error}</span> : null}
    </div>
  );
  if (launches.length === 1) {
    return <div className="unstarted" role="list" aria-label={t("kanban.launchNotStarted")}>{row(launches[0]!)}</div>;
  }
  const dismissable = launches.filter((launch) => launch.dismissable);
  return (
    <div className="unstarted" data-launches-not-started={launches.length}>
      <div className={`unstarted-row summary${launches.some((launch) => launch.failed) ? " failed" : ""}`}>
        <button
          type="button"
          className="fold"
          aria-expanded={open}
          aria-label={t(open ? "kanban.launchesNotStartedHide" : "kanban.launchesNotStartedShow", { count: launches.length })}
          data-launches-toggle={card.id}
          onClick={() => setOpen((value) => !value)}
        >
          {open ? <ChevronDown /> : <ChevronRight />}
          <span className="what">{t("kanban.launchesNotStarted", { count: launches.length })}</span>
        </button>
        {onDismiss && dismissable.length ? (
          <button
            type="button"
            className="dismiss"
            data-launches-dismiss-all={card.id}
            aria-label={t("kanban.dismissAllLaunchesAria", { count: dismissable.length, title })}
            onClick={() => onDismiss(card, dismissable)}
          >
            {t("kanban.dismissAllLaunches")}
          </button>
        ) : null}
      </div>
      {open ? <div className="unstarted-list" role="list" aria-label={t("kanban.launchNotStarted")}>{launches.map(row)}</div> : null}
    </div>
  );
}

/** The tick notice's «Tick settings» button. It is offered while a live seat
    holds the project, because that seat's chip is what answers; a folded seat
    unfolds to show it, and a project with no live seat has no chip to open. */
export function SeatTickNoticeButton({ project }: { project: string }) {
  const { t } = useLocale();
  const live = useSeatSignal(project)?.live ?? false;
  if (!live) return null;
  return (
    <button
      type="button"
      className="btn quiet"
      data-open-seat-tick={project}
      onClick={() => requestSeatTickPanel(project)}
    >
      <span>{t("kanban.tickNotice.open")}</span>
      <ChevronRight />
    </button>
  );
}

/** #2187 §5.3: the task's move to Done waits on other open pipelines, said
    once, muted, under the description. */
export function FinishWaitLine({ taskId, pipelines }: { taskId: string | null; pipelines: readonly KanbanPipeline[] }) {
  const { t } = useLocale();
  const open = taskId ? taskFinishWaitCount(pipelines.map((summary) => summary.pipeline), taskId) : 0;
  if (!open) return null;
  return (
    <p className="finish-wait" data-task-finish-wait={open}>
      <Flag className="finish-wait-icon" aria-hidden />
      {t("pipelineBlock.finish.cardWaits", { count: open })}
    </p>
  );
}

/** Where a remote card's work is managed, and how fresh its picture is. */
export function RemoteLine({ remote }: { remote: RemoteCard }) {
  const { label, hint } = useManagedOnText(remote);
  return <p className="bc-plain" data-remote-line="" title={hint}><ArrowLeftRight className="bc-host-mark" size={12} aria-hidden /><span>{label}</span></p>;
}
