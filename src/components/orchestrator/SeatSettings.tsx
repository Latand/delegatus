"use client";

import { CornerDownRight, SlidersHorizontal } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import type { LaunchAccountCatalog } from "@/components/draft/AgentLaunchControls";
import { SpeakButton } from "@/components/feed/SpeakButton";
import { useAnchoredBox } from "@/components/feed/SpeakMenu";
import { Z } from "@/components/layers";
import { useModalLayer } from "@/components/modalLayer";
import { useRuntimeSession } from "@/hooks/useRuntime";
import { useSeatLocale } from "@/hooks/useSeatLocale";
import { ORCHESTRATOR_PROMPT_VERSION, orchestratorMandateStale } from "@/lib/orchestrator/prompt";
import type { FileEntry } from "@/lib/types";

import type { OrchestratorIncumbent } from "./incumbent";
import { ContextMeter, incumbentIdentity, RotateSeatButton } from "./IncumbentHeader";
import { hasPendingSeatTickPanel, onSeatTickPanelRequest } from "./openSeatTick";
import { SeatReportsChip } from "./SeatReports";
import { SeatTickChip } from "./SeatTickChip";

/*
 * The Legatus seat's controls behind one button in its header (operator,
 * 2026-12-01: the card read as scattered). The header itself keeps the state
 * and one facts row, as the phone's card does; everything the incumbent row
 * holds on a project's seat is here as one labelled row each: the model, the
 * account, the context, reading aloud, the reports, the tick, then Rotate and
 * the host's own control. The glyph and its name are the phone card's own.
 */

const POPOVER_WIDTH = 340;

export interface SeatSettingsProps {
  project: string;
  projectName: string;
  incumbent: OrchestratorIncumbent | null;
  file: FileEntry | null;
  catalog: LaunchAccountCatalog | null;
  predecessorConversationId: string | null;
  promptVersion: number | null;
  /** Rotate was pressed and the incumbent's own parameters are being read. */
  opening: boolean;
  onRotate: () => void;
  /** The host's own control: Stop host. */
  hostControls: ReactNode;
}

export function SeatSettings(props: SeatSettingsProps) {
  const { project } = props;
  const { t } = useSeatLocale(project);
  const anchorRef = useRef<HTMLButtonElement>(null);
  /* The tick's chip lives in here, so a request for this project's tick panel
     opens the settings, and the chip that mounts with them claims it. */
  const [openFor, setOpenFor] = useState<string | null>(() => hasPendingSeatTickPanel(project) ? project : null);
  const open = openFor === project;
  useEffect(() => onSeatTickPanelRequest((target) => { if (target === project) setOpenFor(project); }), [project]);
  /* One identity across re-renders: the settings' key and outside-press
     listeners then stay registered ahead of those of a panel opened from here,
     and yield to it. A listener bound again after the panel's would run once
     the panel is gone, and the same press would close both. */
  const close = useCallback(() => setOpenFor(null), []);
  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className="icon-btn seat-dock"
        data-seat-settings={open ? "open" : "closed"}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t("orchMobile.controlsAria")}
        title={t("orchMobile.controlsAria")}
        onClick={() => setOpenFor((held) => (held === project ? null : project))}
      >
        <SlidersHorizontal aria-hidden />
      </button>
      {open ? <SeatSettingsPopover {...props} anchorRef={anchorRef} onClose={close} /> : null}
    </>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-label text-muted">{label}</dt>
      <dd className="m-0 flex min-h-6 min-w-0 items-center justify-end gap-1.5">{children}</dd>
    </>
  );
}

