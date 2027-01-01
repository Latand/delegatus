"use client";

import type { AccountsPanelProps } from "@/components/AccountsPanel";
import { AccountsPanelShell } from "@/components/AccountsPanelShell";
import { MobileSheet } from "@/components/mobile/MobileSheet";
import type { MobileSheetName } from "@/components/mobile/mobileNav";
import { AccountRowsSkeleton } from "@/components/skeletons";
import type { TelegramPanelProps } from "@/components/TelegramPanel";
import { TelegramPanelShell } from "@/components/TelegramPanelShell";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useLocale, type TFunction } from "@/lib/i18n";
import { part, type PartFailure } from "@/lib/client/part";

import { LateBody, LateDialog } from "./LateDialog";
import { LoadFailure } from "./LoadFailure";
import { onDemand, usePart, type Frame } from "./onDemand";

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

/** Both flyouts keep their header, close target and scroll limits while the
    body downloads, including through a refusal and a keyboard retry. */
function LatePanel({ failure, rows }: { failure: PartFailure | null; rows: number }) {
  return (
    <div className="min-h-0 overflow-y-auto p-3">
      {failure ? <LoadFailure failure={failure} /> : <AccountRowsSkeleton rows={rows} />}
    </div>
  );
}

export const telegramBody = part(() => import("@/components/TelegramPanel").then((file) => file.TelegramPanelBody));
export function TelegramPanel(props: TelegramPanelProps) {
  const body = usePart(telegramBody);
  return (
    <TelegramPanelShell {...props} pending={!body.ready && !body.failure}>
      {body.ready ? <body.value {...props} /> : <LatePanel failure={body.failure} rows={3} />}
    </TelegramPanelShell>
  );
}

export const accountsBody = part(() => import("@/components/AccountsPanel").then((file) => file.AccountsPanelBody));
export function AccountsPanel(props: AccountsPanelProps) {
  const body = usePart(accountsBody);
  return (
    <AccountsPanelShell {...props} pending={!body.ready && !body.failure}>
      {body.ready ? <body.value {...props} /> : <LatePanel failure={body.failure} rows={Math.min(8, props.state.accounts.length + 1)} />}
    </AccountsPanelShell>
  );
}

export const MobileProjectSheet = onDemand(
  () => import("@/components/mobile/MobileProjectSheet").then((file) => file.MobileProjectSheet),
  function ProjectsFrame({ props, failure }) {
    const { t } = useLocale();
    return <MobileSheet name="projects" title={t("mobile2.projects.title")} onClose={props.onClose} tall><LateBody failure={failure} /></MobileSheet>;
  },
);

/** The phone's Accounts screen, under the shell's own bar. */
export const MobileAccountsPanel = onDemand(
  () => import("@/components/AccountsPanel").then((file) => file.MobileAccountsPanel),
  function LateMobileAccounts({ failure }) { return <div className="px-3 pt-3"><LateBody failure={failure} /></div>; },
);
