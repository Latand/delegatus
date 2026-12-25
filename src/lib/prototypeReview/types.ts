import type { PrototypeCriticPass } from "./criticGate";
import type { OwnerDestinationDetail } from "@/lib/externalRelay/ownerDestination";

/** Client-safe contract shared by the task card, review and orchestrator pane. */
export interface PrototypeFrameInput {
  path: string;
  originalPath?: string;
  caption: string;
  width?: number;
  lang?: "en" | "uk";
}
export interface PrototypeVideoInput { path: string; caption: string }
export interface PrototypeVariantInput {
  number: number;
  name: string;
  description: string;
  frames?: PrototypeFrameInput[];
  videos?: PrototypeVideoInput[];
}
export interface PrototypeQuestion {
  id: string;
  text: string;
  options: Array<{ label: string; recommended?: boolean }>;
  multiple?: boolean;
  other?: boolean;
  /** False: the question has no "Already decided" row and takes no skipped answer.
      Only a form without a task carries it (a task round is replicated). */
  skippable?: boolean;
  /** Server-built GitHub actions; the agent publication schema rejects these. */
  links?: Array<{ label: string; href: string }>;
}
export interface PrototypeAnswer {
  questionId: string; options: number[]; other?: true; customText?: string;
  /** This question is already decided or no longer relevant; options is [].
      The decision's own skipped takes recommendations for the whole form. */
  skipped?: true;
}
export interface PublishPrototypeInput {
  clientRequestId: string;
  taskId?: string;
  title: string;
  /** Immediate files only: variant-N or vN, width, en/uk, caption. */
  dir?: string;
  variants?: PrototypeVariantInput[];
  questions?: PrototypeQuestion[];
  /** Only a person answers this round, and only a person ends its wait
      (docs/design/urgent-and-nonurgent-tasks.md §2.2). Task rounds only. */
  operatorOnly?: boolean;
}
export interface PrototypeMedia {
  id: string;
  mime: "image/png" | "image/jpeg" | "image/webp" | "image/gif" | "video/mp4" | "video/webm";
  bytes: number;
}
export interface PrototypeFrame {
  image: PrototypeMedia;
  original?: PrototypeMedia;
  caption: string;
  width?: number;
  lang?: "en" | "uk";
}
export interface PrototypeVariant {
  number: number;
  name: string;
  description: string;
  frames: PrototypeFrame[];
  videos: Array<{ media: PrototypeMedia; caption: string }>;
}
export type PrototypeDeliveryState = "pending" | "sent" | "acknowledged" | "failed" | "uncertain" | "no-orchestrator";
/** What the review says of a saved decision's message, derived on a local
    read: saved and not yet handed to the seat, on its way, delivered, waiting
    for the project to have an orchestrator, or failing long enough to ask for
    the operator's attention. Never crosses to another installation. */
export type PrototypeDeliveryPhase = "retired" | "saved" | "delivering" | "delivered" | "waiting-seat" | "attention";
export interface PrototypeDecision {
  /** Telegram owner's words after NFC and Markdown escape normalization. */
  originalReply?: string;
  recommendedWithReservation?: true;
  answers?: PrototypeAnswer[];
  skipped?: true;
  rejected?: true;
  chosen: number[];
  comment: string;
  at: string;
  /** The person who decided; the background delivery sends in their name. Local only. */
  decidedBy?: { kind: "operator" } | { kind: "member"; memberId: string } | { kind: "agent"; conversationId: string } | { kind: "legatus"; conversationId: string; ruleId?: string; ruleHash?: string; via?: "deadline" };
  /** Bound to the local report preview and the operator policy in force at approval. */
  reportOperatorProof?: true;
  issueReportApproval?: import("@/lib/issueReports/policy").LegatusReportApproval;
  /** Verified relay owner, local only; revalidated against the same member before dispatch. */
  telegramUserId?: string;
  /** Local proof recorded only after the native-association authorization gate. */
  nativeAssociationApproval?: "owner-session" | "paired-owner";
  /** 1 for the first decision of a round; a changed decision raises it and gets a message key of its own. */
  revision?: number;
  /** Persisted before dispatch; retries always carry this key and recipient. */
  delivery: {
    state: PrototypeDeliveryState;
    clientMessageId: string;
    conversationId: string | null;
    text: string;
    operationId?: string;
    /** Written before the message is first handed to the send path: from then on a change goes as an amendment. */
    dispatchedAt?: string;
    /** Failed or unconfirmed attempts, including admitted ones the journal later showed failed, and when that run began. Cleared when the message lands or the operator retries. */
    failures?: number;
    failingSince?: string;
    attempts?: number;
    startedAt?: string;
    exhaustedAt?: string;
    /** Local retirement of an obsolete callback; the original receipt keeps its outcome. */
    settlement?: { at: string; reason: "target-pipeline-closed" | "target-stage-closed" | "delivery-expired" };
    /** Local evidence that the saved answer was carried out through another path. */
    acknowledgement?: { at: string; by: import("@/lib/attention/dismissalTypes").DismissedBy; evidence: string };
    /** Local proof that this exact answer reached the current seat in a wake.
        The original operationId remains available with its original outcome. */
    wakeReceipt?: { conversationId: string; seatEpoch: number; itemVersion: string; accountedThrough: string };
    /** Fenced predecessors retained when a saved answer follows seat succession. */
    predecessors?: Array<{ conversationId: string; operationId: string }>;
  };
}
/** What ended the wait of an `operatorOnly` round. Written in the same task
    write as its cause and never removed, so a released wait cannot re-arm. */
