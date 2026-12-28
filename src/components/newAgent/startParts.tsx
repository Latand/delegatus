"use client";

import { ChevronDown, FileText, Layers, PenLine, Plus, Wrench, X, type LucideIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { SettingSwitch } from "@/components/ProjectSettingRow";
import type { StartContext } from "@/lib/agent/startContext";
import { useLocale, type TFunction } from "@/lib/i18n";

import { READING_FOOT } from "./ReadingList";
import type { StartRulesReading } from "./useStartRules";

export const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";
/** For a row as wide as the list, which would cut a ring drawn outside it. */
const FOCUS_ROW = `${FOCUS} focus-visible:ring-inset`;
/** The spawn route's own bounds for a person's rules. */
const MOST_RULES = 10;
const LONGEST_RULE = 1000;
/** The rules shown before «more». */
const FIRST_RULES = 3;

/** What goes in, as the rows and the closed line both read it. */
export interface StartContents {
  context: StartContext;
  engine: string;
  /** A project is picked, so its repository's files can go in. */
  inRepository: boolean;
  /** The agent has started: the list says what it received. */
  started?: boolean;
}

interface Part {
  id: "tools" | "memory" | "role" | "repository" | "rule";
  icon: LucideIcon;
  label: string;
  note?: string;
  /** Goes in. What a clean start leaves out keeps its place, struck out. */
  on: boolean;
  /** Its learned rules can be read. */
  learned?: boolean;
  /** Which of the person's own rules it is. */
  index?: number;
}

const repositoryFiles = (t: TFunction, engine: string) => (engine === "claude" ? t("nav.start.repositoryClaude") : engine === "codex" ? "AGENTS.md" : undefined);

/** What the agent receives, in one order everywhere. */
function partsOf(t: TFunction, { context, engine, inRepository }: StartContents): Part[] {
  const { clean, repository, role, rules } = context;
  return [
    { id: "tools", icon: Wrench, label: t("nav.start.tools"), on: true },
    { id: "memory", icon: Layers, label: t("nav.start.memory"), on: !clean, learned: !clean },
    ...(clean && role ? [{ id: "role" as const, icon: Layers, label: t("nav.start.roleMemory"), on: true, learned: true }] : []),
    /* The home folder holds no repository, so there is nothing to switch. */
    ...(inRepository ? [{ id: "repository" as const, icon: FileText, label: t("nav.start.repository"), note: repositoryFiles(t, engine), on: !clean || repository }] : []),
    ...rules.map((rule, index) => ({ id: "rule" as const, icon: PenLine, label: rule, on: true, index })),
  ];
}

/** What goes in, as one sentence. The repository's part stands beside its switch and is left out here. */
function summary(t: TFunction, locale: string, contents: StartContents): string {
  const { clean, repository, role, rules } = contents.context;
  if (clean && !role && !rules.length && !(contents.inRepository && repository)) return t("nav.start.toolsOnly");
  const lower = (text: string) => text.charAt(0).toLocaleLowerCase(locale) + text.slice(1);
  return [
    t("nav.start.tools"),
    ...partsOf(t, contents).filter(({ id, on }) => on && id !== "tools" && id !== "rule" && !(clean && id === "repository")).map(({ label }) => lower(label)),
    ...(rules.length ? [t("nav.start.yourRules", { count: rules.length })] : []),
  ].join(", ");
}

const Glyph = ({ icon: Icon }: { icon: LucideIcon }) => <span className="grid w-3.5 shrink-0 place-items-center"><Icon className="h-3.5 w-3.5 text-secondary" aria-hidden /></span>;

/** The way into the learned rules. Before the start it says how many can go in, after it how many went. */
function ReadRules({ reading: { rules, retry }, open, phone, onToggle }: { reading: StartRulesReading; open: boolean; phone: boolean; onToggle: () => void }) {
  const { t } = useLocale();
  if (!rules) return null;
  if (rules.state === "reading") return <span role="status" aria-label={t("common.loading")} className="h-3 w-20 shrink-0 animate-pulse rounded-control bg-well motion-reduce:animate-none" />;
  const link = `shrink-0 rounded-control text-ui font-semibold text-accent hover:underline ${phone ? "min-h-11" : "min-h-7"} ${FOCUS}`;
  if (rules.state === "failed") return <button type="button" data-rules-retry="" onClick={retry} className={link}>{t("nav.start.rulesFailed")}</button>;
  const count = rules.rules.length;
  if (!count) return <span className="shrink-0 text-muted">{t("roleMemory.empty")}</span>;
  return (
    <button type="button" data-read-rules="" aria-expanded={open} onClick={onToggle} className={link}>
      {rules.exact ? t("roleMemory.total", { count }) : t("nav.start.upTo", { count })}
    </button>
  );
}

/** The first learned rules and how many more there are; pressed, the rest follow. */
function RuleList({ reading, phone }: { reading: StartRulesReading; phone: boolean }) {
  const { t } = useLocale();
  const [all, setAll] = useState(false);
  const list = useRef<HTMLUListElement>(null);
  /* Opened below the list's foot, the rules come up with their row at the top. */
  useLayoutEffect(() => {
    const block = list.current?.parentElement;
    const scroller = block?.closest<HTMLElement>("[data-reading-list]");
    if (!block || !scroller) return;
    if (block.offsetTop + block.offsetHeight > scroller.scrollTop + scroller.clientHeight - READING_FOOT) scroller.scrollTop = block.parentElement!.offsetTop;
  }, []);
  if (reading.rules?.state !== "read") return null;
  const { rules } = reading.rules;
  const more = all ? 0 : rules.length - FIRST_RULES;
  return (
    <div data-start-rules="" className="flex flex-col items-start pb-1.5 pl-[22px] text-ui leading-[18px] text-secondary">
      <ul ref={list} tabIndex={-1} className="flex list-disc flex-col gap-1 pl-4 outline-none">
        {(all ? rules : rules.slice(0, FIRST_RULES)).map(({ id, text }) => <li key={id} className="[overflow-wrap:anywhere]">{text ?? t("nav.start.ruleGone")}</li>)}
      </ul>
      {more > 0 ? (
        <button type="button" data-more-rules="" onClick={() => { setAll(true); list.current?.focus({ preventScroll: true }); }} className={`rounded-control pl-4 font-semibold text-accent hover:underline ${phone ? "min-h-11" : "min-h-7"} ${FOCUS}`}>
          {t("nav.start.more", { count: more })}
        </button>
      ) : null}
    </div>
  );
}

/** The repository's part and its switch: one row, the same in the closed form and in the open list. */
export function RepositoryRow({ contents, phone, disabled, onChange }: { contents: StartContents; phone: boolean; disabled?: boolean; onChange?: (next: Partial<StartContext>) => void }) {
  const { t } = useLocale();
  const { clean, repository } = contents.context;
  const files = repositoryFiles(t, contents.engine);
  return (
    <div data-part="repository" className={`flex items-center gap-2 text-ui ${phone ? "min-h-[52px]" : "min-h-10"}`}>
      <Glyph icon={FileText} />
      <span className={`flex min-w-0 flex-1 flex-col leading-4 ${!clean || repository ? "" : "text-secondary"}`}>
        {t("nav.start.repository")}
        {files ? <span className="text-label text-muted">{files}</span> : null}
      </span>
      {clean && onChange ? (
        <span className={phone ? "-mr-1.5" : ""}>
          <SettingSwitch enabled={repository} size={phone ? "sheet" : "row"} aria-label={t("nav.start.repository")} data-repository-switch="" disabled={disabled} onClick={() => onChange({ repository: !repository })} />
        </span>
      ) : null}
    </div>
  );
}

/** A rule of the person's own, added with Enter. The field grows with a long one, up to four lines. */
function AddRule({ phone, onAdd }: { phone: boolean; onAdd: (rule: string) => void }) {
  const { t } = useLocale();
  const [writing, setWriting] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const done = useRef(false);
  if (!writing) {
    return (
      <button ref={opener} type="button" data-add-rule="" onClick={() => { done.current = false; setWriting(true); }}
        className={`-mx-1.5 flex items-center gap-2 rounded-control px-1.5 text-ui font-semibold text-secondary hover:text-primary ${phone ? "min-h-11" : "min-h-8"} ${FOCUS_ROW}`}>
        <span className="grid w-3.5 shrink-0 place-items-center"><Plus className="h-3.5 w-3.5" aria-hidden /></span>
        {t("nav.start.addRule")}
      </button>
    );
  }
  /* Enter and Escape give the focus back to the button; a press elsewhere takes it where it went. */
  const finish = (value: string, back: boolean) => {
    if (done.current) return;
    done.current = true;
    const rule = value.replace(/\s+/g, " ").trim();
    if (rule) onAdd(rule);
    setWriting(false);
    if (back) window.setTimeout(() => opener.current?.focus({ preventScroll: true }), 0);
  };
  return (
    <span className="flex py-1">
      <textarea
        autoFocus
        rows={1}
        data-rule-field=""
        maxLength={LONGEST_RULE}
        aria-label={t("nav.start.ruleField")}
        placeholder={t("nav.start.ruleField")}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); finish(event.currentTarget.value, true); }
          if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); event.nativeEvent.stopImmediatePropagation(); finish("", true); }
        }}
        onBlur={(event) => finish(event.currentTarget.value, false)}
        className={`min-w-0 flex-1 resize-none rounded-control border border-accent bg-canvas px-2.5 text-ui outline-none [field-sizing:content] placeholder:text-muted ${phone ? "max-h-[104px] min-h-11 py-[11px] leading-5" : "max-h-[86px] min-h-8 py-[6px] leading-[18px]"}`}
      />
    </span>
  );
}

