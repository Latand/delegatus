"use client";

import { ChevronDown, ChevronRight } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { FOCUS } from "@/components/settings/settingsRows";
import type { PanelLocatedRule, PanelScope } from "@/lib/memory/rolePanel";
import type { LevelNumbers, RuleListQuery } from "@/lib/memory/rulePanelLists";
import { RULE_MAX_CHARS } from "@/lib/memory/roleTypes";
import { isNew, isReworded, readKey, rowsOf, rulesKey, RULES_PER_LOOKUP, type RuleWant } from "./projectRules";
import { ProfileEntry } from "./ProfilePages";
import { OpenedRule } from "./RuleDetails";
import { Back, byNews, Choice, Face, Found, LinkLine, Page, ReadFailed, RowsEnd, RowState, Scroller, SearchField, Status, UndoRow, useScreen, useWants, WhoseChoice, type RulesPage, type RulesScreen } from "./ruleParts";
import { EVERYONE, levelOf, monthKey, type Reach, type Reader } from "./ruleWords";
import type { LocalProfileState } from "./useLocalProfile";

type Order = "role" | "oldest" | "newest";
type State = NonNullable<RuleListQuery["only"]>;
/** The number of a level that says how many of its rules are in a state. */
const COUNTED = { new: "added", reworded: "reworded", marked: "marked" } as const satisfies Record<State, keyof LevelNumbers>;
type Leveled = { reader: Reader; scopes: Partial<Record<Reach, PanelScope>>; counts: Record<Reach, number> };

/** Rules a level shows before it is asked for all of them. */
const FIRST: Record<Reach, number> = { here: 2, everywhere: 1, install: 1 };
/** A longer level is read in parts: what stands out, then the rest by the month it was added. */
const IN_PARTS = 12;
const REACHES: Reach[] = ["here", "everywhere", "install"];
/** The roles that work most stand first; any other follows in the order the levels come. */
const FIRST_ROLES = ["builder", "reviewer", "architect", "orchestrator"];
/** A level's size is news only near its limit. */
const NEAR_BOUND = 0.8;
/** The fewest rules that can fill a level that far, each at its length limit with its id beside it. */
const couldBeFull = (scope: PanelScope) => scope.activeCount * (RULE_MAX_CHARS + 32) >= scope.bound * NEAR_BOUND;

function leveled(scopes: readonly PanelScope[]): Leveled[] {
  const readers = new Map<Reader, Leveled>([[EVERYONE, { reader: EVERYONE, scopes: {}, counts: { here: 0, everywhere: 0, install: 0 } }]]);
  for (const scope of scopes) {
    const { reader, reach } = levelOf(scope.scope);
    const held = readers.get(reader) ?? { reader, scopes: {}, counts: { here: 0, everywhere: 0, install: 0 } };
    held.scopes[reach] = scope; held.counts[reach] = scope.activeCount;
    readers.set(reader, held);
  }
  const place = ({ reader }: Leveled) => reader === EVERYONE ? -1 : FIRST_ROLES.includes(reader) ? FIRST_ROLES.indexOf(reader) : FIRST_ROLES.length;
  return [...readers.values()].sort((a, b) => place(a) - place(b));
}
const holds = ({ counts }: Leveled) => counts.here + counts.everywhere + counts.install > 0;

/** The rule just removed keeps its row among `items`, for its undo, where it belonged to them. */
function withRemoved(items: PanelLocatedRule[], removed: PanelLocatedRule | null, belongs: (entry: PanelLocatedRule) => boolean) {
  return removed && belongs(removed) ? [...items.filter(entry => entry.rule.id !== removed.rule.id), removed] : items;
}
const inState = ({ rule }: PanelLocatedRule, only: State | null, since: string) => !only || (only === "new" ? isNew(rule, since) : only === "reworded" ? isReworded(rule, since) : !!rule.mark);
const mentions = ({ rule }: PanelLocatedRule, query: string) => { const text = `${rule.rule}\n${rule.why}`.toLocaleLowerCase(); return query.toLocaleLowerCase().split(/\s+/u).every(word => text.includes(word)); };