export interface PrototypeRelease {
  at: string;
  cause: "decision" | "operator-withdrawal" | "operator-urgency";
}
export interface PrototypeReviewRound {
  id: string;
  title: string;
  /** Local operator association evidence; never supplied by publication input. */
  nativeAssociation?: import("@/lib/attention/nativeCaller").NativeAdmissionEvidence;
  /** Null for a round the project's orchestrator published without a task
      (docs/design/operator-decision-forms.md §2.2). */
  taskId: string | null;
  project: string;
  createdAt: string;
  source: { conversationId: string | null; pipelineId?: string; stageId?: string; attempt?: number };
  /** Stable publication key and argument digest survive source-file removal. */
  publicationKey: string;
  inputDigest: string;
  critic?: PrototypeCriticPass;
  variants: PrototypeVariant[];
  questions?: PrototypeQuestion[];
  decision?: PrototypeDecision;
  priorDelegatedReport?: { at: string; revision: number };
  /** Local: only a person answers, withdraws or outranks this round. */
  operatorOnly?: true;
  /** Local: the person's act that ended the wait. */
  release?: PrototypeRelease;
  mediaRemovedAt?: string;
  /** Local Telegram receipt. Reasons are codes, never provider descriptions. */
  telegramPost?: PrototypeTelegramPost;
  /** Historical local advisory poll outcomes, retained for existing rounds. */
  telegramPolls?: { key: string; questions: PrototypeTelegramPoll[] };
}
export interface PrototypeTelegramPoll {
  questionId: string;
  state: "pending" | "sent" | "failed" | "uncertain" | "text-only";
  messageId?: number;
  /** Bounded codes only, never Telegram descriptions or identities. */
  reason?: string;
}
export interface PrototypeTelegramPost {
  state: "pending" | "sent" | "failed" | "uncertain";
  key: string;
  /** Previous bot receipt to reconcile after a resend changes the round key. */
  reconcileClientRequestId?: string;
  at: string;
  reason?: string;
  /** The selection's privacy-safe subreason when reason is no_target. */
  destinationDetail?: OwnerDestinationDetail;
  /** Fixed diagnostic for a thrown failure. */
  reasonDetail?: string;
  /** Identifies a wake-eligible failure occurrence across same-key retries. */
  failureId?: string;
  /** The seat wake that carried this failure occurrence to the project seat. */
  seatNotified?: { at: string; conversationId: string; seatEpoch: number | null };
}
export interface PrototypeMediaView extends PrototypeMedia { available: boolean; url: string | null }
export interface PrototypeRoundView extends Omit<PrototypeReviewRound, "publicationKey" | "inputDigest" | "critic" | "nativeAssociation" | "priorDelegatedReport" | "decision" | "variants"> {
  /** Enables revocation in the existing Decisions column; contains no kernel proof. */
  nativeAssociationState?: "pending" | "approved" | "refused";
  variants: Array<Omit<PrototypeVariant, "frames" | "videos"> & {
    frames: Array<Omit<PrototypeFrame, "image" | "original"> & { image: PrototypeMediaView; original?: PrototypeMediaView }>;
    videos: Array<{ media: PrototypeMediaView; caption: string }>;
  }>;
  decision?: Omit<PrototypeDecision, "delivery" | "decidedBy" | "telegramUserId" | "nativeAssociationApproval" | "issueReportApproval" | "reportOperatorProof" | "revision"> & { delivery: { state: PrototypeDeliveryState; retryable: boolean; phase?: PrototypeDeliveryPhase; settlement?: PrototypeDecision["delivery"]["settlement"]; acknowledgement?: PrototypeDecision["delivery"]["acknowledgement"] };
    /** Who decided, on a local read only; the replica never carries it. */
    author?: PrototypeDecisionAuthor };
}
/** `decidedBy` reduced to what the column draws: a person, Legatus, or the project's seat. */
export type PrototypeDecisionAuthor = "operator" | "legatus" | "seat";
/** A form's answer timer as the operator sees it (build plan, slice 5). A
    form that qualifies and has no deadline yet carries no timer at all. */
