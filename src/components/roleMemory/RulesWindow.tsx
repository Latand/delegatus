"use client";

import { X } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { Z } from "@/components/layers";
import { useModalLayer } from "@/components/modalLayer";
import { openSettings } from "@/components/settings/openSettings";
import { FOCUS, PRIMARY } from "@/components/settings/settingsRows";
import { useIsMobile } from "@/hooks/useIsMobile";
import { projectDisplayName } from "@/lib/displayNames";
import { useLocale } from "@/lib/i18n";
import type { PanelLocatedRule } from "@/lib/memory/rolePanel";
import { useProjectRules } from "./projectRules";
import { ProfilePages, StopSyncingQuestion, type ProfilePage } from "./ProfilePages";
import { RulePage } from "./RuleDetails";
import { RuleFeed } from "./RuleFeed";
import { RemovedPage, RuleList, TopicPage } from "./RuleList";
import { PageShown, ReadFailed, RulesScreenContext, Status, type RulesPage, type RulesScreen, type RuleSync } from "./ruleParts";
import { RulesAbout } from "./RulesAbout";
import { ruleWords } from "./ruleWords";
import { useLocalProfile } from "./useLocalProfile";

/**
 * The learned rules of one project (docs/design/memory-window/README.md). It
 * opens on the rules in use; the feed of changes, a rule, the topics and the
 * memory profile are pages over that list, each with one way back. A page
 * keeps its place and what was open in it while another stands over it.
 */
