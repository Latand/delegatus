"use client";

import { ChevronDown } from "lucide-react";
import { useState, type ReactNode } from "react";

import { BUTTON, FOCUS } from "@/components/settings/settingsRows";
import type { PanelLocatedRule, PanelRule, PanelVersion } from "@/lib/memory/rolePanel";
import { readKey, rowsOf } from "./projectRules";
import { Back, Diff, Face, Page, ReadFailed, RowsEnd, Scroller, Status, useScreen, useWants } from "./ruleParts";
import { authorOf, levelOf, revisedBy, type Who } from "./ruleWords";

/** Everything the window knows of one rule, a line each. `placed` leaves out whose rule it is, where its place says so. */
function RuleFacts({ entry, placed = false, why = false }: { entry: PanelLocatedRule; placed?: boolean; why?: boolean }) {
  const { words, reading, acting, go } = useScreen(), { t, when } = words;
  const { rule, scope } = entry, level = levelOf(scope), shipped = level.reach === "install";
  const facts: [string, ReactNode][] = [];
  const fact = (key: Parameters<typeof t>[0], value: ReactNode) => { if (value) facts.push([t(key), value]); };
  if (why) fact("rulesWindow.fact.why", <span lang="en">{rule.why}</span>);
  if (rule.mark) {
    const next = words.nextRun(reading.curation);
    fact("rulesWindow.fact.doubt", <span data-rule-doubt="">{rule.mark.reasons.map(which => <Status key={which} tone="doubt">{words.doubt(rule.mark!, which, rule.misled?.at ?? rule.mark!.at)}</Status>)}
      <span>{!acting ? t("rulesWindow.doubt.rests") : next ? t("rulesWindow.doubt.next", { next }) : t("rulesWindow.doubt.later")}</span></span>);
  }
  /* A rule the curator kept looks as before, so that decision is named; a rewording or a removal already is, beside the rule. */
  if (rule.check) fact("rulesWindow.fact.check", <span data-rule-check={rule.check.decision}>{rule.check.decision === "keep" ? `${t("rulesWindow.checked.keep", { when: when(rule.check.at) })} ` : null}<span lang="en">{rule.check.why}</span></span>);
  if (!placed) fact("rulesWindow.fact.reader", <span className="rw-with-face"><Face who={level.reader} size={18} />{words.levelName(level)}</span>);
  if (shipped) fact("rulesWindow.fact.from", t("roleMemory.swarmPublic"));
  else {
    fact("rulesWindow.fact.from", words.origin(rule));
    if (rule.movedFrom !== undefined) fact("rulesWindow.fact.moved", t("rulesWindow.was", { level: rule.movedFrom ? words.levelName(levelOf(rule.movedFrom)) : t("rulesWindow.elsewhere") }));
    fact("rulesWindow.fact.applied", words.applied(rule.applied));
    /* While they are in doubt, the doubt says it. */
    if (rule.misled && !rule.mark?.reasons.includes("misled")) fact("rulesWindow.fact.misled", words.applied(rule.misled));
    if ((rule.tasks ?? 0) > 1) fact("rulesWindow.fact.learned", t("rulesWindow.tasks", { count: rule.tasks! }));
    if (rule.mergedCount) fact("rulesWindow.fact.joined", t("rulesWindow.joined", { count: rule.mergedCount }));
    if (rule.state === "active") fact("rulesWindow.fact.curator", rule.keptByOperatorAt ? t("rulesWindow.kept", { when: when(rule.keptByOperatorAt) }) : rule.awaitingCuration && !rule.mark ? t("rulesWindow.unread") : null);
    if (rule.note && rule.note !== rule.check?.why) fact("rulesWindow.fact.note", <span lang="en">{rule.note}</span>);
    if (rule.where) fact("rulesWindow.fact.where", rule.where);
    if (rule.counterpart) fact(rule.reason === "contradicted" ? "rulesWindow.fact.instead" : "rulesWindow.fact.into",
      <button type="button" data-rule-counterpart={rule.counterpart.id} lang="en" onClick={() => go({ at: "rule", id: rule.counterpart!.id })} className={`rw-inline ${FOCUS}`}>{rule.counterpart.rule}</button>);
  }
  return <dl className="rw-facts" data-rule-provenance="">{facts.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>;
}

/** What a person can do with a rule: take it out or put it back, and keep it out of the memory profile. */
function RuleActions({ entry }: { entry: PanelLocatedRule }) {
  const { words: { t }, sync, remove, restore } = useScreen(), { rule } = entry, off = !!sync?.excluded.has(rule.id);
  if (levelOf(entry.scope).reach === "install") return null;
  return <div className="rw-actions">
    {rule.state === "active" ? <button type="button" data-learned-rule-delete={rule.id} onClick={() => remove(entry)} className={BUTTON}>{t("rulesWindow.remove")}</button>
      : <button type="button" data-left-rule-restore={rule.id} onClick={() => restore(entry)} className={BUTTON}>{t("rulesWindow.restore")}</button>}
    {sync && rule.state === "active" ? <button type="button" data-rule-sync-toggle={rule.id} disabled={sync.busy} onClick={() => (off ? sync.onAgain : sync.onStop)(rule.id)} className={`rw-quiet ${FOCUS}`}>{t(off ? "profilePage.excluded.again" : "profilePage.stop")}</button> : null}
  </div>;
}

/** The rule's wordings from the present one back to the first; an earlier one opens and can be used again. */
function RuleLife({ entry }: { entry: PanelLocatedRule }) {
  const { words, rules, revert } = useScreen(), { t } = words, { rule } = entry;
  const [pages, setPages] = useState(1), [chosen, setChosen] = useState<string | null>(null);
  const key = readKey("versions", rule.id), stored = rule.versionCount > 0;
  useWants(stored ? [{ key, pages, stamp: `${rule.changedAt}:${rule.versionCount}` }] : []);
  const rows = rowsOf<PanelVersion>(rules.lists, key), failed = rules.failed.has(key), whole = !stored || rows.read && !rows.more;
  const earlier = stored ? rows.items : [];
  type Wording = { id: string; text: string; why: string; who: Who; at: string; version?: PanelVersion; decided?: PanelVersion["decisionAuthor"]; returned?: boolean; revised: boolean };
  /* A rule that was moved or put in another order has the words it had: the day and the author are those of the wording. */
  const wording = (held: Pick<PanelRule, "id" | "rule" | "why" | "createdAt" | "worded" | "revisedBy" | "decisionAuthor">, version?: PanelVersion): Wording => { const { worded, revisedBy: last, decisionAuthor } = held; return {
    id: held.id, text: held.rule, why: held.why, ...(version ? { version } : {}), at: worded?.at ?? held.createdAt, revised: !!worded,
    who: worded ? worded.by ? revisedBy({ ...worded, by: worded.by }) : "server" : decisionAuthor ? "you" : authorOf(rule),
    ...(decisionAuthor ? { decided: decisionAuthor } : {}), ...(last?.revertedTo && last.at === worded?.at ? { returned: true } : {}) }; };
  /* A text that an import brought was never in force here: it follows the rule's own wordings and is compared with none. */
  const own = [wording(rule), ...earlier.filter(version => !version.imported).map(version => wording(version, version))];
  const told: Wording[] = [...own, ...earlier.flatMap(version => version.imported ? [{ id: version.id, text: version.rule, why: version.why, version, at: version.imported.at, who: "server" as const, revised: false }] : [])];
  return <section className="rw-life" data-rule-versions={rule.id}>
    <h4>{t("rulesWindow.life")}</h4>
    <ol>{told.map((entryWording, index) => {
      /* A rule that has its first wording again does not list it, and the oldest one left is then a rewording. */
      const { id, text, why, who, at, version, decided, returned, revised } = entryWording, before = index < own.length ? own[index + 1]?.text : undefined, first = whole && !revised && index === own.length - 1, open = chosen === id;
      const you = who === "you" ? "you." : "";
      return <li key={id} data-chosen={open ? "" : undefined}>
        <Face who={who} size={24} />
        <button type="button" data-rule-wording={id} disabled={!version} aria-expanded={version ? open : undefined} onClick={() => setChosen(open ? null : id)} className={`rw-tell ${FOCUS}`}>
          <span className="rw-who"><span><b>{words.whoName(who)}</b> {version?.imported ? t("rulesWindow.life.imported") : t(first ? `rulesWindow.life.${you}added` : returned ? `rulesWindow.life.${you}returned` : `rulesWindow.life.${you}reworded`)}{decided ? `, ${t(`rulesWindow.origin.${decided}`)}` : ""}</span><time dateTime={at}>{words.date(at)}{version ? <ChevronDown aria-hidden /> : null}</time></span>
          <span lang="en" className="rw-said">{before === undefined || open ? text : <Diff before={before} next={text} />}</span>
          {open ? <span lang="en" className="rw-why">{why}</span> : null}
        </button>
        {open && version ? <button type="button" data-rule-revert={version.id} onClick={() => { revert(version, entry); setChosen(null); }} className={BUTTON}>{t("rulesWindow.take")}</button> : null}
      </li>;
    })}</ol>
    {stored && (failed || !whole) ? <RowsEnd pages={rows.pages} failed={failed ? t("roleMemory.failed.versions") : null} onSeen={rows.read ? () => setPages(rows.pages + 1) : undefined} onRetry={() => rules.retry(key)} /> : null}
  </section>;
}

/** A rule opened where it stands in a list. */
export function OpenedRule({ entry, placed }: { entry: PanelLocatedRule; placed: boolean }) {
  return <div className="rw-opened">
    <RuleFacts entry={entry} placed={placed} why />
    <RuleActions entry={entry} />
    {entry.rule.versionCount ? <RuleLife entry={entry} /> : null}
  </div>;
}

/** One rule as a page of its own: its text and reason, its facts beside them, and its life. */
export function RulePage({ id, to, onBack }: { id: string; to: string; onBack: () => void }) {
  const { words, rules, since, acting, removed, restore } = useScreen(), { t } = words;
  const key = readKey("rule", id);
  useWants([{ key, pages: 1 }]);
  const entry = rowsOf<PanelLocatedRule>(rules.lists, key).items[0], failed = rules.failed.has(key), read = rules.lists.has(key);
  const back = <Back to={to} onBack={onBack} />;
  if (!entry) return <Page name="rule"><Scroller name="rule" className="rw-fill"><div className="rw-column">{back}
    {failed ? <ReadFailed text={t("roleMemory.failed.linked")} onRetry={() => rules.retry(key)} /> : <p role="status" data-rules-more={read ? undefined : ""} className="rw-empty">{t(read ? "rulesWindow.rule.gone" : "roleMemory.reading")}</p>}
  </div></Scroller></Page>;
  const { rule } = entry, gone = rule.state !== "active", state = words.state(rule, since, acting);
  const removal = () => {
    const by = rule.removed?.by ?? (rule.reason === "deleted" ? "operator" : null), reason = words.reason(rule);
    if (by === "operator") return t("rulesWindow.gone.you");
    return by === "curator" ? t("rulesWindow.gone.curator", { when: words.when(rule.removed!.at), reason }) : t("rulesWindow.gone.other", { reason });
  };
  return <Page name="rule"><Scroller name="rule" className="rw-fill"><div className="rw-rule-page" data-rule-page={rule.id}>
    <div className="rw-rule-main">
      {back}
      {gone ? <div className="rw-undo" role="status" data-rule-gone=""><p><b>{removal()}</b></p>
        <button type="button" data-left-rule-restore={rule.id} className={BUTTON} onClick={() => restore(entry)}>{t(removed?.rule.id === rule.id ? "rulesWindow.undo" : "rulesWindow.restore")}</button></div> : null}
      <h3 lang="en" className="rw-rule-text">{rule.rule}</h3>
      <p className="rw-prose" lang="en">{rule.why}</p>
    </div>
    <aside className="rw-beside">
      {state.tone && !gone && !rule.mark ? <Status tone={state.tone}>{state.words}</Status> : null}
      <RuleFacts entry={entry} />
      {gone ? null : <RuleActions entry={entry} />}
    </aside>
    {levelOf(entry.scope).reach === "install" ? null : <RuleLife entry={entry} />}
  </div></Scroller></Page>;
}
