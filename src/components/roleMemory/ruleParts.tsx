"use client";

import { ChevronDown, ChevronLeft, ChevronRight, Cog, Search, User, Users, X } from "lucide-react";
import { createContext, Fragment, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { RoleAvatar, roleAvatarKey } from "@/components/brand/RoleAvatar";
import { SCROLL_FADE } from "@/components/scrollFade";
import { BUTTON, FOCUS } from "@/components/settings/settingsRows";
import { Select } from "@/components/ui/Select";
import type { PanelLocatedRule, PanelRule, PanelVersion } from "@/lib/memory/rolePanel";
import { useRuleWants, type RulesReading, type RuleWant, type useProjectRules } from "./projectRules";
import { EVERYONE, wordDiff, type Reach, type Reader, type RuleWords, type Tone, type Who } from "./ruleWords";

/* The pieces that every page of the learned rules window is made of. */

/** What the memory profile does with the rules, once there is one: the rules it leaves out, and the two presses that change that. */
export interface RuleSync { excluded: ReadonlySet<string>; busy: boolean; onStop: (id: string) => void; onAgain: (id: string) => void }

export type RulesPage = { at: "rules" } | { at: "feed"; kind: FeedKind } | { at: "removed" } | { at: "rule"; id: string } | { at: "about" } | { at: "topic"; title: string; text?: string; ids: string[] };
export type FeedKind = "all" | "added" | "reworded" | "removed";

export interface RulesScreen {
  words: RuleWords; phone: boolean;
  rules: ReturnType<typeof useProjectRules>;
  reading: RulesReading;
  /** False while the rules are paused or switched off: they stay readable and no agent receives them. */
  acting: boolean;
  /** Where the week begins that "new" and "reworded" are counted over. */
  since: string;
  /** The rule just removed; its row offers the way back until the next press. */
  removed: PanelLocatedRule | null;
  forget: () => void;
  remove: (entry: PanelLocatedRule) => void;
  restore: (entry: PanelLocatedRule) => void;
  revert: (version: PanelVersion, entry: PanelLocatedRule) => void;
  sync?: RuleSync;
  go: (page: RulesPage) => void;
  /** Said above every page: the rules are idle, or something could not be read or saved. */
  banner: ReactNode;
}
export const RulesScreenContext = createContext<RulesScreen | null>(null);
export const useScreen = () => useContext(RulesScreenContext)!;

/** Whether this page is the one on top. A page under another keeps its place and reads nothing. */
export const PageShown = createContext(true);
export function useWants(wants: readonly RuleWant[]) {
  useRuleWants(useScreen().rules.store, useContext(PageShown) ? wants : []);
}

/** A role in its costume. Every role together is a group; the person who reads is a person. */
export function Face({ who, size = 20 }: { who: Reader | Who; size?: number }) {
  const Sign = who === EVERYONE ? Users : who === "you" ? User : who === "server" ? Cog : null;
  if (!Sign) return <RoleAvatar role={roleAvatarKey(who)} size={size} />;
  const drawn = Math.round(size * (who === "you" ? 0.62 : 0.75));
  return <span className="rw-face" data-you={who === "you" ? "" : undefined} style={{ width: size, height: size }}><Sign aria-hidden style={{ width: drawn, height: drawn }} /></span>;
}

export function Status({ tone, children }: { tone: Tone; children: ReactNode }) {
  return <span className="rw-status"><i aria-hidden className="rw-dot" data-tone={tone} />{children}</span>;
}

/** What a row says beside a rule's text. `level` names whose rule it is, where the place it stands in does not. An opened rule tells its doubt itself. */
export function RowState({ entry, level, open }: { entry: PanelLocatedRule; level?: string; open: boolean }) {
  const { words, since, acting, sync } = useScreen(), doubtful = !!entry.rule.mark, off = sync?.excluded.has(entry.rule.id);
  const { tone, words: state, more } = words.state(entry.rule, since, acting), told = open && doubtful;
  if (told && !level && !off) return null;
  return <span className="rw-meta" data-rule-state={tone ?? "age"}>
    {told ? null : tone ? <Status tone={tone}>{state}</Status> : <span className="rw-age">{state}</span>}
    {more && !told && (doubtful || !level) ? <span>{more}</span> : null}
    {level ? <span>{level}</span> : null}
    {off ? <span data-rule-sync="off">{words.t("profilePage.excluded.mark")}</span> : null}
  </span>;
}

/** A rule's text with the words that were searched for marked. */
export function Found({ children, query }: { children: string; query?: string }) {
  const sought = query?.split(/\s+/u).filter(Boolean).map(word => word.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
  if (!sought?.length) return <>{children}</>;
  return <>{children.split(new RegExp(`(${sought.join("|")})`, "giu")).map((part, index) => index % 2 ? <mark key={index}>{part}</mark> : <Fragment key={index}>{part}</Fragment>)}</>;
}

export function Diff({ before, next }: { before: string; next: string }) {
  const parts = useMemo(() => wordDiff(before, next), [before, next]);
  /* The spaces around a change stay outside its marks, and words that replace others stand one space after them. */
  return <>{parts.map(({ kind, words }, index) => {
    if (kind === "same") return <Fragment key={index}>{words}</Fragment>;
    const [, lead, body, tail] = /^(\s*)([\s\S]*?)(\s*)$/u.exec(words)!;
    const following = parts[index + 1];
    const gap = kind === "out" && following?.kind === "in" ? /^[\s.,;:]/u.test(following.words) ? "" : " " : tail;
    return <Fragment key={index}>{lead}{kind === "in" ? <ins>{body}</ins> : <del>{body}</del>}{gap}</Fragment>;
  })}</>;
}

/** Inside the phone's one scroller, where a list of its own would be a second one. */
const Scrolled = createContext(false);

/** One scroller of a page. It keeps its place while another page stands over it, and starts at its top when `start` changes. */
export function Scroller({ children, className = "", name, start = "" }: { children: ReactNode; className?: string; name: string; start?: string }) {
  const box = useRef<HTMLDivElement>(null), top = useRef(0), began = useRef(start);
  const shown = useContext(PageShown), inside = useContext(Scrolled);
  /* What stands above the rows: the header, or the search once it is held there. The line under it says that rows go on beneath. */
  const [line, setLine] = useState<"head" | "pinned">();
  useLayoutEffect(() => {
    if (!shown || !box.current) return;
    if (began.current !== start) { began.current = start; top.current = 0; }
    box.current.scrollTop = top.current;
  }, [shown, start]);
  if (inside) return <div data-rules-part={name} className={className}>{children}</div>;
  const follow = () => {
    const at = box.current!;
    if (!shown) return;
    top.current = at.scrollTop;
    const pinned = at.querySelector(":scope > .rw-pinned");
    setLine(at.scrollTop <= 0 ? undefined : pinned && pinned.getBoundingClientRect().top <= at.getBoundingClientRect().top + 0.5 ? "pinned" : "head");
  };
  return <div ref={box} data-rules-scroller={name} data-line={line} onScroll={follow} className={`rw-scroller ${SCROLL_FADE} ${className}`}>{children}</div>;
}

/** A page of the window. On the phone everything under the header is one scroller; on the desktop its parts scroll by themselves. */
export function Page({ name, start, children }: { name: string; start?: string; children: ReactNode }) {
  const { phone, banner } = useScreen();
  return phone ? <Scroller name={name} start={start} className="rw-page"><Scrolled value>{banner}{children}</Scrolled></Scroller>
    : <div data-rules-page={name} className="rw-sheet">{banner}{children}</div>;
}

export function SearchField({ value, onChange, label }: { value: string; onChange: (value: string) => void; label: string }) {
  const { words: { t } } = useScreen();
  return <label className="rw-search">
    <Search aria-hidden />
    <input type="text" data-rules-search="" value={value} maxLength={200} placeholder={label} aria-label={label} onChange={event => onChange(event.target.value)} />
    {value ? <button type="button" aria-label={t("rulesWindow.search.clear")} onClick={() => onChange("")} className={FOCUS}><X aria-hidden /></button> : null}
  </label>;
}

/** The product's select with the arrow that every other choice of the window has. */
export function Choice<T extends string>({ id, label, value, options, onChange }: { id: "order" | "kind"; label: string; value: T; options: readonly (readonly [T, string])[]; onChange: (value: T) => void }) {
  return <span className="rw-choice"><Select roomy {...{ [`data-rules-${id}`]: "" }} aria-label={label} value={value} onChange={event => onChange(event.target.value as T)}>
    {options.map(([key, words]) => <option key={key} value={key}>{words}</option>)}
  </Select><ChevronDown aria-hidden /></span>;
}

/** Whose rules are shown: every role, and beside each how many rules it has here and in every project. */
export function WhoseChoice({ readers, value, onChange }: { readers: readonly { reader: Reader; counts: Record<Reach, number> }[]; value: Reader | null; onChange: (value: Reader | null) => void }) {
  const { phone, words: { t, readerName, reachName, sentence } } = useScreen();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null), list = useRef<HTMLDivElement>(null);
  /* On the phone the roles take the height that the window has left above its lower fade, and where it is not enough the list says that it goes on. */
  const follow = () => { const at = list.current; if (at) at.toggleAttribute("data-more", at.scrollHeight - at.clientHeight - at.scrollTop > 1); };
  useLayoutEffect(() => {
    if (!open || !list.current) return;
    const fit = () => {
      const at = list.current!, menu = at.parentElement!, frame = menu.closest("[data-rules-window]");
      if (phone && frame) at.style.maxHeight = `${Math.max(154, frame.getBoundingClientRect().bottom - 28 - menu.getBoundingClientRect().top - (menu.offsetHeight - at.offsetHeight))}px`;
      follow();
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [open, phone]);
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    const key = (event: KeyboardEvent) => {
      const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
      if (event.key !== "Escape" && !step) return;
      event.stopPropagation(); event.preventDefault();
      const rows = [...root.current?.querySelectorAll<HTMLElement>("[role=menuitemradio]") ?? []], at = rows.indexOf(document.activeElement as HTMLElement);
      if (step) rows[(at < 0 ? step < 0 ? rows.length - 1 : 0 : at + step + rows.length) % rows.length]?.focus();
      else { setOpen(false); root.current?.querySelector("button")?.focus(); }
    };
    window.addEventListener("pointerdown", away); window.addEventListener("keydown", key, true);
    return () => { window.removeEventListener("pointerdown", away); window.removeEventListener("keydown", key, true); };
  }, [open]);
  const pick = (next: Reader | null) => { onChange(next); setOpen(false); root.current?.querySelector("button")?.focus(); };
  const chosen = value === null ? t("rulesWindow.whose.any") : value === EVERYONE ? readerName(value) : t("rulesWindow.whose.one", { role: readerName(value) });
  return <div ref={root} className="rw-whose">
    <button type="button" data-rules-whose={value ?? ""} aria-label={chosen} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)} className={`rw-select ${FOCUS}`}>
      {value ? <Face who={value} size={16} /> : null}{/* The phone has room for the name beside its face. */}<span>{phone && value ? readerName(value) : chosen}</span><ChevronDown aria-hidden />
    </button>
    {open ? <div role="menu" data-rules-whose-menu="" className="rw-menu">
      <p aria-hidden><span /><span>{reachName("here")}</span><span>{reachName("everywhere")}</span></p>
      <div ref={list} onScroll={follow} className="rw-menu-list">{readers.map(({ reader, counts }) => <button key={reader} type="button" role="menuitemradio" data-rules-reader-choice={reader} aria-checked={value === reader} onClick={() => pick(reader)}>
        <Face who={reader} size={18} /><span>{readerName(reader)}</span>
        {(["here", "everywhere"] as const).map(reach => <span key={reach} className="rw-amount" data-none={counts[reach] ? undefined : ""}>{counts[reach] || t("rulesWindow.none")}</span>)}
      </button>)}</div>
      <button type="button" role="menuitemradio" data-rules-reader-choice="" aria-checked={value === null} onClick={() => pick(null)} className="rw-menu-all"><span /><span>{sentence(t("rulesWindow.whose.all"))}</span></button>
    </div> : null}
  </div>;
}

