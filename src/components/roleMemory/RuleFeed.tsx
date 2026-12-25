"use client";

import { ChevronDown } from "lucide-react";
import { useState, type ReactNode } from "react";

import { BUTTON, FOCUS } from "@/components/settings/settingsRows";
import type { MessageKey } from "@/lib/i18n";
import type { PanelPass } from "@/lib/memory/rolePanel";
import type { PanelChange, PanelChangeEntry, PanelRun } from "@/lib/memory/ruleChanges";
import type { StoredChangeKind } from "@/lib/memory/roleTypes";
import { readKey, rowsOf } from "./projectRules";
import { Back, Choice, Diff, Face, LinkLine, Page, RowsEnd, Scroller, Status, useScreen, useWants, type FeedKind } from "./ruleParts";
import { changedBy, dayKey, levelOf } from "./ruleWords";

const FAILURES: Record<string, MessageKey> = {
  "no-account": "roleMemory.failure.noAccount", "no-repository": "roleMemory.failure.noRepository", "launch-refused": "roleMemory.failure.launchRefused",
  "launch-failed": "roleMemory.failure.launchFailed", "turn-error": "roleMemory.failure.turnError", "timed-out": "roleMemory.failure.timedOut",
};
const useFailure = () => { const { t } = useScreen().words; return (failure: string | null) => !failure ? null : FAILURES[failure] ? t(FAILURES[failure]) : failure; };
/** What a run did, in the order it is told. A rule it kept has not changed: its doubt was settled. */
const GROUPS: StoredChangeKind[] = ["joined", "reworded", "moved", "split", "added", "restored", "removed", "kept"];
const ENDED = new Set<PanelPass["state"]>(["succeeded", "failed", "partial"]);

/** What happened to the rules, newest first: a line for each change, and one for each run of the curator however much it changed. */
export function RuleFeed({ start, to, onBack }: { start: FeedKind; to: string; onBack: () => void }) {
  const { words, rules, reading, phone, go } = useScreen(), { t } = words, { numbers } = reading;
  const [kind, setKind] = useState(start), [depth, setDepth] = useState({ kind, pages: 1 }), pages = depth.kind === kind ? depth.pages : 1;
  const key = readKey("changes", kind === "all" ? "" : kind), rows = rowsOf<PanelChangeEntry>(rules.lists, key), failed = rules.failed.has(key);
  useWants([{ key, pages }]);
  /* A run that broke off and changed nothing is a quiet line; one that ended well and changed nothing is only counted beside the feed. */
  const events = rows.items, days = [...new Set(events.map(event => dayKey(event.at)))];
  /* Only what happened is counted: a zero is no news. */
  const week = numbers ? [numbers.added && t("rulesWindow.chip.new", { count: numbers.added }), numbers.reworded && t("rulesWindow.chip.reworded", { count: numbers.reworded }), numbers.removed && t("rulesWindow.feed.gone", { count: numbers.removed })].filter(Boolean) : [];
  const lead = !numbers ? t("rulesWindow.feed") : kind !== "removed" ? week.length ? t("rulesWindow.feed.week", { changes: week.join(", ") }) : t("rulesWindow.feed.quiet")
    : !numbers.removedInAll ? t("rulesWindow.feed.noneGone") : `${t("rulesWindow.feed.goneInAll", { count: numbers.removedInAll })}${numbers.removed ? t("rulesWindow.feed.goneThisWeek", { count: numbers.removed }) : ""}`;
  return <Page name="feed" start={kind}><div className="rw-feed-page">
    <Scroller name="feed" start={kind} className="rw-feed">
      <Back to={to} onBack={onBack} />
      {phone && kind === "removed" ? <CuratorNote /> : null}
      <div className="rw-lead"><h3>{lead}</h3><Choice<FeedKind> id="kind" label={t("rulesWindow.feed.kind")} value={kind} onChange={setKind}
        options={[["all", t("rulesWindow.feed.all")], ["added", t("rulesWindow.feed.added")], ["reworded", t("rulesWindow.feed.reworded")], ["removed", t("rulesWindow.feed.removedAndCurator")]]} /></div>
      {numbers?.removedInAll && (kind === "all" || kind === "removed") ? <LinkLine id="removed" value={kind === "all" ? numbers.removedInAll : undefined} onOpen={() => go({ at: "removed" })}>{t("rulesWindow.link.removed")}</LinkLine> : null}
      {days.map(day => { const own = events.filter(event => dayKey(event.at) === day); return <section key={day} className="rw-day"><h4>{words.day(own[0]!.at)}</h4>
        <ol>{own.map(event => event.kind === "broken" ? <BrokenRun key={event.pass.id} pass={event.pass} at={event.at} />
          : event.kind === "run" ? <RunEntry key={event.run.id} run={event.run} at={event.at} /> : <ChangeEntry key={`${event.at}/${event.change.did}/${event.change.id}`} change={event.change} />)}</ol>
      </section>; })}
      {failed || !rows.read || rows.more ? <RowsEnd pages={rows.pages} failed={failed ? t("rulesWindow.failed.feed") : null} onSeen={rows.read ? () => setDepth({ kind, pages: rows.pages + 1 }) : undefined} onRetry={() => rules.retry(key)} />
        : !events.length ? <p className="rw-empty">{t("rulesWindow.feed.none")}</p> : null}
    </Scroller>
    {phone ? null : <Scroller name="curator" className="rw-aside"><CuratorNote /></Scroller>}
  </div></Page>;
}

