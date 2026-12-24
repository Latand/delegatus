"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

import { OPEN_KEYS_EVENT } from "@/components/keys/openKeys";
import { LAYER } from "@/components/layers";
import { MobileSheet } from "@/components/mobile/MobileSheet";
import { useMobileNavStore } from "@/components/mobile/mobileNav";
import { LateBody, LateDialog } from "@/components/onDemand/LateDialog";
import { usePartState } from "@/components/onDemand/onDemand";
import { OPEN_TELEMETRY_SETTINGS_EVENT } from "@/components/telemetry/TelemetrySettings";
import { OPEN_VOICE_COMPANION_SETTINGS_EVENT } from "@/components/voiceCompanion/VoiceCompanionSetting";
import { isPhoneViewport, useIsMobile } from "@/hooks/useIsMobile";
import { part } from "@/lib/client/part";
import { useLocale } from "@/lib/i18n";

import { OPEN_SETTINGS_WINDOW_EVENT } from "./openSettings";

const settingsWindow = part(() => import("./SettingsWindow").then((file) => file.SettingsWindowHost));

/** Everything the Settings window opens on. */
const OPENERS = [OPEN_SETTINGS_WINDOW_EVENT, OPEN_KEYS_EVENT, OPEN_TELEMETRY_SETTINGS_EVENT, OPEN_VOICE_COMPANION_SETTINGS_EVENT];

/**
 * The Settings window, downloaded when something first opens it. Until then
 * this answers its events: it shows the window's frame, brings the window in,
 * and hands it the event that asked, so the window opens on the section and
 * the page that were asked for. From then on the window answers for itself.
 */
export function LateSettingsWindow({ project }: { project: string | null }) {
  const { t } = useLocale();
  const phone = useIsMobile();
  const nav = useMobileNavStore();
  const state = usePartState(settingsWindow);
  const [asked, setAsked] = useState<Event | null>(null);
  const sheetUp = useSyncExternalStore(nav.subscribe, () => nav.getState().sheet === "settings", () => false) && phone;
  const here = state.ready;

  useEffect(() => {
    if (here) return;
    const ask = (event: Event) => {
      setAsked(event);
      if (isPhoneViewport()) nav.openSheet("settings");
      void settingsWindow.load().catch(() => {});
    };
    for (const name of OPENERS) window.addEventListener(name, ask);
    /* The phone's sheet is a place in the history: Back takes the request away with it. */
    let was = nav.getState().sheet;
    const stop = nav.subscribe(() => {
      const before = was;
      was = nav.getState().sheet;
      if (before === "settings" && was !== "settings") setAsked(null);
    });
    return () => {
      for (const name of OPENERS) window.removeEventListener(name, ask);
      stop();
    };
  }, [here, nav]);
  /* A reload, or Forward, onto the open sheet: nothing asked, and it is up. */
  useEffect(() => { if (sheetUp && !here) void settingsWindow.load().catch(() => {}); }, [sheetUp, here]);
  /* Runs after the window's own effects, so it is listening. The frame leaves in the render the window opens in. */
  useEffect(() => {
    if (!here || !asked) return;
    window.dispatchEvent(new CustomEvent(asked.type, { detail: (asked as CustomEvent).detail }));
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the request is handed over once, to the window that has just mounted.
    setAsked(null);
  }, [here, asked]);

  const SettingsWindow = state.ready ? state.value : null;
  const title = t("headerMenu.settings");
  return (
    <>
      {SettingsWindow ? <SettingsWindow project={project} /> : null}
      {phone
        ? sheetUp && !here ? createPortal(
          <div className="relative" style={{ zIndex: LAYER.modal }}>
            <MobileSheet name="settings" title={title} onClose={() => nav.closeSheet()} full><div className="px-3"><LateBody failure={state.failure} /></div></MobileSheet>
          </div>,
          document.body,
        ) : null
        : asked ? <LateDialog title={title} box="sm:h-[calc(100dvh-68px)] sm:max-w-[820px]" failure={state.failure} onClose={() => setAsked(null)} /> : null}
    </>
  );
}