/** The way back to the page this one was opened from. */
export function Back({ to, onBack }: { to: string; onBack: () => void }) {
  return <button type="button" data-rules-back="" onClick={onBack} className={`rw-back ${FOCUS}`}><ChevronLeft aria-hidden /><span>{to}</span></button>;
}

export function LinkLine({ children, value, onOpen, id, ...data }: { children: ReactNode; value?: ReactNode; onOpen: () => void; id: string; [data: `data-${string}`]: string | undefined }) {
  return <button type="button" data-rules-link={id} {...data} onClick={onOpen} className={`rw-link ${FOCUS}`}><span>{children}</span>{value !== undefined && value !== null ? <span className="rw-value">{value}</span> : null}<ChevronRight aria-hidden /></button>;
}

/** The row a removed rule leaves behind, in its own place. */
export function UndoRow({ entry }: { entry: PanelLocatedRule }) {
  const { words: { t }, restore } = useScreen();
  return <div className="rw-undo" data-rules-undo={entry.rule.id} role="status">
    <p><b>{t("rulesWindow.removed.now")}</b> <span lang="en">{entry.rule.rule}</span></p>
    <button type="button" data-rules-undo-button="" className={BUTTON} onClick={() => restore(entry)}>{t("rulesWindow.undo")}</button>
  </div>;
}

