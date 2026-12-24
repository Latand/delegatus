"use client";

import { useEffect, useRef } from "react";

import { FailureToast, onDemand } from "@/components/onDemand/onDemand";
import { useVoiceCompanionSettings } from "@/hooks/useVoiceCompanionSettings";

import { COMPANION_SETTINGS_EVENT } from "./hostSurfaces";
import { setPhoneVoiceAvailable, usePhoneVoice } from "./phoneVoiceStore";
import { VoiceTimerToasts } from "./VoiceTimerToasts";

export { setVoiceCompanionAdapterForTests } from "./adapterSource";

/* The companion and the voice it talks through download once it is on. It opens
   by itself, so nothing stands in for it meanwhile; only a failure shows. */
const MountedCompanion = onDemand(() => import("./MountedCompanion").then((file) => file.MountedCompanion), FailureToast);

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
