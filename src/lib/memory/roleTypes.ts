import type { StaticFindingClass } from "@/lib/privacy/staticDetectors";

export type RulePrivacyHint = StaticFindingClass | "email_address";

/* Role memory (docs/design/role-memory.md, §3.1 as built): stage agents leave
   abstract lessons when they report, and the next agent of the same role,
   project or machine starts with them. Everything here lives in Delegatus's
   own state and nowhere else. */

/** Longest a rules-window read waits for turns of a busy event loop. The
 * window itself gives up after 60 seconds, so a refusal still reaches it. */
export const ROLE_READ_WAIT_MS = 45_000;

/** Scope target in code points; unseen lessons can overflow until curation. */
export const ROLE_MEMORY_BOUND = 15_000;
export const CURATION_NEW_LESSONS = 10;
export const CURATION_INTERVAL_MS = 6 * 60 * 60_000;
/** A scheduled curator may use its read continuations throughout this turn. */
export const CURATION_TURN_LIMIT_MS = 60 * 60_000;
export const RULE_MAX_CHARS = 300;
export const WHY_MAX_CHARS = 160;
export const PROBLEM_MAX_CHARS = 300;
export const PROBLEM_EVIDENCE_MAX_CHARS = 1000;
/** A rule shorter than this names nothing a later agent can act on. */
export const RULE_MIN_CHARS = 20;
export const MAX_LESSONS_PER_ATTEMPT = 1;
/** Ordinary scope-history entries kept per scope; curator pass entries are kept apart. */
export const ROLE_MEMORY_HISTORY_LIMIT = 10_000;

