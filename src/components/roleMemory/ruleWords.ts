import { roleNameById } from "@/components/builderCopy";
import type { Locale, MessageKey, TFunction } from "@/lib/i18n";
import { en } from "@/lib/i18n/en";
import type { PanelRule } from "@/lib/memory/rolePanel";
import type { PanelChange } from "@/lib/memory/ruleChanges";
import { isCrossProjectRoleScope, scopeKind, scopeRole } from "@/lib/memory/roleScopes";
import { isNew, isReworded, type RulesReading } from "./projectRules";

/* What the learned rules window says about a rule, a change and a time. After
   "for" the product's own roles have a declined name in the dictionary; any
   other role is named as it calls itself. */

/** A role's id, or every role together. */
export type Reader = string;
export const EVERYONE: Reader = "everyone";
export type Reach = "here" | "everywhere" | "install";
export interface Level { scope: string; reader: Reader; reach: Reach }
/** Who did something: a role's id, `curator`, `you`, or `server` for what the product did by itself. */
export type Who = string;
export type Tone = "new" | "reworded" | "doubt" | "off" | "fail";

export function levelOf(scope: string): Level {
  const kind = scopeKind(scope);
  if (kind === "project" || kind === "machine") return { scope, reader: EVERYONE, reach: kind === "project" ? "here" : "everywhere" };
  return { scope, reader: scopeRole(scope) ?? EVERYONE, reach: kind === "swarm" ? "install" : isCrossProjectRoleScope(scope) ? "everywhere" : "here" };
}

/** Rules a person wrote or decided have no role behind them. */
export const authorOf = (rule: Pick<PanelRule, "roleId" | "stageId">): Who =>
  rule.roleId ?? (rule.stageId === "operator" || rule.stageId === "decision" ? "you" : "server");
export const revisedBy = ({ by, roleId }: { by: string; roleId?: string | null }): Who => by === "operator" ? "you" : by === "curator" ? "curator" : roleId ?? "server";
export const changedBy = (change: PanelChange): Who => change.by === "operator" ? "you" : change.by === "agent"
  ? change.roleId ?? (change.stageId === "operator" || change.stageId === "decision" ? "you" : "server") : change.by;

const sentence = (words: string) => words.charAt(0).toLocaleUpperCase() + words.slice(1);
const midnight = (at: Date) => new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
const daysAgo = (iso: string) => Math.round((midnight(new Date()) - midnight(new Date(iso))) / 86_400_000);
/** The day an instant falls on, where the reader is. */
export const dayKey = (iso: string) => { const at = new Date(iso); return `${at.getFullYear()}-${at.getMonth()}-${at.getDate()}`; };
export const monthKey = (iso: string) => { const at = new Date(iso); return `${at.getFullYear()}-${at.getMonth()}`; };