/** Why a change was made, or what became of the rule. A person's own removal needs no reason. */
function Because({ change }: { change: PanelChange }) {
  const { words } = useScreen(), { t } = words;
  if (change.did === "removed" || change.did === "joined") {
    if (change.reason === "deleted") return null;
    const said = words.sentence(words.reason({ state: change.did === "joined" ? "merged" : "archived", reason: change.reason ?? (change.did === "removed" && change.state === "merged" ? "duplicate" : undefined) }));
    return <span className="rw-why">{change.into ? <>{t("rulesWindow.nowIn")} <i lang="en">{change.into.rule}</i></> : change.note ? <>{said}. <i lang="en">{change.note}</i></> : said}</span>;
  }
  const note = change.note ? <i lang="en">{change.note}</i> : null;
  const place = (level: string | null | undefined) => level ? words.levelName(levelOf(level)) : t("rulesWindow.elsewhere");
  if (change.did === "moved") return <span className="rw-why" data-rule-moved="">{t("rulesWindow.wasAndIs", { from: place(change.from), to: place(change.to) })}{note ? <>. {note}</> : null}</span>;
  if (change.did === "split") return <span className="rw-why">{t("rulesWindow.parts", { count: change.parts?.length ?? 0 })}{note ? <>. {note}</> : null}</span>;
  /* The rule's own reason is not why the curator worded it otherwise. */
  return change.note || change.by !== "curator" ? <span className="rw-why" lang="en">{change.note ?? change.why}</span> : null;
}

function ChangeEntry({ change }: { change: PanelChange }) {
  const { words, go, restore } = useScreen(), who = changedBy(change);
  return <li className="rw-entry" data-rule-change={change.did} data-rule-id={change.id}>
    <Face who={who} size={24} />
    <button type="button" onClick={() => go({ at: "rule", id: change.id })} className={`rw-tell ${FOCUS}`}>
      <span className="rw-who"><span><b>{words.whoName(who)}</b> {words.did(change, who)}</span><time dateTime={change.at}>{words.time(change.at)}</time></span>
      <span lang="en" className="rw-said">{change.before ? <Diff before={change.before.rule} next={change.rule} /> : change.rule}</span>
      <Because change={change} />
    </button>
    {change.did === "removed" && change.by === "operator" && change.state !== "active" ? <button type="button" data-left-rule-restore={change.id} onClick={() => restore({ scope: change.scope, rule: asRule(change) })} className={BUTTON}>{words.t("rulesWindow.restore")}</button> : null}
  </li>;
}
/** A change names the rule it touched; the press needs no more of it than its words and its place. */
const asRule = ({ id, rule, why, at, state, roleId = null, stageId = "" }: PanelChange) => ({ id, rule, why, state, roleId, stageId, hints: [], fixRound: false, fresh: false, createdAt: "", changedAt: at, removed: { at, by: "operator" as const }, versionCount: 0, mergedCount: 0 });

/** One run of the curator: a line until it is opened, then what it did, two rules of a kind until more are asked for. */
function RunEntry({ run, at }: { run: PanelRun; at: string }) {
  const { words, rules } = useScreen(), { t } = words, failure = useFailure(), [open, setOpen] = useState(false);
  const groups = GROUPS.flatMap(did => run.groups[did] ? [[did, run.groups[did]] as const] : []), count = groups.reduce((sum, [did, group]) => sum + (did === "kept" ? 0 : group.count), 0);
  /* The order is told where it is all that changed: beside other changes it follows from them. */
  const did = [...groups.map(([did, group]) => t(`rulesWindow.run.${did}`, { count: group.count })), ...(run.reordered && !count ? [t("rulesWindow.run.reordered")] : [])].join(", ");
  return <li className="rw-entry rw-run" data-curation-pass={run.id} data-open={open ? "" : undefined}>
    <Face who="curator" size={24} />
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className={`rw-tell ${FOCUS}`}>
      <span className="rw-who"><span><b>{t("rulesWindow.curator")}</b> {count ? t("rulesWindow.run.did", { count }) : t("rulesWindow.run.reread")}{run.revertedAt ? t("rulesWindow.run.undone") : ""}</span><time dateTime={at}>{words.time(at)}<ChevronDown aria-hidden /></time></span>
      {/* Opened, each number stands on its group and is not said here as well. */}
      {open && groups.length ? null : <span className="rw-why">{did}</span>}
      {run.state === "failed" || run.state === "partial" ? <span className="rw-why"><Status tone="fail">{t("rulesWindow.run.broke", { why: failure(run.failure) ?? t("rulesWindow.run.unfinished") })}</Status></span> : null}
    </button>
    {open ? <div className="rw-run-more">
      {!run.own ? <p className="rw-note">{t("rulesWindow.run.elsewhere")}</p>
        : run.revertedAt ? run.skippedCount ? <p className="rw-note" data-curation-skipped="">{t("rulesWindow.run.skipped", { count: run.skippedCount })}</p> : null
        : ENDED.has(run.state) ? <div className="rw-run-undo"><button type="button" data-curation-undo={run.id} onClick={() => void rules.act({ action: "revert-pass", id: run.id })} className={BUTTON}>{t("rulesWindow.run.undo")}</button><p className="rw-note">{t("rulesWindow.run.undo.note")}</p></div> : null}
      {groups.map(([did, group]) => <RunGroup key={did} run={run.id} did={did} group={group} />)}
    </div> : null}
  </li>;
}

