"use client";

import { ArrowUpRight, AudioLines, Brain, ChevronLeft, ChevronRight, KeyRound, Link2, MessagesSquare, Mic, Send, Settings, ShieldCheck, SlidersHorizontal, X, type LucideIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { openExternalRelaySettings } from "@/components/externalRelay/openExternalRelaySettings";
import { StopAllQuestion, useMayStop } from "@/components/headerMenu/HeaderMenu";
import { HEADER_LAYOUTS, settingsSectionsOf } from "@/components/headerMenu/headerMenuModel";
import { KeepAwakeMenuRow, useKeepAwake } from "@/components/KeepAwakeControl";
import { LanguageToggle } from "@/components/LanguageToggle";
import { KeysImportPage, KeysMenuPage, KeysStateWord } from "@/components/keys/KeysSection";
import { featureName, OpenAiFeaturePage, type ServiceFeature } from "@/components/keys/OpenAiServices";
import { onOpenKeys, pendingKeys, settleKeys } from "@/components/keys/openKeys";
import { LAYER, Z } from "@/components/layers";
import { openLinkedSettings } from "@/components/links/openLinkedSettings";
import { MemoryPanel, MemoryReadingProvider, MemoryStateWord } from "@/components/memory/MemoryPage";
import { MemorySourceRow } from "@/components/memory/MemorySourceRow";
import { MobileSheet } from "@/components/mobile/MobileSheet";
import { useMobileNavStore } from "@/components/mobile/mobileNav";
import { FOCUSABLE_SELECTOR, useModalLayer } from "@/components/modalLayer";
import { createMappingMemory } from "@/components/onboarding/AgentMappingTable";
import { VoiceStep } from "@/components/onboarding/VoiceStep";
import { WorkerLimitSettingsRow } from "@/components/orchestrator/WorkerLimitChip";
import { PushBell } from "@/components/PushBell";
import { SoundToggle } from "@/components/SoundToggle";
import { OPEN_TELEMETRY_SETTINGS_EVENT } from "@/components/telemetry/TelemetrySettings";
import { OPEN_VOICE_COMPANION_SETTINGS_EVENT } from "@/components/voiceCompanion/VoiceCompanionSetting";
import { isPhoneViewport, useIsMobile } from "@/hooks/useIsMobile";
import { useLocale, type MessageKey } from "@/lib/i18n";
import type { KeyId } from "@/lib/keys/shared";
import type { RoleEngine } from "@/lib/roles/types";

import { AgentMappingPage, MappingAccountsPage, MappingMemoryContext } from "./AgentMappingPage";
import { onOpenSettings, setSettingsWindowShown, type SettingsSection, type SettingsSub } from "./openSettings";
import { DiskCleanerRow } from "./DiskCleanerRow";
import { LegatusRow } from "./LegatusRow";
import { PrivacySection } from "./PrivacySection";
import { FOCUS, LinkRow, Rows, SettingsDensity, useWholeRows, wholeRowsTop } from "./settingsRows";
import { TelegramSection } from "./TelegramSection";
import { VoiceSection } from "./VoiceSection";

/*
 * The one Settings window (variant 3, docs/design/settings-redo/build-brief.md):
 * on the desktop a dialog of a fixed height with the sections on the left and
 * the open section on the right; on the phone one full-height sheet whose back
 * row returns to the section list. A row's page opens in the section's place,
 * under a back row naming the section, so nothing stacks over anything and the
 * header, the × and the list never move.
 */

const SECTION: Record<SettingsSection, { icon: LucideIcon; title: MessageKey; desktop: string; phone: string }> = {
  general: { icon: Settings, title: "settings.section.general", desktop: "data-rail-menu-general", phone: "general" },
  memory: { icon: Brain, title: "headerMenu.memory", desktop: "data-rail-menu-memory", phone: "memory" },
  keys: { icon: KeyRound, title: "keys.title", desktop: "data-rail-menu-keys", phone: "keys" },
  roles: { icon: SlidersHorizontal, title: "settings.section.roles", desktop: "data-rail-menu-roles", phone: "roles" },
  dictation: { icon: Mic, title: "onboarding.menu.voice", desktop: "data-rail-menu-dictation", phone: "dictation" },
  privacy: { icon: ShieldCheck, title: "settings.section.privacy", desktop: "data-rail-menu-ping", phone: "ping" },
  telegram: { icon: Send, title: "settings.section.telegram", desktop: "data-rail-menu-telegram", phone: "telegram" },
  voice: { icon: AudioLines, title: "voiceCompanion.settings.label", desktop: "data-rail-menu-voice-companion", phone: "voice-companion" },
  linked: { icon: Link2, title: "links.title", desktop: "data-rail-menu-linked-settings", phone: "linked-settings" },
  relay: { icon: MessagesSquare, title: "headerMenu.relay", desktop: "data-rail-menu-external-relay", phone: "external-relay" },
};

/* These sections are windows of their own: their row closes this one and calls the opener they always had. */
const HAND_OFF: Partial<Record<SettingsSection, () => void>> = {
  linked: openLinkedSettings,
  relay: openExternalRelaySettings,
};

/* The pages Escape and the phone's back gesture leave for the place they were opened from, as their back row does:
   the agent mapping and the Accounts page its sign-in opens. */
const RETURNING_PAGES = new Set(["mapping", "accounts"]);
const returning = (sub: SettingsSub | null) => sub !== null && RETURNING_PAGES.has(sub.id);

/** The open window's scroller: the desktop page column, or the phone sheet's body. */
const scroller = () => document.querySelector<HTMLElement>("[data-settings-window] [data-settings-scroller], [data-mobile2-sheet='settings'] [data-mobile2-sheet-body]");

/** The key a page's scroll position is kept under, and the one `Fitted` starts each page at. */
const pageKey = (section: SettingsSection | null, sub: SettingsSub | null) => `${section ?? ""}/${sub?.id ?? ""}/${sub?.arg ?? ""}`;

const stateWord = (section: SettingsSection, phone: boolean): ReactNode => {
  if (section === "memory") return <MemoryStateWord size={phone ? "sheet" : "menu"} />;
  if (section === "keys") return <KeysStateWord size={phone ? "sheet" : "menu"} />;
  return null;
};

interface KeysFocus { key: KeyId | null; seq: number }

function GeneralSection({ phone, sub, go, back }: { phone: boolean; sub: SettingsSub | null; go: (sub: SettingsSub) => void; back: () => void }) {
  const { t, locale } = useLocale();
  const keepAwake = useKeepAwake();
  const mayStop = useMayStop();
  const [push, setPush] = useState({ supported: false, enabled: false });
  const onPushStatus = useCallback((status: { supported: boolean; enabled: boolean }) => setPush(status), []);
  const pushState = t(!push.supported ? "settings.general.pushUnavailable" : push.enabled ? "settings.general.pushOn" : "settings.general.pushOff");
  if (sub?.id === "stop") return <Rows data-header-menu-page="stop"><div data-settings-unit=""><StopAllQuestion phone onCancel={back} /></div></Rows>;
  /* The rows of every other section: a label, its muted line, the control at the right edge. */
  const still = `flex items-center gap-3 ${phone ? "min-h-11 px-4 py-1.5" : "min-h-10 px-5 py-1.5"}`;
  return (
    <Rows data-header-menu-page="settings">
      {phone ? (
        <>
          <div data-settings-unit="" className={still}><span className="min-w-0 flex-1 text-body font-semibold text-primary">{t("mobile2.menu.sound")}</span><SoundToggle /></div>
          {keepAwake ? <div data-settings-unit="" className="px-2.5"><KeepAwakeMenuRow /></div> : null}
          <DiskCleanerRow />
          {mayStop ? <LinkRow sub="stop:" buttonAttrs={{ "data-mobile2-menu-row": "stop-all" }} label={t("headerMenu.stopAll")} onOpen={() => go({ id: "stop", title: t("headerMenu.stopAll") })} /> : null}
        </>
      ) : (
        <>
          <div data-settings-unit="" data-header-menu-language="" className={still}>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-body font-semibold text-primary">{t("rail.menuLanguage")}</span>
              <span className="text-ui leading-snug text-muted">{locale === "en" ? "English" : "Українська"}</span>
            </span>
            <LanguageToggle />
          </div>
          <div data-settings-unit="" data-header-menu-push="" className={still}>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-body font-semibold text-primary">{t("settings.general.push")}</span>
              <span className="text-ui leading-snug text-muted">{pushState}</span>
            </span>
            <PushBell onStatus={onPushStatus} />
          </div>
          <DiskCleanerRow />
        </>
      )}
    </Rows>
  );
}

function RolesSection({ phone, project, sub, go }: { phone: boolean; project: string | null; sub: SettingsSub | null; go: (sub: SettingsSub) => void }) {
  const { t } = useLocale();
  /* The mapping opens in the section's place, and its sign-in opens the Accounts page, whose back row returns to it. */
  if (sub?.id === "mapping") return (
    <AgentMappingPage
      phone={phone}
      project={project}
      onConnect={(engine, row) => go({
        id: "accounts", arg: engine, title: t("onboarding.engines.heading"), parent: sub,
        /* The row's own action; once the engine has signed in it is gone, and the row's chosen engine takes the keyboard. */
        returnFocus: row
          ? [`[data-mapping-row="${row}"] [data-mapping-connect="${engine}"]`, `[data-mapping-row="${row}"] [role=radio][aria-checked=true]`]
          : [`[data-mapping-banner-connect="${engine}"]`],
      })}
    />
  );
  if (sub?.id === "accounts") return <MappingAccountsPage phone={phone} engine={(sub.arg as RoleEngine | undefined) ?? null} />;
  return (
    <Rows data-header-menu-page="roles">
      <LinkRow
        sub="mapping:"
        buttonAttrs={phone ? { "data-mobile2-menu-row": "agent-mapping", "data-testid": "menu-agent-mapping" } : { "data-rail-menu-agent-mapping": "" }}
        label={t("onboarding.mappingTitle")}
        onOpen={() => go({ id: "mapping", title: t("onboarding.mappingTitle") })}
      />
      <div data-settings-unit=""><WorkerLimitSettingsRow project={project} phone={phone} /></div>
      <LegatusRow />
    </Rows>
  );
}

function SectionBody({ section, sub, go, back, phone, project, keysFocus }: {
  section: SettingsSection; sub: SettingsSub | null; go: (sub: SettingsSub) => void; back: () => void; phone: boolean; project: string | null; keysFocus: KeysFocus;
}) {
  const { t } = useLocale();
  const size = phone ? "sheet" as const : "menu" as const;
  const inset = phone ? "" : "px-3 pt-2";
  switch (section) {
    case "general": return <GeneralSection phone={phone} sub={sub} go={go} back={back} />;
    case "memory": return (
      <div data-header-menu-page="memory" className="pt-2 settings-sheet:pt-0">
        {project ? <MemoryPanel size={size} /> : null}
        <div data-settings-unit="">
          {project ? <MemorySourceRow project={project} phone={phone} /> : <p className="px-5 py-2 text-ui text-muted">{t("memorySource.chooseProject")}</p>}
        </div>
      </div>
    );
    case "keys":
      if (sub?.id === "import") return <div data-header-menu-page="keys-import" className={inset}><KeysImportPage size={size} /></div>;
      if (sub?.id === "service") return <div data-header-menu-page="openai-service" className={inset}><OpenAiFeaturePage feature={sub.arg as ServiceFeature} size={size} /></div>;
      return (
        <div data-header-menu-page="keys" className={inset}>
          <KeysMenuPage
            size={size}
            focusKey={keysFocus.key}
            focusSeq={keysFocus.seq}
            onImport={() => go({ id: "import", title: t("keys.import") })}
            onOpenService={(feature) => go({ id: "service", arg: feature, title: featureName(t, feature) })}
          />
        </div>
      );
    case "roles": return <RolesSection phone={phone} project={project} sub={sub} go={go} />;
    /* Dictation is the guide's Voice step, drawn as this section's page: the window's back row and list stay around it. */
    case "dictation": return (
      <div data-header-menu-page="dictation" className={phone ? "px-4 pb-4 pt-3" : "px-5 pb-4 pt-3"}>
        <p data-settings-unit="" className="mb-3 text-body leading-[1.45] text-secondary">{t("onboarding.voice.lead")}</p>
        <VoiceStep framed={false} />
      </div>
    );
    case "privacy": return <PrivacySection />;
    case "telegram": return <TelegramSection sub={sub} go={go} back={back} />;
    case "voice": return <VoiceSection sub={sub} go={go} back={back} />;
    default: return null;
  }
}

/** Where a page the window returns to starts: the scroll it was left at. */
type Restore = { current: { page: string; top: number } | null };

/** Fits the section's rows to whole lines inside its scroller; a new page starts at its top, and a page the window
    returns to at the scroll it was left at. */
function Fitted({ page, restoreRef, children }: { page: string; restoreRef: Restore; children: ReactNode }) {
  const content = useRef<HTMLDivElement | null>(null);
  useWholeRows(content, page);
  useEffect(() => {
    const scroller = content.current?.closest("[data-settings-scroller], [data-mobile2-sheet-body]");
    const held = restoreRef.current?.page === page ? restoreRef.current.top : 0;
    restoreRef.current = null;
    if (scroller) scroller.scrollTop = held;
  }, [page, restoreRef]);
  return <div ref={content} className="flex min-h-full flex-1 flex-col">{children}</div>;
}

function DesktopWindow({ sections, section, sub, go, back, choose, close, project, keysFocus, restoreRef }: {
  sections: SettingsSection[]; section: SettingsSection; sub: SettingsSub | null; go: (sub: SettingsSub) => void; back: () => void; choose: (section: SettingsSection) => void; close: () => void; project: string | null; keysFocus: KeysFocus; restoreRef: Restore;
}) {
  const { t } = useLocale();
  const ref = useRef<HTMLDivElement | null>(null);
  /* Escape on the mapping or its Accounts page returns to where it was opened from; elsewhere it closes the window. */
  useModalLayer({ containerRef: ref, onClose: returning(sub) ? back : close });
  /* The row that opened the window left with the menu: the keyboard comes back to ⋯. */
  useEffect(() => () => {
    if (document.activeElement === document.body || !document.activeElement) document.querySelector<HTMLElement>("[data-rail-menu]")?.focus();
  }, []);
  const title = t(SECTION[section].title);
  const word = stateWord(section, false);
  return (
    <div className={`fixed inset-0 ${Z.modal} flex items-start justify-center bg-black/40 px-4 pt-8`} role="presentation" data-settings-backdrop="" onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
      <div ref={ref} role="dialog" aria-modal="true" aria-label={t("headerMenu.settings")} tabIndex={-1} data-settings-window="" className="flex h-[calc(100dvh-68px)] w-full max-w-[820px] flex-col rounded-surface bg-card text-primary shadow-2 outline-none">
        <div className="flex min-h-12 shrink-0 items-center gap-2 border-b border-border pl-5 pr-2">
          <h2 className="min-w-0 flex-1 truncate text-title font-semibold text-primary">{t("headerMenu.settings")}</h2>
          <button type="button" data-settings-close="" aria-label={t("telemetry.close")} onClick={close} className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-control text-secondary hover:bg-sunken ${FOCUS}`}>
            <X className="h-5 w-5" aria-hidden />
          </button>
        </div>
        <div className="flex min-h-0 flex-1">
          <nav aria-label={t("settings.sections")} data-settings-nav="" className="no-scrollbar flex w-[208px] shrink-0 flex-col gap-0.5 overflow-y-auto border-r border-border p-2">
            {sections.map((id) => {
              const { icon: Glyph, title: name, desktop } = SECTION[id];
              const current = id === section;
              return (
                <button key={id} type="button" {...{ [desktop]: "" }} data-settings-section-row={id} aria-current={current ? "page" : undefined} onClick={() => choose(id)}
                  className={`flex min-h-8 w-full items-center gap-2 rounded-control px-2 text-left text-ui font-semibold text-primary hover:bg-sunken ${FOCUS} ${current ? "bg-accent-soft" : ""}`}>
                  <Glyph className={`h-4 w-4 shrink-0 ${current ? "text-accent" : "text-secondary"}`} aria-hidden />
                  <span className="min-w-0 flex-1 truncate">{t(name)}</span>
                </button>
              );
            })}
          </nav>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {sub ? (
              <button type="button" data-settings-back="" onClick={back} className={`flex min-h-[41px] w-full shrink-0 items-center gap-1.5 border-b border-border pl-3 pr-5 text-left text-body hover:bg-sunken ${FOCUS}`}>
                <ChevronLeft className="h-4 w-4 shrink-0 text-secondary" aria-hidden />
                <span className="shrink-0 font-semibold text-secondary">{sub.parent ? sub.parent.title : title}</span>
                <span aria-hidden className="shrink-0 text-muted">·</span>
                <span className="min-w-0 flex-1 truncate font-semibold text-primary" data-settings-title="">{sub.title}</span>
              </button>
            ) : (
              <div className="flex min-h-[41px] shrink-0 items-center gap-3 border-b border-border px-5">
                <h3 className="min-w-0 flex-1 truncate text-body font-semibold text-primary" data-settings-title="">{title}</h3>
                {word}
              </div>
            )}
            <div data-settings-scroller="" className="no-scrollbar min-h-0 flex-1 overflow-y-auto">
              <div className="flex min-h-full flex-col">
                <Fitted page={pageKey(section, sub)} restoreRef={restoreRef}>
                  <SectionBody key={section} section={section} sub={sub} go={go} back={back} phone={false} project={project} keysFocus={keysFocus} />
                </Fitted>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function PhoneWindow({ sections, section, sub, go, back, choose, close, project, keysFocus, restoreRef }: {
  sections: SettingsSection[]; section: SettingsSection | null; sub: SettingsSub | null; go: (sub: SettingsSub) => void; back: () => void; choose: (section: SettingsSection) => void; close: () => void; project: string | null; keysFocus: KeysFocus; restoreRef: Restore;
}) {
  const { t } = useLocale();
  const pinned = section ? (
    <button type="button" data-settings-back="" data-mobile2-menu-row="back" onClick={back} className={`flex min-h-11 w-full shrink-0 items-center gap-3 border-b border-border px-4 text-left text-body font-semibold text-primary active:bg-sunken ${FOCUS}`}>
      <ChevronLeft className="h-[18px] w-[18px] shrink-0 text-secondary" aria-hidden />
      <span className="shrink-0 text-secondary">{sub ? sub.parent ? sub.parent.title : t(SECTION[section].title) : t("settings.sections")}</span>
      <span aria-hidden className="shrink-0 font-normal text-muted">·</span>
      <span className="min-w-0 flex-1 truncate font-bold" data-settings-title="">{sub ? sub.title : t(SECTION[section].title)}</span>
    </button>
  ) : undefined;
  return (
    /* The window's layer on both surfaces: over a resting voice head, which stands one step over a sheet, and over the
       setup guide, which fills the screen on first run while the install notice opens this. A live call's head keeps
       its place above every layer. */
    <div className="relative" data-settings-density="sheet" style={{ zIndex: LAYER.modal }}>
    {/* Escape steps back from a returning page, as it does in the desktop window; the × and the scrim close. */}
    <MobileSheet name="settings" title={t("headerMenu.settings")} onClose={close} onEscape={returning(sub) ? back : undefined} full pinned={pinned}>
      <div className="flex min-h-full flex-col">
        <Fitted page={pageKey(section, sub)} restoreRef={restoreRef}>
          {section ? <SectionBody key={section} section={section} sub={sub} go={go} back={back} phone project={project} keysFocus={keysFocus} /> : (
            <Rows data-header-menu-page="settings-sections">
              {sections.map((id) => {
                const { icon: Glyph, title: name, phone } = SECTION[id];
                return (
                  <button key={id} type="button" data-settings-unit="" data-settings-section-row={id} data-mobile2-menu-row={phone} data-testid={`menu-${phone}`} onClick={() => choose(id)} className={`flex min-h-11 w-full items-center gap-3 px-4 text-left text-body font-semibold text-primary active:bg-sunken ${FOCUS}`}>
                    <Glyph className="h-[18px] w-[18px] shrink-0 text-secondary" aria-hidden />
                    <span className="min-w-0 flex-1 truncate">{t(name)}</span>
                    {stateWord(id, true)}
                    {/* A section that is a window of its own leaves this one: its sign points out. */}
                    {HAND_OFF[id] ? <ArrowUpRight data-settings-chevron="" data-settings-hand-off="" className="h-4 w-4 shrink-0 text-muted" aria-hidden /> : <ChevronRight data-settings-chevron="" className="h-4 w-4 shrink-0 text-muted" aria-hidden />}
                  </button>
                );
              })}
            </Rows>
          )}
        </Fitted>
      </div>
    </MobileSheet>
    </div>
  );
}

/** Always mounted by the Viewer: it reads nothing and polls nothing until it opens. */
export function SettingsWindowHost({ project }: { project: string | null }) {
  const phone = useIsMobile();
  const nav = useMobileNavStore();
  const phoneSheet = useSyncExternalStore(nav.subscribe, () => nav.getState().sheet, () => null);
  const [desktopOpen, setDesktopOpen] = useState(false);
  const [section, setSection] = useState<SettingsSection | null>(null);
  const [sub, setSub] = useState<SettingsSub | null>(null);
  const [keysFocus, setKeysFocus] = useState<KeysFocus>(() => ({ key: pendingKeys()?.key ?? null, seq: 0 }));
  const open = phone ? phoneSheet === "settings" : desktopOpen;
  /* Where focus goes after a page changes: the back row of a page that opened, the row that opened a page left. Several
     selectors are tried in turn, since a list in one selector answers in document order. */
  const focusNext = useRef<string | string[] | null>(null);
  /* The agent mapping as it stood, from one visit of its page to the next return to it. */
  const [mappingMemory] = useState(createMappingMemory);
  /* The scroll each page was left at, so back lands where the person was; and the one the next page starts at. */
  const scrolls = useRef(new Map<string, number>());
  const restoreRef = useRef<{ page: string; top: number } | null>(null);
  /* The window is closing by its own hand (×, scrim, Escape, a hand-off), so a sheet that disappears is no back gesture. */
  const closing = useRef(false);

  const show = useCallback((nextSection: SettingsSection | null, nextSub: SettingsSub | null) => {
    mappingMemory.forget();
    setSection(nextSection);
    setSub(nextSub);
    if (isPhoneViewport()) nav.openSheet("settings");
    else setDesktopOpen(true);
  }, [nav, mappingMemory]);
  const close = useCallback(() => {
    closing.current = true;
    setDesktopOpen(false);
    nav.closeSheet();
  }, [nav]);
  useEffect(() => {
    const stops = [
      onOpenSettings(({ section: next, sub: page }) => show(next, page ?? null)),
      onOpenKeys(({ key }) => { settleKeys(); setKeysFocus((was) => ({ key, seq: was.seq + 1 })); show("keys", null); }),
    ];
    const privacy = () => show("privacy", null);
    const voice = () => show("voice", null);
    window.addEventListener(OPEN_TELEMETRY_SETTINGS_EVENT, privacy);
    window.addEventListener(OPEN_VOICE_COMPANION_SETTINGS_EVENT, voice);
    /* A request made just before this host mounted. */
    let disposed = false;
    queueMicrotask(() => { if (!disposed && pendingKeys()) { settleKeys(); show("keys", null); } });
    return () => {
      disposed = true;
      for (const stop of stops) stop();
      window.removeEventListener(OPEN_TELEMETRY_SETTINGS_EVENT, privacy);
      window.removeEventListener(OPEN_VOICE_COMPANION_SETTINGS_EVENT, voice);
    };
  }, [show]);
  useEffect(() => { setSettingsWindowShown(open); return () => setSettingsWindowShown(false); }, [open]);
  const go = useCallback((next: SettingsSub) => {
    const left = scroller();
    if (left) scrolls.current.set(pageKey(section, sub), left.scrollTop);
    /* The mapping opened from its row starts fresh. */
    if (next.id === "mapping") mappingMemory.forget();
    focusNext.current = "[data-settings-back]";
    setKeysFocus((was) => ({ key: null, seq: was.seq }));
    setSub(next);
  }, [section, sub, mappingMemory]);
  /** Back to the page `sub` was opened from, at the scroll it was left at. */
  const leave = useCallback((from: SettingsSub) => {
    const to = from.parent ?? null;
    const top = scrolls.current.get(pageKey(section, to));
    restoreRef.current = top !== undefined ? { page: pageKey(section, to), top } : null;
    focusNext.current = from.parent ? [...(from.returnFocus ?? []), "[data-settings-back]"]
      : from.id === "import" ? "[data-settings-back]" : from.id === "service" ? `[data-openai-service="${from.arg}"]` : `[data-settings-sub="${from.id}:${from.arg ?? ""}"]`;
    setSub(to);
  }, [section]);
  const back = useCallback(() => {
    if (sub) {
      leave(sub);
      return;
    }
    if (!phone) return;
    if (section) focusNext.current = `[data-settings-section-row="${section}"]`;
    setSection(null);
  }, [sub, section, phone, leave]);
  /* The phone's back gesture pops the sheet's own history entry. On the mapping or its Accounts page it is a step back,
     as the back row is: the window opens again on the page that one was opened from, at its scroll. A close by the
     window's own hand, and the Viewer moving elsewhere, stay closes. */
  const held = useRef({ sub, leave });
  useEffect(() => { held.current = { sub, leave }; });
  useEffect(() => {
    let was = nav.getState().sheet;
    return nav.subscribe(() => {
      const state = nav.getState();
      const before = was;
      was = state.sheet;
      if (state.sheet === "settings") { closing.current = false; return; }
      if (before !== "settings" || state.sheet !== null || closing.current) return;
      const { sub: page, leave: step } = held.current;
      if (!returning(page) || (state.motion !== undefined && state.motion !== "sheet")) return;
      /* After the traversal's own landing has run, so the entry the window opens again stands above the one it landed on. */
      queueMicrotask(() => { step(page!); nav.openSheet("settings"); });
    });
  }, [nav]);
  const choose = useCallback((next: SettingsSection) => {
    restoreRef.current = null;
    const handOff = HAND_OFF[next];
    if (handOff) { close(); handOff(); return; }
    focusNext.current = phone ? "[data-settings-back]" : null;
    setKeysFocus((was) => ({ key: null, seq: was.seq }));
    setSection(next);
    setSub(null);
  }, [close, phone]);
  useEffect(() => {
    if (!open || !focusNext.current) return;
    const selectors = [focusNext.current].flat();
    focusNext.current = null;
    const surface = document.querySelector<HTMLElement>("[data-settings-window], [data-mobile2-sheet='settings']");
    /* A record removed from under its page took the row that opened it, and the press took the focus with it: the keyboard stays in the section. */
    const body = surface?.querySelector<HTMLElement>("[data-settings-scroller], [data-mobile2-sheet-body]");
    const opener = selectors.map((selector) => surface?.querySelector<HTMLElement>(selector)).find((element) => !!element);
    const landing = body?.querySelector<HTMLElement>("[data-settings-landing]");
    if (opener) opener.focus();
    else if (landing && body) {
      landing.focus({ preventScroll: true });
      /* From its top the rows fall whole, as they do at the end of the scroll. */
      body.scrollTop = wholeRowsTop(body, body.scrollTop + landing.getBoundingClientRect().top - body.getBoundingClientRect().top);
    } else [...(body?.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR) ?? [])].find((element) => !element.hasAttribute("disabled"))?.focus();
  });

  const sections = settingsSectionsOf(HEADER_LAYOUTS[phone ? "phone" : "desktop"]);
  if (!open || typeof document === "undefined") return null;
  const place = { sections, sub, go, back, choose, close, project, keysFocus, restoreRef };
  return createPortal(
    <SettingsDensity.Provider value={phone ? "sheet" : "dialog"}>
      <MemoryReadingProvider project={project}>
        <MappingMemoryContext.Provider value={mappingMemory}>
          {phone ? <PhoneWindow {...place} section={section} /> : <DesktopWindow {...place} section={section ?? "general"} />}
        </MappingMemoryContext.Provider>
      </MemoryReadingProvider>
    </SettingsDensity.Provider>,
    document.body,
  );
}