export function RulesWindow({ project, focusRule, projectNames = {}, onClose }: { project: string; focusRule?: string; projectNames?: Readonly<Record<string, string>>; onClose: () => void }) {
  const { t, locale } = useLocale(), words = ruleWords(t, locale), phone = useIsMobile();
  const rules = useProjectRules(project), { reading, served, failed, saveFailed, act, retry } = rules;
  const [trail, setTrail] = useState<readonly RulesPage[]>(focusRule ? [{ at: "rules" }, { at: "rule", id: focusRule }] : [{ at: "rules" }]);
  const [removed, setRemoved] = useState<PanelLocatedRule | null>(null);
  /* Only a change to the rules themselves asks for what is derived from them; a re-read of the same rules does not. */
  const revision = served?.scopes.map(scope => `${scope.scope}:${scope.revision}:${scope.activeCount}`).join("|") ?? "";
  const local = useLocalProfile(revision), [profileTrail, setProfileTrail] = useState<readonly ProfilePage[]>([]), [stopping, setStopping] = useState<string | null>(null);
  const frame = useRef<HTMLElement>(null), paged = profileTrail.length > 0;
  useModalLayer({ containerRef: frame, onClose, manageFocus: false });

  /* A page opens on its way back, and going back returns to what opened it. */
  const pressed = useRef<Element | null>(null), openers = useRef<(Element | null)[]>([]), depth = trail.length + (paged ? 1 : 0), before = useRef(0);
  useLayoutEffect(() => {
    if (depth > before.current) (before.current ? frame.current?.querySelector<HTMLElement>("[data-rules-layer]:not([hidden]) :is([data-rules-back], [data-profile-back])") ?? frame.current : frame.current)?.focus({ preventScroll: true });
    else if (depth < before.current) {
      const opener = openers.current[depth - 1];
      (opener instanceof HTMLElement && opener.isConnected ? opener : frame.current)?.focus({ preventScroll: true });
    }
    before.current = depth;
  }, [depth]);
  const leave = () => { openers.current[depth - 1] = pressed.current; setRemoved(null); };
  const go = (page: RulesPage) => { leave(); setTrail([...trail, page]); };
  const back = () => { setRemoved(null); setTrail(trail.slice(0, -1)); };

  if (typeof document === "undefined") return null;
  const acting = reading?.enabled ?? true, total = reading?.scopes.reduce((sum, scope) => sum + scope.activeCount, 0) ?? 0;
  const kept = local.reading.panel?.state === "local" ? local.reading.panel.profile : null;
  const sync: RuleSync | undefined = kept ? { excluded: new Set(kept.excluded), busy: local.sending !== null, onStop: setStopping, onAgain: id => void local.send({ action: "exclude", id, excluded: false }) } : undefined;
  const banner: ReactNode = <>
    {reading && !acting ? <OffLine paused={reading.pausedBy === "memorySource"} onSettings={() => { onClose(); openSettings("memory"); }} /> : null}
    {local.refusal?.action === "exclude" && stopping === null ? <p role="alert" data-rules-sync-refused="" className="rw-alert">{t("profilePage.refused")}</p> : null}
    {saveFailed ? <p role="alert" data-rules-save-failed="" className="rw-alert">{t("roleMemory.saveFailed")}</p> : null}
    {failed.has("overview") ? <div className="rw-alert"><ReadFailed text={t("rulesWindow.failed.rules")} onRetry={() => retry("overview")} /></div> : null}
  </>;
  const screen: Omit<RulesScreen, "reading"> = {
    words, phone, rules, acting, since: reading?.numbers?.since ?? new Date(new Date().getTime() - 7 * 86_400_000).toISOString(), removed, sync, go, banner,
    forget: () => setRemoved(null),
    /* A removal and its undo are drawn at once; a refused one takes itself back. */
    remove: entry => { setRemoved(entry); void act({ action: "delete", id: entry.rule.id, ...entry }).then(saved => { if (!saved) setRemoved(held => held === entry ? null : held); }); },
    restore: entry => { const held = removed; setRemoved(null); void act({ action: "restore", id: entry.rule.id, ...entry }).then(saved => { if (!saved && held) setRemoved(held); }); },
    revert: (version, entry) => void act({ action: "revert", id: version.id, version, ...entry }),
  };
  const shownName = projectDisplayName(project, projectNames[project] ?? projectNames[reading?.project ?? project]);
  const title = (page: RulesPage) => page.at === "topic" ? page.title : t(({ rules: "profilePage.rules", feed: "rulesWindow.feed", removed: "rulesWindow.gone.page", rule: "rulesWindow.rule", about: "rulesWindow.about" } as const)[page.at]);
  const draw = (page: RulesPage, index: number) => {
    const way = { to: index ? title(trail[index - 1]!) : "", onBack: back };
    if (page.at === "rules") return <RuleList profile={local} onProfile={() => { leave(); local.forget(); setProfileTrail(["panel"]); }} />;
    if (page.at === "feed") return <RuleFeed start={page.kind} {...way} />;
    if (page.at === "removed") return <RemovedPage {...way} />;
    if (page.at === "about") return <RulesAbout project={project} revision={revision} {...way} />;
    return page.at === "topic" ? <TopicPage topic={page} {...way} /> : <RulePage id={page.id} {...way} />;
  };
  return createPortal(<>
    <div className={`rw-backdrop ${Z.overlay}`} onClick={onClose}>
      <section ref={frame} tabIndex={-1} data-rules-window="" data-status-surface="" data-phone={phone ? "" : undefined} data-settings-density={phone ? "sheet" : undefined} inert={stopping !== null} role="dialog" aria-modal="true" aria-labelledby="rules-window-title"
        className="rw" onClickCapture={event => { pressed.current = (event.target as Element).closest("button"); /* not every browser focuses what was clicked */ }} onClick={event => event.stopPropagation()}>
        <header className="rw-head">
          <div className="rw-heading"><h2 id="rules-window-title">{t("roleMemory.row")}</h2>
            {/* A long name gives way to the count, which says whether the rules act. */}
            <p data-rules-total=""><span className="truncate" title={shownName}>{shownName}</span>{total ? <span className="rw-total">{` · ${t(acting ? "rulesWindow.inUse" : "rulesWindow.idle", { count: total })}`}</span> : null}</p></div>
          <button type="button" data-rules-window-close="" aria-label={t("roleMemory.window.close")} onClick={onClose} className={`rw-close ${FOCUS}`}><X aria-hidden /></button>
        </header>
        {reading ? <RulesScreenContext value={{ ...screen, reading }}>
          {trail.map((page, index) => { const shown = !paged && index === trail.length - 1; return <div key={index} data-rules-layer={page.at} hidden={!shown} className="rw-layer"><PageShown value={shown}>{draw(page, index)}</PageShown></div>; })}
        </RulesScreenContext> : failed.has("overview") ? <RulesScreenContext value={{ ...screen, reading: null as never }}>{banner}</RulesScreenContext>
          : <p role="status" data-rules-window-loading="" className="rw-empty">{t("roleMemory.reading")}</p>}
        {paged ? <div data-rules-layer="profile" className="rw-layer"><ProfilePages profile={local} project={reading?.project ?? project} projectNames={projectNames} trail={profileTrail} mobile={phone} closeWindow={onClose}
          go={page => { local.forget(); setProfileTrail([...profileTrail, page]); }} back={() => setProfileTrail(profileTrail.slice(0, -1))} home={() => setProfileTrail(["panel"])} /></div> : null}
      </section>
    </div>
    {stopping !== null ? <StopSyncingQuestion id={stopping} profile={local} mobile={phone} onClose={() => setStopping(null)} /> : null}
  </>, document.body);
}

/** The rules stand idle: said once, above everything. Paused by Settings, with the press that ends it; switched off for the installation, which Settings cannot change. */
function OffLine({ paused, onSettings }: { paused: boolean; onSettings: () => void }) {
  const { t } = useLocale();
  return <div role="status" data-rules-window-off={paused ? "memorySource" : "override"} className="rw-off">
    <p><b><Status tone="off">{t(paused ? "rulesWindow.paused" : "rulesWindow.off")}</Status></b>{t(paused ? "rulesWindow.paused.text" : "rulesWindow.off.text")}</p>
    {paused ? <button type="button" data-rules-settings="" onClick={onSettings} className={PRIMARY}>{t("rulesWindow.paused.settings")}</button> : null}
  </div>;
}
