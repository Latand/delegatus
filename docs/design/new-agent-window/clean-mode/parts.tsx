/*
 * The pieces the three looks share: the window, the question field, the two
 * pickers, the agent's face, the rows of what goes in and the conversation
 * that takes the window over. Product components are used where they exist;
 * what is new is drawn with the product's tokens.
 */
import { Check, ChevronDown, FileText, Folder, Layers, PenLine, Plus, Wrench, X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { BranchPane } from "@/components/BranchPane";
import { ConversationRoleScope, RoleAvatar } from "@/components/brand/RoleAvatar";
import { roleNameById } from "@/components/builderCopy";
import { launchEngineLabel } from "@/components/draft/AgentLaunchControls";
import { EngineMark } from "@/components/EngineMark";
import { Z } from "@/components/layers";
import { MobileBarTitle, MobileShell } from "@/components/mobile/MobileShell";
import { MobileSheet, MobileSheetRow } from "@/components/mobile/MobileSheet";
import { useModalLayer } from "@/components/modalLayer";
import { DropMenu, type DropChoice } from "@/components/navigation/DropMenu";
import { SettingSwitch } from "@/components/ProjectSettingRow";
import { listedModels } from "@/lib/agent/models";
import { CLEAN_ROLE_IDS } from "@/lib/memory/eligibility";
import type { FrameRole } from "@/lib/roleFrames";
import { ROLE_IDS } from "@/lib/roles/types";

import { PROJECT_KEYS, rulesOf, started, t, TITLE, WORDS, type Change, type RoleRules, type Start } from "./data";

export const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";

/** What every look is handed. */
export interface LookProps {
  start: Start;
  change: Change;
  phone: boolean;
  onClose: () => void;
}

/** Roles that keep a memory and are started by hand: the seats and the roles that read no memory by rule are left out. */
const SEATS: readonly string[] = ["orchestrator", "legatus", "maintainer"];
export const ROLES = ROLE_IDS.filter((role) => !SEATS.includes(role) && !(CLEAN_ROLE_IDS as readonly string[]).includes(role)) as readonly FrameRole[];
export const nameOf = (role: FrameRole) => roleNameById(t as never, role);
/** The role that goes in: only a clean start takes one. */
export const roleOf = (start: Start) => (start.mode === "clean" ? start.role : null);

/* ---------- faces ---------- */

/** The engine as the feed draws it for an agent with no costume, at any size. */
export function EngineFace({ engine, size }: { engine: Start["engine"]; size: number }) {
  return (
    <span
      data-engine-face={engine}
      className="flex shrink-0 items-center justify-center rounded-full text-[color:var(--engine-fill-ink)]"
      style={{ width: size, height: size, backgroundColor: `var(--color-${engine})`, "--engine-mark-cut": `var(--color-${engine})` } as CSSProperties}
    >
      <span className="flex" style={{ transform: `scale(${(size * 0.58) / 24})` }}><EngineMark engine={engine} size={24} tone="inherit" /></span>
    </span>
  );
}

/** Who will answer: Delegatus in the tuxedo with our memory, the bare engine
    in a clean start, and the role's costume over the engine once a role is in. */
export function AgentFace({ start, size }: { start: Start; size: number }) {
  const role = roleOf(start);
  if (start.mode === "usual") return <RoleAvatar role="neutral" size={size} />;
  if (!role) return <EngineFace engine={start.engine} size={size} />;
  const badge = Math.round(size * 0.36);
  return (
    <span className="relative flex shrink-0" style={{ width: size, height: size }}>
      <RoleAvatar role={role} size={size} />
      <span className="absolute -bottom-0.5 -right-1 rounded-full border-2 border-raised"><EngineFace engine={start.engine} size={badge} /></span>
    </span>
  );
}

/* ---------- the window ---------- */

/** The desktop's window: `NavWindow`'s recipe with a width of its own, held by
    its top edge, so the conversation grows downwards from where the form stood. */
export function DesktopWindow({ width, flush = false, tall, onClose, children }: { width: number; flush?: boolean; tall: boolean; onClose: () => void; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  useModalLayer({ containerRef: panel, onClose });
  useEffect(() => { panel.current?.querySelector<HTMLElement>("textarea")?.focus({ preventScroll: true }); }, []);
  return createPortal(
    <div className={`fixed inset-0 ${Z.modal} flex items-start justify-center overflow-y-auto px-4 pb-4 pt-[72px]`}>
      <div aria-hidden className="fixed inset-0 bg-canvas opacity-70" onClick={onClose} />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label={t("nav.newAgent")}
        tabIndex={-1}
        data-window=""
        style={{ width, ...(tall ? { height: "min(740px, calc(100dvh - 88px))" } : { maxHeight: "calc(100dvh - 88px)" }) }}
        className={`relative flex max-w-full flex-col overflow-hidden rounded-surface border border-border bg-raised shadow-2 outline-none ${flush ? "" : "gap-3 p-4"}`}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}

/** The phone's window: the conversation screen with the product's own bar, so nothing moves when the agent starts. */
export function PhoneWindow({ start, title, action, children }: { start: Start; title: ReactNode; action?: ReactNode; children: ReactNode }) {
  return (
    <div data-window="" className="relative flex h-dvh min-w-0 flex-col overflow-hidden bg-card text-primary">
      <MobileShell screen="chat" screenId="new-agent" back menu={start.started} title={title} barAction={action} renderSheet={() => null}>
        {children}
      </MobileShell>
    </div>
  );
}

export function PhoneTitle({ start }: { start: Start }) {
  if (!start.started) return <MobileBarTitle>{t("nav.newAgent")}</MobileBarTitle>;
  return (
    <span className="flex min-w-0 items-center gap-2">
      <AgentFace start={start} size={28} />
      <MobileBarTitle meta={<Identity start={start} plain />}>{TITLE}</MobileBarTitle>
    </span>
  );
}

/** Start at the foot of the phone's screen, always in reach. */
export function PhoneFoot({ start, change }: { start: Start; change: Change }) {
  return (
    <div className="shrink-0 border-t border-border bg-card px-4 pt-2 pb-[max(8px,env(safe-area-inset-bottom))]">
      <StartButton start={start} change={change} phone />
    </div>
  );
}

export function StartButton({ start, change, phone = false }: { start: Start; change: Change; phone?: boolean }) {
  return (
    <button
      type="button"
      data-start-agent=""
      disabled={!start.text.trim()}
      onClick={() => change({ started: true, open: false, read: false })}
      className={`shrink-0 rounded-control bg-brand font-semibold text-on-brand hover:opacity-90 disabled:opacity-50 ${phone ? "h-11 w-full text-body" : "h-8 px-3.5 text-ui"} ${FOCUS}`}
    >
      {t("nav.start.send")}
    </button>
  );
}

export function IconButton({ label, onClick, phone = false, children }: { label: string; onClick: (event: React.MouseEvent<HTMLButtonElement>) => void; phone?: boolean; children: ReactNode }) {
  return (
    <button type="button" aria-label={label} title={label} onClick={onClick} className={`grid shrink-0 place-items-center rounded-control text-muted hover:bg-canvas hover:text-primary ${phone ? "h-11 w-11" : "h-7 w-7"} ${FOCUS}`}>
      {children}
    </button>
  );
}

/* ---------- the form ---------- */

export function Question({ start, change, className }: { start: Start; change: Change; className: string }) {
  return (
    <textarea
      data-start-question=""
      rows={4}
      value={start.text}
      placeholder={t("nav.start.question")}
      aria-label={t("nav.start.question")}
      onChange={(event) => change({ text: event.target.value })}
      className={`resize-none text-body leading-5 outline-none placeholder:text-muted ${className}`}
    />
  );
}
/** Whether the page is lower than `px`: a small window, or the phone with its keyboard open. */
export function useLowerThan(px: number) {
  const query = window.matchMedia(`(max-height: ${px}px)`);
  return useSyncExternalStore((tell) => { query.addEventListener("change", tell); return () => query.removeEventListener("change", tell); }, () => query.matches);
}
export const FIELD = "rounded-control border border-border bg-canvas px-3 py-2 focus:border-accent max-sm:bg-card";

/** A list that drops from the control that names the current choice; on the phone, the product's sheet. */
export function useDrop(phone: boolean) {
  const [open, setOpen] = useState<{ of: string; anchor: HTMLElement } | null>(null);
  const drop = (of: string, choices: readonly DropChoice[], onPick: (id: string) => void, label: string, width?: number, align?: "left" | "right") => (open?.of !== of ? null : phone ? (
    <PhoneSheet title={label} onClose={() => setOpen(null)}>
      {choices.map((choice) => (
        <MobileSheetRow key={choice.id} icon={choice.lead} label={choice.label} checked={choice.checked} trailing={choice.checked ? <Check className="h-[18px] w-[18px] text-accent" aria-hidden /> : null} onSelect={() => { setOpen(null); onPick(choice.id); }} />
      ))}
    </PhoneSheet>
  ) : (
    <DropMenu anchor={open.anchor} label={label} align={align} width={width ?? Math.max(220, open.anchor.offsetWidth)} of={of === "project" ? "project" : "agent"} choices={choices}
      onClose={(back) => { if (back) open.anchor.focus(); setOpen(null); }}
      onPick={(id) => { open.anchor.focus(); setOpen(null); onPick(id); }} />
  ));
  return { drop, of: open?.of ?? null, toggle: (of: string, anchor: HTMLElement) => setOpen(open?.of === of ? null : { of, anchor }) };
}

const HOME = "home";
const projectChoices = (start: Start): DropChoice[] => [
  { id: HOME, label: t("nav.start.home"), checked: !start.project },
  ...PROJECT_KEYS.map((key) => ({ id: key, label: key, checked: key === start.project })),
];
const ENGINES = ["claude", "codex"] as const;
const agentChoices = (start: Start): DropChoice[] => ENGINES.flatMap((engine) => listedModels(engine, engine === start.engine ? start.model : null).map((model) => ({
  id: `${engine}/${model.id}`, label: `${launchEngineLabel(engine)} ${model.label}`, checked: engine === start.engine && model.id === start.model, lead: <EngineMark engine={engine} size={12} />,
})));
export const modelName = (start: Start) => {
  const model = listedModels(start.engine, start.model).find((entry) => entry.id === start.model);
  return `${launchEngineLabel(start.engine)} ${model?.label ?? start.model}`;
};
export const projectName = (start: Start) => start.project || t("nav.start.home");

/** The project and the agent, as the built window has them (`labelled`), or as two bare controls in one line. `boxed`: without their names, still drawn as fields. */
export function Pickers({ start, change, phone, labelled, boxed = labelled }: { start: Start; change: Change; phone: boolean; labelled: boolean; boxed?: boolean }) {
  const { drop, of, toggle } = useDrop(phone);
  const pick = (key: "project" | "agent", label: string, value: string, lead: ReactNode) => {
    const control = (
      <button
        type="button"
        data-pick={key}
        aria-haspopup="menu"
        aria-expanded={of === key}
        aria-label={`${label}: ${value}`}
        onClick={(event) => toggle(key, event.currentTarget)}
        className={`flex min-w-0 items-center gap-2 rounded-control text-left text-ui ${boxed ? "flex-1 border border-border bg-canvas px-2.5 hover:border-strong max-sm:bg-card" : "px-2 hover:bg-canvas"} ${phone ? "min-h-11" : "min-h-8"} ${FOCUS}`}
      >
        {lead}
        <span className={`min-w-0 py-1 leading-4 [overflow-wrap:anywhere] ${boxed ? "flex-1" : ""}`}>{value}</span>
        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
      </button>
    );
    return labelled ? <div className="flex items-center gap-2 text-ui"><span className="w-14 shrink-0 text-secondary">{label}</span>{control}</div> : control;
  };
  return (
    <>
      {pick("project", t("nav.start.project"), projectName(start), <Folder className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />)}
      {pick("agent", t("nav.start.agent"), modelName(start), <EngineMark engine={start.engine} size={12} />)}
      {drop("project", projectChoices(start), (id) => change({ project: id === HOME ? "" : id }), t("nav.start.project"))}
      {drop("agent", agentChoices(start), (id) => { const [engine, model] = id.split("/") as [Start["engine"], string]; change({ engine, model }); }, t("nav.start.agent"))}
    </>
  );
}

/** The roles as a menu: the product's list with a costume before each name. */
export const roleChoices = (start: Start): DropChoice[] => [
  { id: "none", label: WORDS.noRole, checked: !start.role, lead: <EngineFace engine={start.engine} size={20} /> },
  ...ROLES.map((role) => ({ id: role, label: nameOf(role), checked: role === start.role, lead: <RoleAvatar role={role} size={20} /> })),
];
export const pickRole = (change: Change) => (id: string) => change({ role: id === "none" ? null : (id as FrameRole) });

/* ---------- what goes in ---------- */

export interface Part {
  id: "tools" | "memory" | "role" | "repo" | "rule";
  icon: ReactNode;
  label: string;
  note?: string;
  /** Goes in now. What a clean start leaves out keeps its place, struck out; the repository's part keeps its switch. */
  on: boolean;
  /** The role's rules that can be read. */
  rules?: RoleRules;
  /** Which of the person's own rules it is. */
  index?: number;
}
export const glyphOf = (Icon: typeof FileText, size: number) => <Icon style={{ width: size, height: size }} className="text-secondary" aria-hidden />;

/** What the agent receives, in one order everywhere; `size` is its icons'. */
export function partsOf(start: Start, size: number): Part[] {
  const role = roleOf(start);
  const clean = start.mode === "clean";
  return [
    { id: "tools", icon: glyphOf(Wrench, size), label: WORDS.tools, on: true },
    { id: "memory", icon: glyphOf(Layers, size), label: WORDS.memory, on: !clean },
    ...(role ? [{ id: "role" as const, icon: glyphOf(Layers, size), label: WORDS.roleMemory, on: true, rules: rulesOf(role) }] : []),
    /* The home folder holds no repository, so there is nothing to switch. */
    ...(start.project ? [{ id: "repo" as const, icon: glyphOf(FileText, size), label: WORDS.repo, note: WORDS.repoLoad[start.engine], on: !clean || start.repo }] : []),
    ...start.rules.map((rule, index) => ({ id: "rule" as const, icon: glyphOf(PenLine, size), label: rule, on: true, index })),
  ];
}

/** A part that stays out: struck through, so its colour is not the only sign. */
export const OUT = "text-secondary line-through decoration-1";

const lower = (text: string) => text.charAt(0).toLocaleLowerCase("uk") + text.slice(1);
/** What goes in, as one sentence. Look 1 shows the repository's part beside its switch and leaves it out here. */
export function summary(start: Start, withRepo = true): string {
  const parts = partsOf(start, 14).filter((part) => part.on && (withRepo || part.id !== "repo"));
  if (parts.length === 1 && !(start.project && start.repo)) return `Лише ${lower(parts[0]!.label)}`;
  const own = start.rules.length;
  const words = parts.filter(({ id }) => id !== "rule").map((part) => (part.id === "tools" ? part.label : lower(part.label)));
  return [...words, ...(own ? [lower(own === 1 ? WORDS.yourRule : t("roleMemory.total", { count: own }))] : [])].join(", ");
}

/** The way into the role's rules. Before the start it says how many can go in, after it how many went. */
export function ReadRules({ start, change, rules, phone, className = "" }: { start: Start; change: Change; rules: RoleRules; phone: boolean; className?: string }) {
  return (
    <button type="button" data-read-rules="" aria-expanded={start.read} onClick={() => change({ read: !start.read })}
      className={`shrink-0 rounded-control text-ui font-semibold text-accent hover:underline ${phone ? "min-h-11" : "min-h-7"} ${className} ${FOCUS}`}>
      {start.started ? t("roleMemory.total", { count: rules.sent }) : WORDS.upTo(rules.count)}
    </button>
  );
}

export function RepoSwitch({ start, change, phone }: { start: Start; change: Change; phone: boolean }) {
  return <SettingSwitch enabled={start.repo} size={phone ? "sheet" : "row"} aria-label={WORDS.repo} data-repo-switch="" onClick={() => change({ repo: !start.repo })} />;
}

/** The first rules of a role and how many are left; pressed, the rest would follow. */
export function RuleList({ start, rules, phone }: { start: Start; rules: RoleRules; phone: boolean }) {
  return (
    <div data-role-rules="" className="flex flex-col items-start text-ui leading-[18px] text-secondary">
      <ul className="flex list-disc flex-col gap-1 pl-4">
        {rules.first.map((rule) => <li key={rule}>{rule}</li>)}
      </ul>
      <button type="button" className={`rounded-control pl-4 font-semibold text-accent hover:underline ${phone ? "min-h-11" : "min-h-7"} ${FOCUS}`}>{WORDS.more((start.started ? rules.sent : rules.count) - rules.first.length)}</button>
    </div>
  );
}

/** A rule of the person's own: one line, added with Enter. */
export function AddRule({ start, change, phone, iconWidth, tall = false, className = "" }: { start: Start; change: Change; phone: boolean; /** The icon column of the rows above. */ iconWidth: string; /** As tall as the rows above, where they are 40 px. */ tall?: boolean; className?: string }) {
  const [writing, setWriting] = useState(false);
  if (!writing) {
    return (
      <button type="button" data-add-rule="" onClick={() => setWriting(true)} className={`flex items-center rounded-control text-ui font-semibold text-secondary hover:text-primary ${phone ? "min-h-11" : tall ? "min-h-10" : "min-h-8"} ${className || "gap-2"} ${FOCUS}`}>
        <span className={`grid shrink-0 place-items-center ${iconWidth}`}><Plus className={iconWidth === "w-3.5" ? "h-3.5 w-3.5" : "h-4 w-4"} aria-hidden /></span>
        {WORDS.addRule}
      </button>
    );
  }
  const keep = (value: string) => {
    if (value.trim()) change({ rules: [...start.rules, value.trim()] });
    setWriting(false);
  };
  return (
    <span className={`flex ${className ? "flex-1" : ""} py-1`}><input
      autoFocus
      aria-label={WORDS.ruleField}
      placeholder={WORDS.ruleField}
      onKeyDown={(event) => {
        if (event.key === "Enter") { event.preventDefault(); keep(event.currentTarget.value); }
        if (event.key === "Escape") { event.stopPropagation(); setWriting(false); }
      }}
      onBlur={(event) => keep(event.currentTarget.value)}
      className={`min-w-0 flex-1 rounded-control border border-accent bg-canvas px-2.5 text-ui outline-none placeholder:text-muted ${phone ? "h-11" : "h-8"}`}
    /></span>
  );
}

export function RemoveRule({ start, change, index, phone }: { start: Start; change: Change; index: number; phone: boolean }) {
  return (
    <IconButton label={`${WORDS.remove}: ${start.rules[index]}`} phone={phone} onClick={() => change({ rules: start.rules.filter((_, at) => at !== index) })}>
      <X className="h-3.5 w-3.5" aria-hidden />
    </IconButton>
  );
}

/* ---------- the conversation ---------- */

/** The mode and the project, in the header's quiet line; the composer names the model. */
export function Identity({ start, plain = false }: { start: Start; plain?: boolean }) {
  const words = [start.mode === "clean" ? WORDS.clean : WORDS.usual, projectName(start)];
  if (plain) return words.join(" · ");
  return <span className="min-w-0 truncate text-label text-muted">{words.join(" · ")}</span>;
}

/** The product's conversation in the window that asked the question. With no
    role its answers wear the engine's own mark, as the feed draws them today. */
export function Conversation({ start, header, phone }: { start: Start; header?: ReactNode; phone: boolean }) {
  const [file] = useState(() => started(start));
  const pane = phone
    ? <BranchPane file={file} tasks={[]} isRoot chromeInMenu onClose={() => {}} />
    : <BranchPane file={file} tasks={[]} isRoot={false} composerPrimary chrome={{ header: <div className="-mx-3 -mt-2 shrink-0 border-b border-border bg-raised px-3 py-2">{header}</div>, className: "reader conv", attributes: { tabIndex: "-1", role: "region", "aria-label": TITLE } }} />;
  const scoped = <ConversationRoleScope value={start.mode === "usual" ? "neutral" : roleOf(start)}>{pane}</ConversationRoleScope>;
  return phone ? scoped : <div className="kb na-conversation"><div className="reader-host">{scoped}</div></div>;
}

/** The header of the started window: who answers, the question, the mode. */
export function StartedHeader({ start, onClose, children }: { start: Start; onClose: () => void; children?: ReactNode }) {
  return (
    <div className="flex shrink-0 items-center gap-2.5">
      <AgentFace start={start} size={36} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-body font-semibold">{TITLE}</span>
        <Identity start={start} />
      </span>
      {children}
      <IconButton label={t("common.close")} onClick={onClose}><X className="h-4 w-4" aria-hidden /></IconButton>
    </div>
  );
}

export function PhoneSheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return createPortal(<MobileSheet name="switch" title={title} onClose={onClose}>{children}</MobileSheet>, document.querySelector("[data-window]") ?? document.body);
}