export type FormTimerView = {
  state: "running" | "cancelled";
  /** The deadline. While cancelled it is the deadline at the moment of the cancel. */
  at: string;
  /** Time left when cancelled; restore re-arms now plus this. */
  remainingMs?: number;
  /** Total the operator added with «+30 min». */
  extendedMs: number;
  /** Legatus's reason for this deadline, in its own words. */
  basis: string;
  /** What Legatus takes at the deadline: each question's recommended option. */
  takes: Array<{ questionId: string; label: string }>;
} | { state: "operator-only" };
/** A read's round. Superseded rounds name the later decided round that retired
    them; the mark is derived on read and never crosses to another installation. */
export interface PrototypeRoundRead extends PrototypeRoundView {
  /** Local author kind. Linked metadata and old replicas may omit it. */
  decision?: NonNullable<PrototypeRoundView["decision"]> & { decidedBy?: { kind: NonNullable<PrototypeDecision["decidedBy"]>["kind"] } };
  supersededBy?: string;
  hidden?: { at: string; by: import("@/lib/attention/dismissalTypes").DismissedBy };
}
export interface PrototypeReviewRead {
  /** Null for the seat's own rounds, read without a task. */
  taskId: string | null;
  rounds: PrototypeRoundRead[];
  waitingReviewId: string | null;
  /** Replicated metadata has no local media and cannot be decided here. */
  unavailable?: "another-installation";
  summary?: PrototypeReviewSummary;
  historyTruncated?: true;
}
export interface PrototypeReviewReplica { summary: PrototypeReviewSummary; rounds: PrototypeRoundView[]; historyTruncated?: true }
export interface PrototypeReviewSummary {
  /** The task runs on another installation, which answers its rounds: its
      waiting round is no form here (the decisions read leaves it out too). */
  elsewhere?: true;
  /** Local attention obligations, including older decided rounds. */
  undelivered?: Array<{ reviewId: string; title: string; at: string }>;
  asks?: "questions";
  /** Local reads only: the waiting round still holds the task for a person. */
  operatorOnly?: true;
  waitingDismissal?: { at: string; by: import("@/lib/attention/dismissalTypes").DismissedBy };
  latestReviewId: string;
  waitingReviewId: string | null;
  title: string;
  rounds: number;
  createdAt: string;
  decision?: { answered?: true; rejected?: true; chosen: Array<{ number: number; name: string }>; comment: string; at: string; delivery: PrototypeDeliveryState; phase?: PrototypeDeliveryPhase };
}
export interface PrototypeReviewNotice {
  source?: PrototypeReviewRound["source"];
  asks?: "questions";
  /** The round is decided and its message keeps failing to reach the seat. */
  undelivered?: true;
  id: string;
  project: string;
  /** Null for a question the orchestrator asked without a task. */
  taskId: string | null;
  reviewId: string;
  /** The task's first line: the card the jump lands on. */
  title: string;
  /** The waiting round's own title, shown second. */
  roundTitle?: string;
  createdAt: string;
  /** The waiting form's timer for counts and order; absent: no deadline set yet. */
  timer?: { state: "running" | "cancelled"; at: string } | { state: "operator-only" };
  /** The UI focuses this task and opens this round in its review surface; a
      seat's own question opens in the seat's «Рішення» column. */
  target: { kind: "prototype-review"; taskId: string; reviewId: string } | { kind: "seat-decision"; project: string; reviewId: string };
}
/** One open decision of a project, as the «Рішення» column draws it: a seat
    round or a task's waiting round, with the task it waits on. */
export interface OperatorDecisionView extends PrototypeRoundRead {
  taskTitle?: string;
  /** Waiting forms only. */
  timer?: FormTimerView;
}
export interface OperatorDecisionsRead {
  project: string;
  decisions: OperatorDecisionView[];
  secretRequests?: import("@/lib/secretRequests/view").SecretRequestView[];
  /** The one round a read asked for by id, open or answered: the record the
      seat's feed draws where it asked. Null when the project holds no such round. */
  round?: OperatorDecisionView | null;
}
export interface DecidePrototypeInput { reviewId: string; chosen: number[]; comment: string; answers?: PrototypeAnswer[]; skip?: true; reject?: true;
  originalReply?: string; recommendedWithReservation?: true }
