"use client";

import { ChevronDown } from "lucide-react";
import { useState } from "react";

import { BUTTON, FOCUS } from "@/components/settings/settingsRows";
import { modelDisplayName } from "@/lib/agent/models";
import type { ProfilePartView } from "@/lib/memory/profileTypes";
import { Back, Face, LinkLine, Page, Scroller, useScreen } from "./ruleParts";
import { levelOf } from "./ruleWords";
import { useMemoryProfile } from "./useMemoryProfile";

/** What the rules are about, each topic leading to its rules, and the short text a model wrote about them for people. */
export function RulesAbout({ project, revision, to, onBack }: { project: string; /** Changes when the rules do. */ revision: string; to: string; onBack: () => void }) {
  const { words, reading, acting } = useScreen(), { t, locale } = words, { view, error, loaded, running, summarize } = useMemoryProfile(project, locale, revision);
  const [open, setOpen] = useState<string | null>(null);
  const count = reading.scopes.reduce((sum, scope) => sum + scope.activeCount, 0), written = count ? view?.overall ?? null : null;
  const parts = count ? (view?.slices ?? []).flatMap(slice => slice.summary ? [{ scope: slice.scope, summary: slice.summary }] : []) : [];
  const code = count ? error ?? view?.run?.errors[0]?.code : null, topics = written?.answer.topics.filter(topic => topic.ruleIds.length) ?? [];
  return <Page name="about"><Scroller name="about" className="rw-fill"><div className="rw-column">
    <Back to={to} onBack={onBack} />
    <section data-rules-description="" aria-busy={running || !loaded && count > 0}>
      <h3>{t("rulesWindow.about.title")}</h3>
      {written ? <><p className="rw-prose"><b>{written.answer.headline}</b></p><p className="rw-prose">{written.answer.text}</p><p className="rw-note">{note(written)}</p></>
        : <p className="rw-prose">{t(!count ? "rulesWindow.empty" : !loaded ? "memoryProfile.reading" : running ? "rulesWindow.about.running" : "rulesWindow.about.none")}</p>}
      {code && !running ? <p role="alert" className="rw-failed">{t(code === "account" ? "memoryProfile.errorAccount" : code === "size" ? "memoryProfile.errorSize" : "memoryProfile.error")}</p> : null}
      {running ? <p role="status" className="rw-note">{t("memoryProfile.loading")}</p> : null}
      {count && loaded && acting ? <button type="button" data-profile-summarize="" disabled={running} onClick={() => void summarize()} className={BUTTON}>{t(running ? "memoryProfile.summarizing" : written ? "rulesWindow.about.again" : "rulesWindow.about.write")}</button> : null}
    </section>
    {topics.length ? <section className="rw-topics"><h3>{t("rulesWindow.about.topics")}</h3><Topics part={written!} /></section> : null}
    {parts.length ? <section className="rw-topics" data-rules-parts=""><h3>{t("rulesWindow.about.levels")}</h3>{parts.map(({ scope, summary }) => { const level = levelOf(scope), shown = open === scope; return <div key={scope} className="rw-part" data-open={shown ? "" : undefined}>
      <button type="button" data-rules-part-of={scope} aria-expanded={shown} onClick={() => setOpen(shown ? null : scope)} className={FOCUS}><Face who={level.reader} size={20} /><span><b>{words.levelName(level)}</b><small>{summary.answer.headline}</small></span><ChevronDown aria-hidden /></button>
      {shown ? <div><p className="rw-prose">{summary.answer.text}</p><Topics part={summary} /></div> : null}
    </div>; })}</section> : null}
  </div></Scroller></Page>;

  /** Which model wrote it, when, how much came after it, and that no agent reads it. */
  function note(part: ProfilePartView): string {
    const added = view?.changes.added ?? 0;
    return [t("rulesWindow.about.by", { model: modelDisplayName("claude", part.model), date: words.date(part.createdAt) }), ...(added ? [t("rulesWindow.about.since", { count: added })] : []), t("rulesWindow.about.people")].join(" ");
  }
}

function Topics({ part }: { part: ProfilePartView }) {
  const { go } = useScreen();
  return part.answer.topics.filter(topic => topic.ruleIds.length).map((topic, index) => <LinkLine key={index} id={`topic-${index}`} value={topic.ruleIds.length} onOpen={() => go({ at: "topic", title: topic.title, ...(topic.text ? { text: topic.text } : {}), ids: topic.ruleIds })}>{topic.title}</LinkLine>);
}