/** A read that failed: what it was, and the way to ask again. */
export function ReadFailed({ text, onRetry, className = "" }: { text: string; onRetry: () => void; className?: string }) {
  const { t } = useScreen().words;
  return <p role="alert" data-rules-read-failed="" className={`rw-failed ${className}`}>
    <span>{text}</span><button type="button" data-rules-retry="" onClick={onRetry} className={FOCUS}>{t("memoryProfile.retry")}</button>
  </p>;
}

/** The end of a list that is read page by page: the next page is asked for when this line comes into view. */
export function RowsEnd({ pages, failed, onSeen, onRetry }: { pages: number; failed?: string | null; onSeen?: () => void; onRetry?: () => void }) {
  const { t } = useScreen().words, line = useRef<HTMLParagraphElement>(null), seen = useRef(onSeen);
  useEffect(() => { seen.current = onSeen; });
  const waits = !!onSeen;
  useEffect(() => {
    if (failed || !waits || !line.current) return;
    const watch = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) seen.current?.(); }, { rootMargin: "240px" });
    watch.observe(line.current);
    return () => watch.disconnect();
    /* A page that leaves this line in view asks for the one after it. */
  }, [failed, waits, pages]);
  return failed ? <ReadFailed text={failed} onRetry={onRetry!} /> : <p ref={line} role="status" data-rules-more="" className="rw-note rw-more-note">{t("roleMemory.reading")}</p>;
}

/** What stands out comes first, then the newest wording. */
export function byNews(since: string) {
  const fresh = (rule: PanelRule) => rule.createdAt >= since, worded = (rule: PanelRule) => rule.worded?.at ?? rule.createdAt;
  const weight = (rule: PanelRule) => (fresh(rule) ? 4 : 0) + (rule.mark ? 3 : 0) + (!fresh(rule) && worded(rule) >= since ? 2 : 0);
  return { weight, order: (a: PanelLocatedRule, b: PanelLocatedRule) => weight(b.rule) - weight(a.rule) || worded(b.rule).localeCompare(worded(a.rule)) || a.rule.id.localeCompare(b.rule.id) };
}