/** A lesson's text as it is stored: trimmed, each run of spacing one space. */
export function lessonText(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

/** The length every lesson limit counts: code points of the stored text, so
    the MCP schema and the store admit exactly the same input. */
export function lessonTextLength(value: string): number {
  return [...lessonText(value)].length;
}

export type ScopeKind = "role" | "swarm" | "project" | "machine";

export type RuleState = "active" | "merged" | "archived";
export type CuratorReason = "task-specific" | "stale" | "in-code" | "in-instructions" | "no-reader" | "contradicted" | "duplicate" | "problem";
export type RuleLeftReason = CuratorReason | "budget" | "deleted" | "rewritten" | "undone";

export interface RuleRevision {
  by: "agent" | "curator" | "operator";
  at: string;
  source?: RuleSource;
  revertedTo?: string;
}

export type RuleRevisionView = Pick<RuleRevision, "by" | "at" | "revertedTo"> & { roleId?: string | null; fixRound?: boolean };

export interface RewriteInput {
  id: string;
  rule: string;
  why: string;
}

export interface StageRuleSource {
  /** Task provenance for a correction written before a closing request exists. */
  taskId?: string;
  origin?: "stage";
  project: string;
  pipelineId: string;
  stageId: string;
  attempt: number;
  /** The role of the stage that wrote the rule; null for a stage with no preset. */
  roleId: string | null;
  /** The attempt was activated by a fail edge: a fix round. */
  fixRound: boolean;
  conversationId: string;
}

export interface SeatRuleSource {
  origin: "seat";
  project: string;
  roleId: "orchestrator" | "legatus";
  fixRound: false;
  conversationId: string;
}

export interface ImportRuleSource {
  origin: "import";
  project: string;
  roleId: string | null;
  fixRound: false;
  candidate: string;
  occurrences: import("./importTypes").ImportOccurrence[];
  engine: "claude" | "codex";
  sha256: string;
  importId: string;
}
/** Server-attributed role conversation outside a pipeline, including scheduled roles. */
export interface ConversationRuleSource {
  origin: "conversation";
  project: string;
  roleId: string;
  fixRound: false;
  conversationId: string;
}
/** The operator's own root conversation, in Delegatus mode: project and machine only. */
export interface OperatorRuleSource {
  origin: "operator";
  project: string;
  roleId: null;
  fixRound: false;
  conversationId: string;
}
export type DecisionAuthor = "typed" | "voice" | "clicked";

export type DecisionRuleSource = {
  origin: "decision";
  project: string;
  author: DecisionAuthor;
  roleId: null;
  fixRound: false;
} & ({ reviewId: string; messageRef?: never } | { messageRef: string; reviewId?: never });

export type RuleSource = StageRuleSource | SeatRuleSource | ImportRuleSource | OperatorRuleSource | ConversationRuleSource | DecisionRuleSource;

/** One time a rule left the injected text, as it was then. Appended, never
    rewritten or removed, so a later restore, curation or re-archive leaves
    a closed week's report unchanged (memory-source-switch.md §6.5). */
export interface RuleDeparture {
  at: string;
  reason: RuleLeftReason;
  /** A curator had read the rule when it left. */
  curated: boolean;
}

export interface RoleMemoryRule {
  /** Original operator decisions incorporated through one or more merges. */
  acceptedDecisionIds?: string[];
  /** Number of mergedFrom entries whose inherited decision IDs were recovered. */
  decisionAncestrySize?: number;
  /** This rule includes a lesson prompted by an operator correction. */
  operatorCorrection?: true;
  /** Latest correction requiring review. Older rows used changedAt. */
  correctionAt?: string;
  kind: "rule";
  id: string;
  scope: string;
  rule: string;
  why: string;
  state: RuleState;
  /** Why a rule left the injected text, including the curator's disposition. */
  reason?: RuleLeftReason;
  mergedInto?: string;
  /** When this rule was merged; split descendants ignore merges added afterward. */
  mergedAt?: string;
  /** Evidence retained when restoring a lesson that arrived as a correction duplicate. */
  originalCorrectionMerge?: { into: string; at: string };
  hints: RulePrivacyHint[];
  source: RuleSource;
  createdAt: string;
  changedAt: string;
  /** Every archive of this rule, oldest first; absent on rules that never left
      and on departures recorded before the log existed. */
  departures?: RuleDeparture[];
  /** Review of this exact archived version during the one-time sweep. */
  sweepReviewedAt?: string;
  versionOf?: string;
  /** Digest of the displaced wording, used for exact citation receipt lookups. */
  snapshotHash?: string;
  versions?: string[];
  /** How many of the first `versions` are texts that another install held under
      this id. They displaced nothing here. */
  importedVersions?: number;
  revisedBy?: RuleRevision;
  /** Provenance of the current wording; metadata-only moves never change it. */
  wordingRevision?: RuleRevision;
  curatedAt?: string;
  keptByOperatorAt?: string;
  note?: string;
  where?: string;
  against?: string;
  mergedFrom?: string[];
  movedFrom?: string;
  splitFrom?: string;
  /** Forward lineage lets import undo follow splits without scanning history. */
  splitChildren?: string[];
  /** Requests from the split source after this point belong only to its first part. */
  splitAt?: string;
  /** A curator transfer retained with the reversible archive. */
  problem?: ProblemInput;
  problemEpisode?: string;
  problemDeliveredAt?: string;
  /** The curator's last decision on a mark of this rule (ruleMarks.ts). */
  check?: RuleCheck;
  /** Since when a wording that may hold private data waits for the curator. A
      later edit keeps it: only the curator's decision (`check`) ends the wait. */
  privateSince?: string;
}

/** Names the wording a rule has now by the text it displaced last, which no
 * later edit shares, even one of the same instant. Empty for the first one. */
export const wordingId = (rule: Pick<RoleMemoryRule, "versions" | "importedVersions">) =>
  (rule.versions?.length ?? 0) > (rule.importedVersions ?? 0) ? rule.versions!.at(-1)! : "";
/** Whether a wording that may hold private data, or an earlier one that did, still waits for the curator. */
export const waitsForCheck = (rule: RoleMemoryRule) => !!rule.privateSince || rule.hints.length > 0 && rule.check?.wording !== wordingId(rule);

/** What can happen to a rule, in the order a run tells it. */
export const CHANGE_KINDS = ["joined", "reworded", "moved", "split", "added", "restored", "removed", "kept"] as const;
export type StoredChangeKind = (typeof CHANGE_KINDS)[number];

export type CheckDecision = "keep" | "reword" | "remove";
export interface RuleCheck {
  at: string;
  /** The time of the last report in front of the curator, empty when it saw none.
      A later one is a new mark. */
  through: string;
  /** The requests that gave the reports of exactly that time. Another report of
      the same millisecond was not in front of the curator. */
  reports?: string[];
  pass: string;
  /** The wording the decision answered for, as `wordingId` names it. A rule
      worded anew since then has not been looked at. */
  wording?: string;
  decision: CheckDecision;
  /** One line. */
  why: string;
}
/** What a curator pass was shown of one rule's mark. */
export interface CheckSeen {
  /** The wording that was read (`wordingId`). */
  wording: string;
  /** Since when the wording waited. */
  private?: string;
  /** Open reports, the time of the last one, and the requests that gave the reports of that time. */
  misled?: number;
  through?: string;
  reports?: string[];
}
/** Why a rule in use is worth a check. The curator settles it, never a person. */
export interface RuleMark {
  reasons: ("private" | "misled")[];
  at: string;
  /** Reports since the last decision. */
  misled?: number;
}

export interface ProblemInput {
  statement: string;
  evidence: string;
}

export interface ScopeHistoryEntry {
  revision: number;
  /** Revision counters are local to a scope until project succession joins them. */
  revisionScope?: string;
  at: string;
  /** Who changed the scope: a stage agent's lesson, the operator in the rules
      window, a curator, the join of a scope stored under a project key that
      moved, or an install transfer that brought rules from another install. */
  by: "agent" | "operator" | "succession" | "curator" | "transfer";
  pass?: string;
  counts?: CuratorPassView["counts"];
  before?: string[];
  /** `same` marks a rule the call left exactly as it was: it was read and
      nothing else, so it stands in the way of no undo. */
  prior?: { id: string; version: string | null; same?: true; fields: Omit<RoleMemoryRule, "rule" | "why" | "hints"> }[];
  created?: string[];
  /** A curator call: the reason it gave for each rule of this scope, the marked
      rules it left as they are, and whether only their order changed. A call
      that did two things to one rule names in `did` which one a reason is for. */
  notes?: { id: string; note: string; did?: StoredChangeKind }[];
  kept?: string[];
  reordered?: true;
  revertedAt?: string;
  undoSkipped?: string[];
  added: string[];
  /** Agent merges record whether the incoming lesson carried a correction. */
  merged: { from: string; into: string; operatorCorrection?: boolean }[];
  archived: string[];
  restored?: string[];
  rewritten?: { id: string; version: string }[];
  moved?: { id: string; from: string; to: string }[];
  split?: { id: string; parts: string[] }[];
}

export interface RoleMemoryScopeRow {
  /** Written in the same transaction as the partition and its undo receipt. */
  curationCheckpoint?: { pass: string; revision: number; archiveRound: number; at: string };
  kind: "scope";
  scope: string;
  revision: number;
  /** Current revision counter namespace; succession starts a fresh joined namespace. */
  revisionScope?: string;
  /** Never-curated ids first, then curated low to high. Only curated ids can
      leave for budget; the first segment awaits curation. */
  active: string[];
  /** The newest entries, still held in the scope row. A scope written before
      history rows existed holds its whole history here. */
  history: ScopeHistoryEntry[];
  /** The entries before `history`, one stored row each in the history
      collection under this token, in sequence order. `count` rows are stored
      below sequence `next`; `ordinary` of them carry no curator pass. */
  historyRows?: { token: string; next: number; count: number; ordinary: number };
  /** Tokens whose rows this scope took back into `history`, and when. The
      record commits with the scope row that holds those entries again, and
      the drain removes rows only for a token recorded here. */
  historyDropped?: { token: string; at: string }[];
  curatedAt?: string;
  /** Raised only by a completed project import with a seat room trigger. */
  fourScopeTarget?: 24000;
}

/** One stage attempt that was asked for a lesson, and what it left. */
export interface LessonRequestRow {
  kind: "request";
  pipelineId: string;
  /** The board task at request time; older requests count their pipeline. */
  taskId?: string;
  stageId: string;
  attempt: number;
  project: string;
  roleId: string | null;
  conversationId: string;
  at: string;
  ruleIds: string[];
  /** The one line an agent gave when it left no lesson. */
  none: string | null;
  /** Self-reported use, validated against this attempt's delivery ledger. */
  applied?: string[];
  misled?: string[];
  /** When the agent gave them; `at` is when it was asked. */
  usageAt?: string;
  rewrote?: string;
  problem?: ProblemInput;
  problemDeliveredAt?: string;
}

export type RoleMemoryRow = RoleMemoryRule | RoleMemoryScopeRow | LessonRequestRow;

export interface LessonInput {
  scope: Exclude<ScopeKind, "swarm">;
  /** With scope role: the role the rule is for, when it is not the writer's own. */
  role?: string;
  rule: string;
  why: string;
}

/** What the window and the card read: no conversation ids leave the server. */
export interface RuleView {
  operatorAccepted?: true;
  operatorCorrection?: true;
  id: string;
  rule: string;
  why: string;
  state: RuleState;
  reason?: RuleLeftReason;
  mergedInto?: string;
  hints: RulePrivacyHint[];
  /** Distinct tasks behind the current rule's lineage; absent on older APIs. */
  tasks?: number;
  roleId: string | null;
  fixRound: boolean;
  stageId: string;
  decisionAuthor?: DecisionAuthor;
  importSource?: Pick<ImportRuleSource, "candidate" | "occurrences" | "engine" | "sha256" | "importId">;
  /** Left within the last day, as the server read it. */
  fresh: boolean;
  createdAt: string;
  changedAt: string;
  revisedBy?: RuleRevisionView;
  curatedAt?: string;
  /** Derived from scope history; optional for older API answers. */
  awaitingCuration?: boolean;
  keptByOperatorAt?: string;
  note?: string;
  where?: string;
  against?: string;
  mergedFrom?: string[];
  movedFrom?: string;
  splitFrom?: string;
  check?: Pick<RuleCheck, "at" | "decision" | "why">;
  versions?: { id: string; rule: string; why: string; hints: RulePrivacyHint[]; createdAt: string; decisionAuthor?: DecisionAuthor; revisedBy?: RuleRevisionView;
    /** When an import brought this text, which was in force on another install and never on this one. */
    imported?: { at: string } }[];
}

export interface ScopeView {
  /** Only the curator projection needs this progress marker. */
  curationCheckpoint?: RoleMemoryScopeRow["curationCheckpoint"];
  scope: string;
  kind: ScopeKind;
  roleId: string | null;
  revision: number;
  chars: number;
  bound: number;
  addedToday: number;
  active: RuleView[];
  /** Rules that left the injected text, newest first: merged and archived. */
  left: RuleView[];
}

export interface RoleMemoryProjectView {
  project: string;
  /** False while the installation's kill switch (`LLV_ROLE_MEMORY=off`) is set, or while the
      installation chose the engines' own memory (memory-source-switch.md §3.1). */
  enabled: boolean;
  /** Present when the Settings row's engines position stops the rules while the kill switch is unset. */
  pausedBy?: "memorySource";
  scopes: ScopeView[];
  curation?: { lastAt: string | null; nextAt: string | null; newLessons: number; passes: CuratorPassView[] };
}

export interface StageLessonView {
  pipelineId: string;
  stageId: string;
  attempt: number;
  rules: { id: string; rule: string; scope: ScopeKind; roleId: string | null }[];
  rewrote?: string;
  none: string | null;
}

export interface CuratorPassView {
  id: string;
  state: "claimed" | "launching" | "running" | "partial" | "succeeded" | "failed";
  claimedAt: string;
  endedAt: string | null;
  failure: string | null;
  counts: { calls: number; changed: number; rewritten: number; merged: number; moved: number; split: number; archived: number; restored: number };
  revertedAt?: string;
  skipped?: string[];
}
