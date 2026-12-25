"use client";

import { useEffect, useRef } from "react";

import { X } from "@/components/icons";
import { Z } from "@/components/layers";
import { MobileSheet } from "@/components/mobile/MobileSheet";
import type { MobileSheetName } from "@/components/mobile/mobileNav";
import { TelegramPanelShell } from "@/components/TelegramPanelShell";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useLocale, type TFunction } from "@/lib/i18n";
import { handleOverlayEscape } from "@/lib/overlay";

import { LateBody, LateDialog } from "./LateDialog";
import { onDemand, type Frame } from "./onDemand";

/*
 * The dialogs the page downloads when one is first opened. Each keeps the name
 * and the props of the dialog itself, so a caller only names this file instead.
 * Import the dialog's own file here and nowhere on the page's first load:
 * `src/app/firstLoad.test.ts` holds that line.
 */

/** The frame of the coming dialog: its title and its box, or its sheet on the phone. */
function frame<P extends object>({ title, box, overlay, close, sheet }: {
  title: (t: TFunction, props: P) => string;
  box: string;
  overlay?: boolean;
  close: (props: P) => void;
  sheet?: MobileSheetName;
}): Frame<P> {
  return function LateFrame({ props, failure }) {
    const { t } = useLocale();
    const phone = useIsMobile();
    const onClose = () => close(props);
    if (phone && sheet) return <MobileSheet name={sheet} title={title(t, props)} full onClose={onClose}><div className="px-3"><LateBody failure={failure} /></div></MobileSheet>;
    return <LateDialog title={title(t, props)} box={box} overlay={overlay} failure={failure} onClose={onClose} />;
  };
}
const onClose = (props: { onClose: () => void }) => props.onClose();

export const SelfUpdateDialog = onDemand(
  () => import("@/components/selfUpdate/SelfUpdateDialog").then((file) => file.SelfUpdateDialog),
  frame({ title: (t) => t("selfUpdate.title"), box: "sm:h-[calc(100vh-96px)] sm:max-h-[960px] sm:max-w-[1120px]", close: onClose }),
);

export const LinkedSettingsDialog = onDemand(
  () => import("@/components/links/LinkedSettingsDialog").then((file) => file.LinkedSettingsDialog),
  frame({ title: (t) => t("links.title"), box: "sm:h-auto sm:max-h-[90vh] sm:max-w-[640px]", close: onClose }),
);

export const ExternalRelaySettingsDialog = onDemand(
  () => import("@/components/externalRelay/ExternalRelaySettingsDialog").then((file) => file.ExternalRelaySettingsDialog),
  frame({ title: (t) => t("externalRelay.title"), box: "sm:h-auto sm:max-h-[90vh] sm:max-w-[640px]", close: onClose }),
);

export const OnboardingDialog = onDemand(
  () => import("@/components/onboarding/OnboardingDialog").then((file) => file.OnboardingDialog),
  frame({
    title: (t, { mode }) => t(mode === "mapping" ? "onboarding.mappingTitle" : mode === "voice" ? "onboarding.voiceTitle" : "onboarding.title"),
    box: "sm:h-[640px] sm:max-h-[calc(100vh-96px)] sm:max-w-[920px]",
    close: (props) => props.onClose("dismissed"),
  }),
);

export const RulesWindow = onDemand(
  () => import("@/components/roleMemory/LearnedRules").then((file) => file.RulesWindow),
  frame({ title: (t) => t("roleMemory.row"), box: "sm:h-[min(820px,90dvh)] sm:max-w-[1120px]", overlay: true, close: onClose }),
);

export const PrototypeReview = onDemand(
  () => import("@/components/prototypeReview/PrototypeReview").then((file) => file.PrototypeReview),
  frame({ title: (t) => t("proto.title"), box: "sm:h-[min(88vh,960px)] sm:max-w-[760px]", sheet: "prototype-review", close: onClose }),
);

export const LaneReviewSheet = onDemand(
  () => import("@/components/laneReview/LaneReviewSheet").then((file) => file.LaneReviewSheet),
  frame({ title: (_t, props: { title: string; onClose: () => void }) => props.title, box: "sm:max-w-[1480px]", close: onClose }),
);