/** What was typed, once the typing rests. */
function useSettled(value: string): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    if (value === settled) return;
    const timer = setTimeout(() => setSettled(value), value ? 250 : 0);
    return () => clearTimeout(timer);
  }, [value, settled]);
  return value ? settled : "";
}

/** Rules in one order over several levels, read as far as was scrolled. Levels are read side by side, so only what every one of them has reached is shown. */
function useDated(query: Omit<RuleListQuery, "scope"> & { scopes: (string | undefined)[] } | null) {
  const { rules, words } = useScreen(), { scopes = [], ...asked } = query ?? {};
  const keys = query ? scopes.map(scope => rulesKey({ ...asked as RuleListQuery, ...(scope ? { scope } : {}) })) : [], signature = keys.join(" ");
  const [reached, setReached] = useState({ signature, pages: 1 }), pages = reached.signature === signature ? reached.pages : 1;
  useWants(keys.map(key => ({ key, pages })));
  const oldest = query?.order === "oldest", at = ({ rule }: PanelLocatedRule) => query?.order === "left" ? rule.removed?.at ?? rule.changedAt : rule.createdAt;
  const lists = keys.map(key => rowsOf<PanelLocatedRule>(rules.lists, key)), open = lists.filter(rows => !rows.read || rows.more);
  const failed = keys.filter(key => rules.failed.has(key));
  const reachedTo = open.map(rows => rows.items.length ? at(rows.items.at(-1)!) : null);
  const seen = (entry: PanelLocatedRule) => reachedTo.every(edge => edge !== null && (oldest ? at(entry) <= edge : at(entry) >= edge));
  const held = keys.map(key => rules.lists.get(key));
  return {
    items: lists.flatMap(rows => rows.items).filter(seen), done: open.length === 0, failed, at,
    order: (a: PanelLocatedRule, b: PanelLocatedRule) => (at(a).localeCompare(at(b)) || a.rule.id.localeCompare(b.rule.id)) * (oldest ? 1 : -1),
    /** How many match a search, and whether every rule was looked at. */
    matches: held.reduce((sum, list) => sum + (list?.matches ?? 0), 0), counted: held.every(list => list?.complete),
    end: open.length === 0 && !failed.length ? null : <RowsEnd pages={lists.reduce((sum, rows) => sum + rows.pages, 0)} failed={failed.length ? words.t(query?.list === "removed" ? "roleMemory.failed.left" : "rulesWindow.failed.list") : null}
      onSeen={lists.every(rows => rows.read) ? () => setReached({ signature, pages: pages + 1 }) : undefined} onRetry={() => failed.forEach(rules.retry)} />,
  };
}

/** One rule in a list. A press opens it where it stands. */
function RuleLine({ entry, query, leveled: named, open, onPress }: { entry: PanelLocatedRule; query?: string; /** Whose rule it is, where its place does not say so. */ leveled: boolean; open: boolean; onPress: () => void }) {
  const { words, phone } = useScreen(), row = useRef<HTMLElement>(null), level = levelOf(entry.scope);
  /* An opened rule is shown whole, or from its first line when it is taller than the list. */
  useEffect(() => {
    const list = row.current?.closest("[data-rules-scroller]");
    if (open && row.current && list) row.current.scrollIntoView({ block: phone || row.current.offsetHeight > list.clientHeight - 40 ? "start" : "nearest" });
  }, [open, phone]);
  return <article ref={row} data-learned-rule={entry.rule.id} data-open={open ? "" : undefined} className="rw-rule">
    <button type="button" aria-expanded={open} onClick={onPress} className={`rw-press ${FOCUS}`}>
      {named ? <Face who={level.reader} size={18} /> : null}
      <span className="rw-text"><span lang="en"><Found query={query}>{entry.rule.rule}</Found></span></span>
      <RowState entry={entry} open={open} {...(named ? { level: words.forWhom(level) } : {})} />
    </button>
    {open ? <OpenedRule entry={entry} placed={!named} /> : null}
  </article>;
}

