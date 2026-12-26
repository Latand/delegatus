"use client";

import { useCallback, useEffect, useState } from "react";

import { useOrchestratorSeat } from "@/components/orchestrator/useOrchestratorSeat";
import { useLocale } from "@/lib/i18n";
import type { VoiceCompanionAdapter } from "@/lib/voiceCompanion/contract";
import { OfficialVoiceCompanionAdapter } from "@/lib/voiceCompanion/liveAdapter";

import { adapterForTests } from "./adapterSource";
import { COMPANION_HEAD, COMPANION_KEEP_OFF, COMPANION_OVER, COMPANION_PROTECT, COMPANION_ROWS, companionReserved, companionShellReady } from "./hostSurfaces";
import { PhoneVoiceCompanion } from "./PhoneVoiceCompanion";
import { VoiceCompanion } from "./VoiceCompanion";
import { openVoiceCompanionSettings } from "./VoiceCompanionSetting";
import { VOICE_TIMERS_EVENT } from "./VoiceTimerToasts";

/** The companion on its surface, with the voice every mount talks through. */
export function MountedCompanion({ project, mobile, keyMissing, capReached, onSessionEnd }: { project: string | null; mobile: boolean; keyMissing: boolean; capReached: boolean; onSessionEnd: () => Promise<void> }) {
  const { locale } = useLocale();
  const speech = locale === "uk" ? "uk" as const : "en" as const;
  const seatRead = useOrchestratorSeat(project).status;
  const seat = seatRead?.seat && seatRead.exists && seatRead.seat.conversationId ? seatRead.seat : null;
  /* Unknown until the seat was read: nothing is said about an orchestrator that may well be there. */
  const hasSeat = project === null || seatRead === null ? undefined : seat !== null;
  const [adapter] = useState<VoiceCompanionAdapter>(() => adapterForTests() ?? new OfficialVoiceCompanionAdapter());
  useEffect(() => { void adapter.setProject?.(project).catch(() => undefined); }, [adapter, project]);
  /* The month's usage is read again when a conversation ends. */
  useEffect(() => adapter.subscribe((event) => {
    if (event.type !== "session.closed") return;
    void onSessionEnd();
    window.dispatchEvent(new Event(VOICE_TIMERS_EVENT));
  }), [adapter, onSessionEnd]);
  /* With no key it says that a key is needed, and with the cap reached that the month is spent, before any microphone or session. */
  const preflight = useCallback(() => (keyMissing ? "NO_KEY" : capReached ? "CAP_REACHED" : null), [keyMissing, capReached]);
  if (mobile) return <PhoneVoiceCompanion adapter={adapter} project={project} locale={speech} seat={hasSeat} preflight={preflight} onOpenSettings={openVoiceCompanionSettings} />;
  return (
    <VoiceCompanion
      adapter={adapter}
      project={project}
      locale={speech}
      seat={hasSeat}
      preflight={preflight}
      onOpenSettings={openVoiceCompanionSettings}
      protect={COMPANION_PROTECT}
      over={COMPANION_OVER}
      keepOff={COMPANION_KEEP_OFF}
      head={COMPANION_HEAD}
      rows={COMPANION_ROWS}
      reserve={companionReserved}
      ready={companionShellReady}
    />
  );
}