function SeatSettingsPopover({ project, projectName, incumbent, file, catalog, predecessorConversationId, promptVersion, opening, onRotate, hostControls, anchorRef, onClose }: SeatSettingsProps & {
  anchorRef: React.RefObject<HTMLButtonElement | null>;
  onClose: () => void;
}) {
  const { t } = useSeatLocale(project);
  const rootRef = useRef<HTMLDivElement>(null);
  const { style, onScreen } = useAnchoredBox(anchorRef, rootRef, POPOVER_WIDTH);
  const isTop = useModalLayer({ containerRef: rootRef, onClose, lockScroll: false });
  useEffect(() => {
    const away = (event: Event) => {
      const target = event.target as Element | null;
      if (rootRef.current?.contains(target) || anchorRef.current?.contains(target)) return;
      /* A press on, or away from, a popover opened from here is that popover's to answer. */
      if (!isTop() || target?.closest?.("[data-tts-menu], [data-tts-alert]")) return;
      onClose();
    };
    window.addEventListener("pointerdown", away);
    return () => window.removeEventListener("pointerdown", away);
  }, [anchorRef, onClose, isTop]);
  useEffect(() => {
    if (!onScreen) onClose();
  }, [onScreen, onClose]);

  const pendingModel = useRuntimeSession((incumbent?.designated ? incumbent.conversationId : null) ?? file?.conversationId ?? null)?.session.pendingReconfigure?.model ?? null;
  const { model, modelName, effortName, account, context } = incumbentIdentity(t, incumbent, file, catalog, pendingModel);
  if (typeof document === "undefined" || !onScreen) return null;
  return createPortal(
    <div
      ref={rootRef}
      role="dialog"
      aria-modal="false"
      aria-label={t("orchMobile.controlsAria")}
      tabIndex={-1}
      data-seat-settings-popover={project}
      style={style}
      className={`fixed ${Z.popover} flex max-h-[80vh] w-[340px] max-w-[calc(100vw-16px)] flex-col gap-3 overflow-y-auto rounded-surface border border-border bg-card p-3 shadow-2 outline-none`}
    >
      <p className="m-0 text-ui font-semibold text-primary">{t("legatus.settings.title")}</p>
      <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-2">
        <Row label={t("legatus.settings.model")}>
          <span data-orchestrator-model={model ?? ""} className="min-w-0 text-right text-ui font-semibold text-primary [overflow-wrap:anywhere]">
            {modelName ?? t("orchPanel.incumbentUnknown")}
            {effortName ? <span className="font-normal text-muted"> · {effortName}</span> : null}
          </span>
        </Row>
        {account ? <Row label={t("legatus.settings.account")}><span data-orchestrator-account={account} className="min-w-0 text-right text-ui text-primary [overflow-wrap:anywhere]">{account}</span></Row> : null}
        {context ? <Row label={t("mobile2.seat.context")}><ContextMeter context={context} /></Row> : null}
        <Row label={t("legatus.settings.tick")}><SeatTickChip project={project} projectName={projectName} face="button" /></Row>
        <Row label={t("legatus.settings.reports")}><SeatReportsChip project={project} projectName={projectName} labelled={false} /></Row>
        {file ? <Row label={t("legatus.settings.readAloud")}><SpeakButton scope={file.path} header /></Row> : null}
      </dl>
      {orchestratorMandateStale(promptVersion) ? (
        <p data-orchestrator-mandate-version={String(promptVersion)} className="m-0 text-label font-semibold text-warning" title={t("orchPanel.mandateStaleTitle", { version: promptVersion, current: ORCHESTRATOR_PROMPT_VERSION })}>
          {t("orchPanel.mandateStale", { version: promptVersion, current: ORCHESTRATOR_PROMPT_VERSION })}
        </p>
      ) : null}
      <div data-seat-settings-actions="" className="flex min-w-0 flex-wrap items-center gap-2 border-t border-border pt-3 [&_button]:min-h-6">
        <RotateSeatButton project={project} opening={opening} disabled={opening} onRotate={onRotate} />
        {hostControls}
        {predecessorConversationId ? (
          <a
            href={"#c=" + encodeURIComponent(predecessorConversationId)}
            data-orchestrator-predecessor={predecessorConversationId}
            title={t("orchPanel.predecessorTitle")}
            className="inline-flex min-h-6 min-w-0 items-center gap-1 text-caption text-muted hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          >
            <CornerDownRight className="h-3 w-3 shrink-0" aria-hidden />
            <span className="min-w-0">{t("orchPanel.predecessor")}</span>
          </a>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}