/** The rows of a list with at most one of them open. */
function useLines(query?: string) {
  const { removed, forget } = useScreen(), [open, setOpen] = useState<string | null>(null);
  return { open, line: (entry: PanelLocatedRule, named: boolean) => entry.rule.id === removed?.rule.id ? <UndoRow key={entry.rule.id} entry={entry} />
    : <RuleLine key={entry.rule.id} entry={entry} query={query} leveled={named} open={open === entry.rule.id} onPress={() => { forget(); setOpen(open === entry.rule.id ? null : entry.rule.id); }} /> };
}

/** Rules in order of time, a month at a time. */
function Months({ entries, at, whole, line }: { entries: PanelLocatedRule[]; at: (entry: PanelLocatedRule) => string; whole: boolean; line: (entry: PanelLocatedRule, named: boolean) => ReactNode }) {
  const { words, removed } = useScreen(), months = [...new Set(entries.map(entry => monthKey(at(entry))))];
  return months.map((month, index) => {
    const own = entries.filter(entry => monthKey(at(entry)) === month);
    return <section key={month} className="rw-block">
      <div className="rw-margin"><h3>{words.month(at(own[0]!))}</h3>{whole || index < months.length - 1 ? <p>{words.t("rulesWindow.count", { count: own.filter(entry => entry.rule.id !== removed?.rule.id).length })}</p> : null}</div>
      <div className="rw-rules">{own.map(entry => line(entry, true))}</div>
    </section>;
  });
}

/** A rule that left, in a list. A press opens its page, which can put it back. */
function LeftLine({ entry: { rule, scope }, at, query }: { entry: PanelLocatedRule; at: string; query?: string }) {
  const { words, go } = useScreen();
  return <article data-left-rule={rule.id} className="rw-rule"><button type="button" onClick={() => go({ at: "rule", id: rule.id })} className={`rw-press ${FOCUS}`}>
    <Face who={levelOf(scope).reader} size={18} />
    <span className="rw-text"><span lang="en"><Found query={query}>{rule.rule}</Found></span></span>
    <span className="rw-meta"><span className="rw-age">{words.t("rulesWindow.removed.on", { when: words.when(at) })}</span><span>{words.sentence(words.reason(rule))}</span></span>
  </button></article>;
}

/** Rules under their role, a level at a time. */
function ByRole({ levels, screen, children }: { levels: Leveled[]; screen: RulesScreen; children: (reader: Leveled, reach: Reach) => ReactNode }) {
  return levels.map(held => {
    const blocks = REACHES.map(reach => children(held, reach));
    return blocks.some(Boolean) ? <section key={held.reader} data-rules-reader={held.reader} className="rw-reader">
      <h3><Face who={held.reader} size={screen.phone ? 20 : 24} />{screen.words.readerName(held.reader)}</h3>
      {blocks}
    </section> : null;
  });
}

/** Says when a level comes into view: until then its rules are not asked for. */
function Seen({ scope, onSeen, children }: { scope: string; onSeen: (scope: string) => void; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null), seen = useRef(onSeen);
  useEffect(() => { seen.current = onSeen; });
  useEffect(() => {
    const watch = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) { seen.current(scope); watch.disconnect(); } }, { root: box.current!.closest("[data-rules-scroller]"), rootMargin: "160px" });
    watch.observe(box.current!);
    return () => watch.disconnect();
  }, [scope]);
  return <div ref={box} className="rw-block" data-rules-level={scope}>{children}</div>;
}