/** Every part of what goes in, one row each. `onChange` is absent once the
    agent has started, and the rows then name what it received. */
export function PartRows({ contents, reading, phone, withRepository = true, disabled = false, onChange, onFold }: {
  contents: StartContents;
  reading: StartRulesReading;
  phone: boolean;
  /** The repository's row stands somewhere else. */
  withRepository?: boolean;
  disabled?: boolean;
  onChange?: (next: Partial<StartContext>) => void;
  /** The first row closes the list. */
  onFold?: () => void;
}) {
  const { t } = useLocale();
  const [readOpen, setReadOpen] = useState(false);
  const { rules } = contents.context;
  const height = phone ? "min-h-11" : "min-h-8";
  const rows = partsOf(t, contents).filter((part) => (part.on || onChange) && (withRepository || part.id !== "repository"));
  const row = (part: Part): ReactNode => {
    if (part.id === "repository") return <RepositoryRow contents={contents} phone={phone} disabled={disabled} onChange={onChange} />;
    /* Opened, the line's own first word is the first row, so nothing is said twice. */
    if (part.id === "tools" && onFold) {
      return (
        <button type="button" autoFocus data-start-contents="" aria-expanded aria-label={t("nav.start.agentGets")} onClick={onFold} className={`-mx-1.5 flex items-center gap-2 rounded-control px-1.5 text-left text-ui ${height} ${FOCUS_ROW}`}>
          <Glyph icon={part.icon} />
          <span className="min-w-0 flex-1 leading-4">{part.label}</span>
          <ChevronDown className="h-3.5 w-3.5 shrink-0 rotate-180 text-muted" aria-hidden />
        </button>
      );
    }
    return (
      <>
        <div data-part={part.id} className={`flex items-center gap-2 text-ui ${height}`}>
          <span className={part.on ? "contents" : "opacity-60"}><Glyph icon={part.icon} /></span>
          {/* Struck through, so its colour is not the only sign; the words after it say the same to a screen reader. */}
          <span className="min-w-0 flex-1 py-1 leading-4 [overflow-wrap:anywhere]">
            {part.on ? part.label : <><s className="text-secondary decoration-1">{part.label}</s><span className="sr-only"> {t("nav.start.leftOut")}</span></>}
          </span>
          {part.learned ? <ReadRules reading={reading} open={readOpen} phone={phone} onToggle={() => setReadOpen(!readOpen)} /> : null}
          {part.id === "rule" && onChange ? (
            <button type="button" data-remove-rule="" disabled={disabled} aria-label={t("nav.start.removeRule", { rule: part.label })} title={t("nav.start.removeRule", { rule: part.label })}
              onClick={(event) => {
                /* The pressed row goes, so the focus goes on to «Add a rule». */
                const list = event.currentTarget.closest("[data-parts]");
                onChange({ rules: rules.filter((_, at) => at !== part.index) });
                window.setTimeout(() => list?.querySelector<HTMLElement>("[data-add-rule]")?.focus({ preventScroll: true }), 0);
              }}
              className={`grid shrink-0 place-items-center rounded-control text-muted hover:bg-raised hover:text-primary ${phone ? "-mr-3 h-11 w-11" : "-mr-1.5 h-7 w-7"} ${FOCUS}`}>
              <X className="h-3.5 w-3.5" aria-hidden />
            </button>
          ) : null}
        </div>
        {part.learned && readOpen ? <RuleList key={contents.context.role} reading={reading} phone={phone} /> : null}
      </>
    );
  };
  return (
    <div data-parts="" className={`flex flex-col ${onFold ? "px-2.5" : ""}`}>
      {rows.map((part) => <div key={`${part.id}${part.index ?? ""}`} className="flex flex-col">{row(part)}</div>)}
      {onChange && !disabled && rules.length < MOST_RULES ? <div className="flex flex-col"><AddRule phone={phone} onAdd={(rule) => onChange({ rules: [...rules, rule] })} /></div> : null}
    </div>
  );
}

/** The closed line: what goes in, in words. */
export function ContentsLine({ contents, phone, focused, onOpen }: {
  contents: StartContents;
  phone: boolean;
  /** The list was just closed from its first row, so the focus stays on this one. */
  focused: boolean;
  onOpen: () => void;
}) {
  const { t, locale } = useLocale();
  const words = summary(t, locale, contents);
  return (
    <button type="button" data-start-contents="" aria-expanded={false} autoFocus={focused} aria-haspopup={phone ? "dialog" : undefined} aria-label={`${t("nav.start.agentGets")}: ${words}`} onClick={onOpen}
      className={`flex w-full shrink-0 items-center gap-2 rounded-control px-2.5 text-left ${phone ? "min-h-11" : "min-h-8"} ${FOCUS_ROW}`}>
      <Glyph icon={Wrench} />
      <span className="min-w-0 flex-1 py-1 leading-4">{words}</span>
      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
    </button>
  );
}