export function ruleWords(t: TFunction, locale: Locale) {
  const tag = locale === "uk" ? "uk-UA" : "en-GB";
  const thisYear = (at: Date) => at.getFullYear() === new Date().getFullYear();
  const said = (iso: string, options: Intl.DateTimeFormatOptions) => { const at = new Date(iso); return at.toLocaleDateString(tag, thisYear(at) ? options : { ...options, year: "numeric" }); };
  const time = (iso: string) => new Date(iso).toLocaleTimeString(tag, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const date = (iso: string) => said(iso, { day: "numeric", month: "long" });
  /** "today", "yesterday" or "tomorrow" in the middle of a sentence, a date beyond that. */
  const when = (iso: string) => { const ago = daysAgo(iso); return ago === 0 ? t("rulesWindow.today") : ago === 1 ? t("rulesWindow.yesterday") : ago === -1 ? t("rulesWindow.tomorrow") : date(iso); };
  const roleName = (id: string) => roleNameById(t, id);
  /** The role as it stands after "for": "the Builder", "Білдера". */
  const ofRole = (id: string) => { const key = `rulesWindow.role.${id}`; return key in en && id !== "other" ? t(key as MessageKey) : t("rulesWindow.role.other", { role: roleName(id) }); };
  const readerName = (reader: Reader) => reader === EVERYONE ? t("rulesWindow.shared") : roleName(reader);
  const reachName = (reach: Reach) => t(`rulesWindow.reach.${reach}`);
  const whoName = (who: Who) => who === "you" ? t("rulesWindow.you") : who === "curator" ? t("rulesWindow.curator") : who === "server" ? "Delegatus" : roleName(who);
  const levelName = (level: Level) => `${readerName(level.reader)}, ${reachName(level.reach)}`;
  /** "for the Builder", "shared by all": what follows the name of who changed a rule. */
  const forWhom = ({ reader, reach }: Level) => reader === EVERYONE ? t(reach === "here" ? "rulesWindow.for.all" : "rulesWindow.for.allEverywhere")
    : t(reach === "here" ? "rulesWindow.for.role" : reach === "everywhere" ? "rulesWindow.for.roleEverywhere" : "rulesWindow.for.public", { role: ofRole(reader) });
  /** Said after a verb: "changed by the curator", "changed by you". */
  const by = (key: "added" | "changed", who: Who) => who === "you" || who === "curator" ? t(`rulesWindow.${key}.${who}`) : t(`rulesWindow.${key}.role`, { role: whoName(who) });
  /** An older rule never reads as a younger one: a longer unit starts where it can say two. */
  const age = (iso: string) => {
    const days = daysAgo(iso);
    if (days <= 0) return t("rulesWindow.today");
    if (days < 7) return t("rulesWindow.age.days", { count: days });
    if (days < 46) return t("rulesWindow.age.weeks", { count: Math.round(days / 7) });
    if (days < 548) return t("rulesWindow.age.months", { count: Math.round(days / 30.4) });
    return t("rulesWindow.age.years", { count: Math.round(days / 365) });
  };
  const reason = (rule: { state: string; reason?: string | null }) => t(rule.state === "merged" || rule.reason === "duplicate" ? "rulesWindow.reason.merged" : `rulesWindow.reason.${rule.reason ?? "stale"}` as MessageKey);
  /** What is doubtful about a rule; `last` adds when agents were last misled. */
  const doubt = (mark: NonNullable<PanelRule["mark"]>, which = mark.reasons[0], last?: string) => which !== "misled" ? t("rulesWindow.doubt.private")
    : t(last ? "rulesWindow.doubt.misled.last" : "rulesWindow.doubt.misled", { count: mark.misled ?? 1, ...(last ? { when: when(last) } : {}) });
  return {
    t, locale, time, date, when, readerName, reachName, whoName, levelName, by, reason, doubt, sentence,
    shortDate: (iso: string) => said(iso, { day: "numeric", month: "short" }),
    month: (iso: string) => sentence(said(iso, { month: "long" })),
    /** What rules added in one month have in common: "In use since November". */
    sinceMonth: (iso: string, acting: boolean) => t(acting ? "rulesWindow.month.inUse" : "rulesWindow.month.added", { month: date(iso).replace(/^\d+\s*/u, "") }),
    /** "Today", "Yesterday", or the weekday with its date. */
    day: (iso: string) => { const ago = daysAgo(iso); return ago === 0 || ago === 1 ? sentence(when(iso)) : `${sentence(new Date(iso).toLocaleDateString(tag, { weekday: "long" }))}, ${date(iso)}`; },
    forWhom: (level: Level) => sentence(forWhom(level)),
    /** The change's verb with the reader the rule is for. */
    did: (change: PanelChange, who: Who) => {
      const level = levelOf(change.scope), verb = t(`rulesWindow.did.${who === "you" ? "you." : ""}${change.did}`);
      if (who === level.reader && level.reach === "here") return `${verb} ${t("rulesWindow.for.itself")}`;
      return `${verb}${level.reader === EVERYONE ? ", " : " "}${forWhom(level)}`;
    },
    /** The one thing a row says about a rule: a state with its dot and who caused it, or only its age. */
    state: (rule: PanelRule, since: string, acting: boolean): { tone: Tone | null; words: string; more?: string } => {
      if (rule.mark) return { tone: "doubt", words: doubt(rule.mark), ...(acting ? { more: t("rulesWindow.doubt.row") } : {}) };
      if (isNew(rule, since)) return { tone: "new", words: t("rulesWindow.state.new", { when: when(rule.createdAt) }), more: by("added", authorOf(rule)) };
      if (isReworded(rule, since)) return { tone: "reworded", words: t("rulesWindow.state.reworded", { when: when(rule.worded!.at) }), ...(rule.worded!.by ? { more: by("changed", revisedBy({ ...rule.worded, by: rule.worded!.by })) } : {}) };
      return { tone: null, words: t(acting ? "rulesWindow.state.inUse" : "rulesWindow.state.added", { age: age(rule.createdAt) }) };
    },
    /** Who the rule came from, when, and after what. */
    origin: (rule: PanelRule) => {
      const after = rule.decisionAuthor ? t(`rulesWindow.origin.${rule.decisionAuthor}`) : rule.stageId === "decision" ? t("rulesWindow.origin.decision") : rule.operatorCorrection ? t("rulesWindow.origin.correction")
        : rule.importSource || rule.stageId === "import" ? t("rulesWindow.origin.import") : rule.fixRound ? t("rulesWindow.origin.fix") : null;
      const who = authorOf(rule);
      return [...(who === "server" ? [] : [whoName(who)]), date(rule.createdAt), ...(after ? [after] : [])].join(", ");
    },
    applied: (used: { count: number; at: string } | undefined) => used ? t("rulesWindow.applied", { when: when(used.at), count: used.count }) : t("rulesWindow.applied.never"),
    /** When the curator reads the rules next, as the end of a sentence; empty while that is not known. */
    nextRun: ({ nextAt, running }: RulesReading["curation"]) => running ? t("rulesWindow.next.running") : !nextAt ? null : Date.parse(nextAt) <= Date.now() + 60_000 ? t("rulesWindow.next.soon") : t("rulesWindow.next.at", { when: when(nextAt), time: time(nextAt) }),
  };
}
export type RuleWords = ReturnType<typeof ruleWords>;

/** The words of `next` against `before`, in order: kept, added or taken out. */
export function wordDiff(before: string, next: string): { kind: "same" | "in" | "out"; words: string }[] {
  /* A full stop is a word of its own, so a sentence that grew does not repeat its last word. */
  const split = (text: string) => text.match(/\s+|[.,;:]+(?=\s|$)|(?:[^\s.,;:]|[.,;:](?!\s|$))+/gu) ?? [];
  const a = split(before), b = split(next);
  const table = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
  const out: { kind: "same" | "in" | "out"; words: string }[] = [];
  const push = (kind: "same" | "in" | "out", word: string) => { const last = out.at(-1); if (last?.kind === kind) last.words += word; else out.push({ kind, words: word }); };
  for (let i = 0, j = 0; i < a.length || j < b.length;) {
    if (i < a.length && j < b.length && a[i] === b[j]) { push("same", a[i++]!); j++; }
    else if (i < a.length && (j >= b.length || table[i + 1]![j]! >= table[i]![j + 1]!)) push("out", a[i++]!);
    else push("in", b[j++]!);
  }
  /* Between two changes a lone space or mark is no reason to stop marking: the change reads as one. */
  const joined: typeof out = [];
  let taken = "", put = "";
  const flush = () => { if (taken) joined.push({ kind: "out", words: taken }); if (put) joined.push({ kind: "in", words: put }); taken = put = ""; };
  out.forEach((part, index) => {
    if (part.kind === "out") taken += part.words;
    else if (part.kind === "in") put += part.words;
    else if ((taken || put) && index < out.length - 1 && !/[\p{L}\p{N}]{3}/u.test(part.words)) { taken += part.words; put += part.words; }
    else { flush(); joined.push(part); }
  });
  flush();
  return joined;
}