/** The window's first screen: the rules in use, by role. */
export function RuleList({ profile, onProfile }: { profile: LocalProfileState; onProfile: () => void }) {
  const screen = useScreen(), { words, rules, reading, since, phone, removed, go, forget } = screen, { t } = words, { numbers, scopes } = reading;
  const [typed, setTyped] = useState(""), query = useSettled(typed.trim());
  const [whose, setWhose] = useState<Reader | null>(null), [only, setOnly] = useState<State | null>(null), [order, setOrder] = useState<Order>("role");
  const [whole, setWhole] = useState<string | null>(null), [seen, setSeen] = useState<ReadonlySet<string>>(new Set()), [depths, setDepths] = useState<Readonly<Record<string, number>>>({});
  const { open, line } = useLines(query);
  const readers = leveled(scopes), chosen = readers.find(held => held.reader === whose);
  const total = scopes.reduce((sum, scope) => sum + scope.activeCount, 0);
  /* A project that never had a rule has nothing to search, narrow or order. */
  const bare = !total && !removed && !numbers?.removedInAll;
  const flat = query ? order === "role" ? "oldest" : order : order === "role" ? null : order;
  const targets = chosen ? REACHES.flatMap(reach => reach !== "install" && chosen.scopes[reach] ? [chosen.scopes[reach].scope] : []) : [undefined];

  /* By role: each level that is in view. The first page of most levels is all of it; only a longer one needs what stands out in it read apart.
     Narrowed to a state, a level that has none of it is neither drawn nor read, and a longer one is read as far as it was scrolled. */
  const standing = (scope: PanelScope, which: State) => rulesKey({ list: "active", order: "newest", only: which, scope: scope.scope });
  const listOf = (scope: PanelScope) => only ? standing(scope, only) : scope.kind === "swarm" ? readKey("active", scope.scope) : rulesKey({ list: "active", order: "newest", scope: scope.scope });
  const sizeOf = (scope: PanelScope) => only ? scope.week[COUNTED[only]] : scope.activeCount;
  const isWhole = (scope: PanelScope) => whole === scope.scope || !!chosen;
  const shownLevels = (chosen ? [chosen] : readers).flatMap(held => REACHES.flatMap(reach => held.scopes[reach] ?? [])).filter(scope => sizeOf(scope) > 0)
    /* The first level is in view when the list opens, so it is not waited for. */
    .filter((scope, index) => index === 0 || seen.has(scope.scope));
  const all = (key: string) => rowsOf<PanelLocatedRule>(rules.lists, key);
  const apart = (scope: PanelScope) => only || scope.kind === "swarm" || !all(listOf(scope)).more ? [] : (["marked", "reworded"] as const).filter(which => scope.week[COUNTED[which]]).map(which => standing(scope, which));
  /* A level is drawn once no row of it can move any more. */
  const drawable = (scope: PanelScope) => { const own = all(listOf(scope)); return own.read && apart(scope).every(key => rules.lists.has(key) || rules.failed.has(key)); };
  useWants(flat ? [] : [
    ...shownLevels.flatMap((scope): RuleWant[] => [{ key: listOf(scope), pages: only ? depths[listOf(scope)] ?? 1 : isWhole(scope) ? Infinity : 1 }, ...apart(scope).map(key => ({ key, pages: 1 }))]),
    ...shownLevels.filter(scope => !only && couldBeFull(scope) && drawable(scope)).map((scope): RuleWant => ({ key: readKey("active", scope.scope), pages: 1 })),
  ]);
  const dated = useDated(flat ? { list: "active", order: flat, ...(only ? { only } : {}), ...(query ? { search: query } : {}), scopes: targets } : null);
  const left = useDated(query ? { list: "removed", order: "left", search: query, scopes: targets } : null);

  const news = byNews(since);
  const rowsIn = (scope: PanelScope): PanelLocatedRule[] => {
    if (scope.kind === "swarm") return rowsOf<PanelLocatedRule["rule"]>(rules.lists, listOf(scope)).items.map(rule => ({ scope: scope.scope, rule }));
    const own = all(listOf(scope)), found = new Map([...own.items, ...apart(scope).flatMap(key => all(key).items)].map(entry => [entry.rule.id, entry]));
    /* A narrowed level of many pages keeps the order it is read in, so no row moves as the next page comes. */
    const read = only && (own.more || own.pages > 1), byAge = (a: PanelLocatedRule, b: PanelLocatedRule) => b.rule.createdAt.localeCompare(a.rule.createdAt) || b.rule.id.localeCompare(a.rule.id);
    return withRemoved([...found.values()].filter(entry => inState(entry, only, since)), removed, entry => entry.scope === scope.scope && inState(entry, only, since)).sort(read ? byAge : news.order);
  };
  const size = (scope: PanelScope) => {
    const chars = rules.lists.get(readKey("active", scope.scope))?.chars ?? 0;
    return chars >= scope.bound * NEAR_BOUND ? <p data-rules-size="">{t("rulesWindow.size", { percent: Math.round(chars / scope.bound * 100) })}</p> : null;
  };
  const level = (held: Leveled, reach: Reach): ReactNode => {
    const scope = held.scopes[reach], name = words.sentence(words.reachName(reach));
    if (!scope || sizeOf(scope) === 0 && removed?.scope !== scope.scope) return only || reach === "install" ? null
      : <div key={reach} className="rw-block"><div className="rw-margin"><p>{name}</p></div><p className="rw-none">{t("rulesWindow.level.none")}</p></div>;
    const rows = rowsIn(scope), own = all(listOf(scope)), full = isWhole(scope), failed = rules.failed.has(listOf(scope));
    if (only && !rows.length && !sizeOf(scope)) return null;
    const foldable = !only && !chosen && scope.activeCount > FIRST[reach];
    const shown = only || full ? rows : rows.filter((entry, index) => index < FIRST[reach] || entry.rule.id === open || entry.rule.id === removed?.rule.id);
    const label = <>{name} <b data-rules-count="">{sizeOf(scope)}</b></>;
    const plain = rows.filter(entry => !news.weight(entry.rule)), months = [...new Set([...plain].sort((a, b) => b.rule.createdAt.localeCompare(a.rule.createdAt)).map(entry => monthKey(entry.rule.createdAt)))];
    return <Seen key={scope.scope} scope={scope.scope} onSeen={at => setSeen(before => before.has(at) ? before : new Set([...before, at]))}>
      <div className="rw-margin">{foldable ? <button type="button" data-rules-whole={scope.scope} aria-expanded={whole === scope.scope} onClick={() => setWhole(whole === scope.scope ? null : scope.scope)} className={FOCUS}><span>{label}</span><ChevronDown aria-hidden /></button> : <p>{label}</p>}
        {size(scope)}{reach === "install" ? <p className="rw-shipped">{t("rulesWindow.public")}</p> : null}</div>
      <div className="rw-rules">
        {!only && full && rows.length > IN_PARTS ? <>{rows.filter(entry => news.weight(entry.rule)).map(entry => line(entry, false))}
          {months.map(month => { const part = plain.filter(entry => monthKey(entry.rule.createdAt) === month); return <section key={month} data-rules-month=""><h4>{words.sinceMonth(part[0]!.rule.createdAt, screen.acting)}</h4>{part.map(entry => line(entry, false))}</section>; })}</>
          : drawable(scope) ? shown.map(entry => line(entry, false)) : null}
        {failed ? <ReadFailed text={t("roleMemory.failed.level")} onRetry={() => rules.retry(listOf(scope))} />
          : !drawable(scope) ? <p role="status" data-rules-wait="" className="rw-wait" aria-label={t("roleMemory.reading")}>{Array.from({ length: Math.min(sizeOf(scope), FIRST[reach]) }, (_, index) => <span key={index} />)}</p>
          : only && own.more ? <RowsEnd pages={own.pages} onSeen={() => setDepths(before => ({ ...before, [listOf(scope)]: own.pages + 1 }))} />
          : full && own.more ? <RowsEnd pages={own.pages} /> : null}
      </div>
    </Seen>;
  };

  const chip = (which: State, count: number, key: "new" | "reworded" | "marked") => count || only === which ? <button key={which} type="button" data-rules-state={which} aria-pressed={only === which} onClick={() => { forget(); setOnly(only === which ? null : which); }} className={`rw-state ${FOCUS}`}>
    <span><Status tone={which === "marked" ? "doubt" : which}>{t(`rulesWindow.chip.${key}`, { count })}</Status></span></button> : null;
  const find = <SearchField value={typed} onChange={value => { forget(); setTyped(value); }} label={t("rulesWindow.search")} />;
  const about = <LinkLine id="about" onOpen={() => go({ at: "about" })}>{t("rulesWindow.link.about")}</LinkLine>;
  const foot = <nav className="rw-foot" aria-label={t("rulesWindow.more")}>
    <LinkLine id="feed" value={numbers?.removedInAll || undefined} onOpen={() => go({ at: "feed", kind: "all" })}>{t("rulesWindow.link.feed")}</LinkLine>
    {phone && !bare ? null : about}
    <ProfileEntry profile={profile} onOpen={onProfile} />
  </nav>;
  const orders: (readonly [Order, string])[] = [...(query ? [] : [["role", t("rulesWindow.order.role")] as const]), ["oldest", t("rulesWindow.order.oldest")], ["newest", t("rulesWindow.order.newest")]];

  /* For one role its own changes are counted. What was removed is told for the whole project, on a page that names no role, so it is offered only beside the whole list. */
  const own = (which: keyof LevelNumbers, held: Leveled | null | undefined = chosen) => !numbers ? 0 : !held ? numbers[which] : REACHES.reduce((sum, reach) => sum + (held.scopes[reach]?.week[which] ?? 0), 0);
  /* A state the next role has none of is let go, so choosing a role never opens an empty list. */
  const choose = (value: Reader | null) => { forget(); setWhose(value); if (only && !own(COUNTED[only], readers.find(held => held.reader === value) ?? null)) setOnly(null); };
  const week = numbers ? [chip("new", own("added"), "new"), chip("reworded", own("reworded"), "reworded"), numbers.removed && !chosen ? <button key="removed" type="button" data-rules-week-removed="" onClick={() => go({ at: "feed", kind: "removed" })} className={`rw-state ${FOCUS}`}><span>{t("rulesWindow.chip.removed", { count: numbers.removed })}<ChevronRight aria-hidden /></span></button> : null].filter(Boolean) : [];

  const body = () => {
    if (flat) {
      const items = withRemoved(dated.items, removed, entry => (!chosen || levelOf(entry.scope).reader === whose) && inState(entry, only, since) && (!query || mentions(entry, query))).sort(dated.order);
      const gone = left.items.filter(entry => entry.rule.id !== removed?.rule.id).sort(left.order), quiet = !!query && dated.done && left.done && !items.length && !gone.length;
      const found = (rows: typeof dated) => `${rows.matches}${rows.counted ? "" : "+"}`;
      return <>
        {query ? <p role="status" className="rw-found" data-rules-found="">{quiet ? t("rulesWindow.found.none", { query }) : dated.items.length || dated.done ? t("rulesWindow.found", { inUse: found(dated), removed: found(left) }) : t("roleMemory.reading")}</p> : null}
        <Months entries={items} at={entry => entry.rule.createdAt} whole={dated.done} line={line} />
        {!query && dated.done && !items.length ? <p className="rw-empty">{t(total ? "rulesWindow.nothing" : "rulesWindow.empty")}</p> : null}
        {dated.end}
        {query && (gone.length || left.end && dated.done) ? <section className="rw-block" data-rules-removed="">
          <div className="rw-margin"><h3>{t("rulesWindow.removed.before")}</h3></div>
          <div className="rw-rules">{gone.map(entry => <LeftLine key={entry.rule.id} entry={entry} at={left.at(entry)} query={query} />)}{dated.done ? left.end : null}</div>
        </section> : null}
      </>;
    }
    if (!total && !removed) return <p className="rw-empty" data-rules-empty="">{t("rulesWindow.empty")}</p>;
    const levels = (chosen ? [chosen] : readers).filter(held => held.reader === EVERYONE || held === chosen || holds(held) || REACHES.some(reach => held.scopes[reach]?.scope === removed?.scope));
    return <>
      <ByRole levels={levels} screen={screen}>{level}</ByRole>
      {only && !own(COUNTED[only]) && !(removed && inState(removed, only, since)) ? <p className="rw-empty">{t("rulesWindow.nothing")}</p> : null}
      {chosen && whose !== EVERYONE && !only ? <div className="rw-block"><div className="rw-margin" /><div className="rw-also"><LinkLine id="also-everyone" onOpen={() => setWhose(EVERYONE)} value={readers[0]!.counts.here + readers[0]!.counts.everywhere}>{t("rulesWindow.also", { role: words.readerName(whose!) })}</LinkLine></div></div> : null}
    </>;
  };

  return <Page name="rules" start={`${query}|${whose}|${only}|${order}`}>
    {phone && !bare ? <div className="rw-pinned">{find}</div> : null}
    {bare ? null : <div className="rw-bar">
      {phone ? null : find}
      <WhoseChoice readers={readers.filter(held => held.reader === EVERYONE || holds(held))} value={whose} onChange={choose} />
      <Choice<Order> id="order" label={t("rulesWindow.order")} value={flat ?? "role"} onChange={value => { forget(); setOrder(value); }} options={orders} />
      {week.length || own("marked") || only || phone ? <div className="rw-states">{week.length ? <div data-rules-week=""><span>{t("rulesWindow.week")}</span>{week}</div> : null}
        {numbers ? chip("marked", own("marked"), "marked") : null}{phone ? about : null}</div> : null}
    </div>}
    <Scroller name="rules" className="rw-list" start={`${query}|${whose}|${only}|${order}`}>
      {body()}
      {phone ? foot : null}
    </Scroller>
    {phone ? null : foot}
  </Page>;
}