/** What a run did of one kind: two rules, then a page of them at a time as far as the reader scrolls. */
function RunGroup({ run, did, group }: { run: string; did: StoredChangeKind; group: { count: number; items: PanelChange[] } }) {
  const { words: { t }, rules, go } = useScreen(), [pages, setPages] = useState(0);
  const key = readKey("run", `${run} ${did}`), rest = rowsOf<PanelChange>(rules.lists, key), failed = rules.failed.has(key);
  useWants(pages ? [{ key, pages }] : []);
  const items = pages && rest.items.length >= group.items.length ? rest.items : group.items;
  return <section data-run-group={did}><h5>{t(`rulesWindow.group.${did}`)} <span>{group.count}</span></h5>
    {items.map(change => <button key={change.id} type="button" data-run-rule={change.id} onClick={() => go({ at: "rule", id: change.id })} className={`rw-touched ${FOCUS}`}>
      <span lang="en">{change.before ? <Diff before={change.before.rule} next={change.rule} /> : change.rule}</span><small><Because change={change} /></small>
    </button>)}
    {pages ? failed || !rest.read || rest.more ? <RowsEnd pages={rest.pages} failed={failed ? t("rulesWindow.failed.run") : null} onSeen={rest.read ? () => setPages(rest.pages + 1) : undefined} onRetry={() => rules.retry(key)} /> : null
      : items.length < group.count ? <button type="button" data-run-rest={did} onClick={() => setPages(1)} className={`rw-more ${FOCUS}`}>{t("rulesWindow.run.rest", { count: group.count - items.length })}<ChevronDown aria-hidden /></button> : null}
  </section>;
}

function BrokenRun({ pass, at }: { pass: PanelPass; at: string }) {
  const { words } = useScreen(), { t } = words, failure = useFailure();
  return <li className="rw-entry rw-broken" data-curation-pass={pass.id}><Face who="curator" size={24} />
    <p className="rw-who"><span><Status tone="fail">{t("rulesWindow.run.broken", { why: failure(pass.failure) ?? t("rulesWindow.run.unfinished") })}</Status></span><time dateTime={at}>{words.time(at)}</time></p></li>;
}

/** Who the curator is, and when it was here and comes again. */
function CuratorNote() {
  const { words, reading, acting, phone } = useScreen(), { t } = words, { curation, numbers, scopes } = reading, failure = useFailure();
  const passes = curation.passes, latest = passes[0], since = numbers?.since ?? "", week = passes.filter(pass => pass.claimedAt >= since), same = week.filter(pass => pass.state === "succeeded" && !pass.told).length;
  const next = words.nextRun(curation), more = curation.more && week.length === passes.length ? "+" : "", working = curation.running;
  const lines: [string, ReactNode][] = [
    [t("rulesWindow.curator.last"), curation.lastAt ? <time dateTime={curation.lastAt}>{words.when(curation.lastAt)}, {words.time(curation.lastAt)}</time> : t("rulesWindow.curator.never")],
    ...(acting ? [[t("rulesWindow.curator.next"), next ?? t(scopes.some(scope => scope.activeCount) ? "rulesWindow.curator.unknown" : "rulesWindow.curator.noRules")] as [string, ReactNode]] : []),
    ...(week.length ? [[t("rulesWindow.curator.week"), `${week.length}${more}`]] as [string, ReactNode][] : []),
    ...(same ? [[t("rulesWindow.curator.same"), same]] as [string, ReactNode][] : []),
  ];
  return <section className="rw-curator" data-curator="">
    <Face who="curator" size={phone ? 32 : 56} />
    <div><h3>{t("rulesWindow.curator")}</h3><p>{t("rulesWindow.curator.is")}</p></div>
    <dl>{lines.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
    {!acting ? <p className="rw-note">{t(reading.pausedBy === "memorySource" ? "rulesWindow.curator.paused" : "rulesWindow.curator.off")}</p>
      : !working && latest?.state === "failed" ? <p className="rw-note"><Status tone="fail">{t("rulesWindow.curator.failed", { why: failure(latest.failure) ?? t("rulesWindow.run.unfinished") })}</Status></p> : null}
  </section>;
}
