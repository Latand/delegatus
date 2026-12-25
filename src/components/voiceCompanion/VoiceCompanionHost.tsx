"use client";

import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { LoadFailure } from "@/components/onDemand/LoadFailure";

import { Loader2 } from "lucide-react";
import { useLocale } from "@/lib/i18n";
import { Z } from "@/components/layers";
import { FailureToast, onDemand } from "@/components/onDemand/onDemand";
import { useVoiceCompanionSettings } from "@/hooks/useVoiceCompanionSettings";

import { COMPANION_SETTINGS_EVENT } from "./hostSurfaces";
import { setPhoneVoiceAvailable, usePhoneVoice } from "./phoneVoiceStore";
import { VoiceTimerToasts } from "./VoiceTimerToasts";

export { setVoiceCompanionAdapterForTests } from "./adapterSource";

let beforeLoad: (() => Promise<void>) | undefined;
export function holdCompanionDownloadForTests(load: () => Promise<void>) {
  beforeLoad = load;
}

const MountedCompanion = onDemand(async () => {
  if (beforeLoad) await beforeLoad();
  return (await import("./MountedCompanion")).MountedCompanion;
}, function CompanionFrame({ failure, props }) {
  const { t } = useLocale();
  const { side } = usePhoneVoice();
  // Give the phone notice its own space beside the dock. A floating
  // loader could cover the words of a card while the download waits.
  const main = props.mobile && typeof document !== "undefined" ? document.querySelector("main") : null;
  if (failure) return main ? createPortal(<div className="shrink-0 p-2"><LoadFailure failure={failure} /></div>, main)
    : <FailureToast failure={failure} />;
  const pending = (
    <div role="status" aria-busy="true" data-companion-loading=""
      className={`pointer-events-none flex min-h-11 shrink-0 items-center gap-2 bg-card px-3 text-ui text-primary ${main
        ? `border-t border-border pb-[env(safe-area-inset-bottom)] ${side === "left" ? "justify-start" : "justify-end"}`
        : `fixed bottom-20 right-3 rounded-full shadow-2 ${Z.toast}`}`}>
      <Loader2 aria-hidden className="h-5 w-5 motion-safe:animate-spin" />
      {t("common.loadingCap")}
    </div>
  );
  return main ? createPortal(pending, main) : pending;
});

/**
 * The voice companion on the shell (#2519). Off by default: nothing is
 * mounted, and nothing but the settings read is requested, until the operator
 * turns it on in the settings.
 *
 * On the desktop it is the floating window. On the phone it is the head of
 * docs/design/phone-voice-head-build.md, which the operator can hide; hidden,
 * nothing is mounted, and «Показати голос» in the ⋯ menu brings it back. A
 * window that crosses the phone breakpoint ends a call on the crossing: each
 * surface mounts its own adapter.
 *
 * It talks about the project in view and, on request, to that project's
 * designated orchestrator, through the voice the settings choose: the
 * official live voice API minted by the Viewer, or a Codex V3 call on a
 * managed account's plan. On is that real voice and nothing else: the simulator and its
 * scripts are test fixtures and rendered-evidence drivers, which no setting
 * reaches. Mounting starts no call: only the tap on Talk does.
 */
export function VoiceCompanionHost({ project, mobile }: { project: string | null; mobile: boolean }) {
  const { settings, refresh } = useVoiceCompanionSettings(true);
  useEffect(() => {
    const reread = () => { void refresh(); };
    window.addEventListener(COMPANION_SETTINGS_EVENT, reread);
    return () => window.removeEventListener(COMPANION_SETTINGS_EVENT, reread);
  }, [refresh]);
  if (!settings?.enabled) return null;
  /* The key and the cap belong to the API; a Codex call needs neither. */
  const api = settings.backend !== "codex";
  const keyMissing = api && settings.keySource === "missing";
  const capReached = api && settings.usageUsd + settings.reservedUsd >= settings.monthlyCapUsd;
  /* A timer belongs to its owner and outlives the call, so its toast does not depend on the head being shown. */
  return <><VoiceTimerToasts />{mobile ? <PhoneCompanion project={project} keyMissing={keyMissing} capReached={capReached} onSessionEnd={refresh} />
    : <MountedCompanion project={project} mobile={false} keyMissing={keyMissing} capReached={capReached} onSessionEnd={refresh} />}</>;
}

/** The phone's head, unless the operator hid it. Hidden, nothing is mounted: no adapter, no poll, no microphone. */
function PhoneCompanion(props: { project: string | null; keyMissing: boolean; capReached: boolean; onSessionEnd: () => Promise<void> }) {
  const { hidden } = usePhoneVoice();
  useEffect(() => {
    setPhoneVoiceAvailable(true);
    return () => setPhoneVoiceAvailable(false);
  }, []);
  /* A head that was hidden heard no `session.closed`: the month's usage is read again when it comes back. */
  const { onSessionEnd } = props;
  const wasHidden = useRef(hidden);
  useEffect(() => {
    if (wasHidden.current && !hidden) void onSessionEnd();
    wasHidden.current = hidden;
  }, [hidden, onSessionEnd]);
  if (hidden) return null;
  return <MountedCompanion {...props} mobile />;
}