export const LaneReviewPhoneSheet = onDemand(
  () => import("@/components/laneReview/LaneReviewPhoneSheet").then((file) => file.LaneReviewPhoneSheet),
  function LatePhoneSheet({ props, failure }) {
    const { t } = useLocale();
    return <MobileSheet name="changes" title={t("laneReview.phoneRow")} onClose={props.onClose}><div className="px-3"><LateBody failure={failure} /></div></MobileSheet>;
  },
);

export const PipelineTemplatePicker = onDemand(
  () => import("@/components/pipelines/PipelineTemplatePicker").then((file) => file.PipelineTemplatePicker),
  frame({ title: (t) => t("pipelineTemplates.title"), box: "sm:h-[560px] sm:max-h-[calc(100dvh-2rem)] sm:max-w-[460px]", close: onClose }),
);

/** A task's images and files. The board card that opens it is its React parent. */
export const TaskAlbum = onDemand(
  () => import("@/components/taskAlbum/TaskAlbum").then((file) => file.TaskAlbum),
  function LateAlbum({ props, failure }) {
    const { t } = useLocale();
    return <LateDialog inCard title={t(props.filesAvailable && props.initialView === "files" ? "files.title" : "album.title")} box="sm:h-[min(88vh,960px)] sm:max-w-[1120px]" failure={failure} onClose={props.onClose} />;
  },
);

/** The Telegram panel hangs on its footer row, or stands at the foot of the phone. */
export const TelegramPanel = onDemand(
  () => import("@/components/TelegramPanel").then((file) => file.TelegramPanel),
  ({ props, failure }) => <TelegramPanelShell busy={!failure} onClose={props.onClose}><div className="px-3 py-2.5"><LateBody failure={failure} /></div></TelegramPanelShell>,
);

/** The Accounts panel hangs on its trigger, so its frame does too: the panel's own place, header and ×. */
export const AccountsPanel = onDemand(
  () => import("@/components/AccountsPanel").then((file) => file.AccountsPanel),
  function LateAccountsPanel({ props: { state, onClose: close, placement = "footer" }, failure }) {
    const { t } = useLocale();
    const closeRef = useRef<HTMLButtonElement>(null);
    useEffect(() => { closeRef.current?.focus(); }, []);
    const title = t("accounts.titleFor", { engine: state.engine === "claude" ? "Claude" : "Codex" });
    return (
      <>
        <button type="button" aria-hidden tabIndex={-1} aria-label={t("accounts.close")} onClick={(event) => { event.stopPropagation(); close(); }} className={`fixed inset-0 ${Z.modal} cursor-default sm:hidden`} />
        <div role="dialog" aria-label={title} aria-busy={!failure} onKeyDown={(event) => handleOverlayEscape(event, close)}
          className={`fixed bottom-3 left-1/2 ${Z.modal} flex w-[min(400px,calc(100vw-16px))] -translate-x-1/2 flex-col rounded-[14px] border border-border bg-card shadow-2 sm:absolute sm:translate-x-0 ${placement === "header" ? "sm:bottom-auto sm:left-0 sm:top-full sm:mt-2" : "sm:bottom-1 sm:left-full sm:ml-2"}`}>
          <header className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
            <span className="min-w-0 flex-1 truncate text-[12.5px] font-bold">{title}</span>
            <button ref={closeRef} type="button" aria-label={t("accounts.close")} onClick={close} className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[6px] p-1 text-muted hover:bg-canvas hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 sm:min-h-0 sm:min-w-0">
              <X className="h-3.5 w-3.5" aria-hidden />
            </button>
          </header>
          <div className="p-3"><LateBody failure={failure} /></div>
        </div>
      </>
    );
  },
);

/** The phone's Accounts screen, under the shell's own bar. */
export const MobileAccountsPanel = onDemand(
  () => import("@/components/AccountsPanel").then((file) => file.MobileAccountsPanel),
  function LateMobileAccounts({ failure }) { return <div className="px-3 pt-3"><LateBody failure={failure} /></div>; },
);