/** Every rule that left, the latest first, also those that left before the feed began to keep what happened. */
export function RemovedPage({ to, onBack }: { to: string; onBack: () => void }) {
  const { words: { t }, reading } = useScreen(), left = useDated({ list: "removed", order: "left", scopes: [undefined] }), count = reading.numbers?.removedInAll ?? 0;
  return <Page name="removed"><Scroller name="removed" className="rw-list rw-fill">
    <div className="rw-topic"><Back to={to} onBack={onBack} /><h3>{count ? t("rulesWindow.feed.goneInAll", { count }) : t("rulesWindow.feed.noneGone")}</h3></div>
    <Months entries={left.items.sort(left.order)} at={left.at} whole={left.done} line={entry => <LeftLine key={entry.rule.id} entry={entry} at={left.at(entry)} />} />
    {left.end}
  </Scroller></Page>;
}

/** The rules behind one topic of the description, under their roles. */
export function TopicPage({ topic, to, onBack }: { topic: Extract<RulesPage, { at: "topic" }>; to: string; onBack: () => void }) {
  const screen = useScreen(), { words, rules, reading, since, removed } = screen, { t } = words, { line } = useLines(), news = byNews(since);
  const keys = Array.from({ length: Math.ceil(topic.ids.length / RULES_PER_LOOKUP) }, (_, page) => readKey("rule", topic.ids.slice(page * RULES_PER_LOOKUP, (page + 1) * RULES_PER_LOOKUP).join(",")));
  useWants(keys.map(key => ({ key, pages: 1 })));
  const found = keys.flatMap(key => rowsOf<PanelLocatedRule>(rules.lists, key).items).filter(entry => entry.rule.state === "active");
  const items = withRemoved(found, removed, entry => topic.ids.includes(entry.rule.id)).sort(news.order), failed = keys.filter(key => rules.failed.has(key)), whole = keys.every(key => rules.lists.has(key));
  return <Page name="topic"><Scroller name="topic" className="rw-list rw-fill">
    <div className="rw-topic"><Back to={to} onBack={onBack} /><h3>{topic.title}{whole ? <> <span data-rules-count="">{found.length}</span></> : null}</h3>{topic.text ? <p className="rw-prose">{topic.text}</p> : null}</div>
    <ByRole levels={leveled(reading.scopes)} screen={screen}>{(held, reach) => {
      const own = items.filter(entry => entry.scope === held.scopes[reach]?.scope);
      return own.length ? <div key={reach} className="rw-block"><div className="rw-margin"><p>{words.sentence(words.reachName(reach))} <b>{own.filter(entry => entry.rule.id !== removed?.rule.id).length}</b></p></div><div className="rw-rules">{own.map(entry => line(entry, false))}</div></div> : null;
    }}</ByRole>
    {failed.length ? <ReadFailed text={t("roleMemory.failed.topic")} onRetry={() => failed.forEach(rules.retry)} /> : whole ? items.length ? null : <p className="rw-empty">{t("rulesWindow.nothing")}</p> : <RowsEnd pages={0} />}
  </Scroller></Page>;
}
