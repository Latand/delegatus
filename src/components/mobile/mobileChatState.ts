import type { TFunction } from "@/lib/i18n";
import { cloudConversationPath, isCloudConversationPath } from "@/lib/pipelines/cloudStage";
import type { Pipeline, PipelineStage } from "@/lib/pipelines/types";
import type { FileEntry } from "@/lib/types";

import { mobileRowState, statePhrase } from "./mobileBoardModel";
import { latestAttempt, stageChipState, type StageChipState } from "../pipelines/pipelineModel";

/**
 * One state, one phrase, one precedence (docs/design/mobile-v2/README.md §2
 * rule 10, §4.2).
 *
 * A conversation's state is computed HERE, once, and rendered once per surface:
 * the conversation bar's meta line, the switcher's rows, and — when lane 2
 * lands — the board's rows. The order is the design's, and it is the order the
 * operator reads it in:
 *
 *   offline > killed > waiting > stalled > limit > held > working > returned > done
 *
 * `offline` is screen-level (the runtime lost the host), so it is passed in
 * rather than read off the entry: every conversation on an offline phone shows
 * the last state received and says so. Everything below it is a projection over
 * the authorities the board already trusts — the process state, the activity,
 * the rate-limit wall, the account-switch delivery fence, the attention queue
 * and the open turn — so this module invents no lifecycle of its own.
 *
 * `killed` is the process state read together with the turn the host left
 * behind (#1487): a host that died mid-turn is killed; a host stopped after
 * its turn settled — the ordinary end of every finished stage — reads as the
 * finished conversation it is. Both take the neutral tone: an agent that has
 * stopped is an outcome, never a fault, and a message brings it back by itself
 * (operator, 2026-12-01). The word «stopped» tells the two apart.
 */
export type ChatStateKey =
  | "offline"
  | "killed"
  | "waiting"
  | "stalled"
  | "limit"
  | "held"
  | "working"
  | "returned"
  | "done";

/** The precedence, most urgent first. The one list every reader sorts by. */
export const CHAT_STATE_PRECEDENCE: readonly ChatStateKey[] = [
  "offline",
  "killed",
  "waiting",
  "stalled",
  "limit",
  "held",
  "working",
  "returned",
  "done",
];

/** Colour role of a state; the dot, the meta phrase and the row edge all take
    their tone from here, so no surface can paint a blocked wait as running
    (2026-08 audit finding 3). */
export type ChatTone = "danger" | "warning" | "success" | "accent" | "neutral";

const TONES: Record<ChatStateKey, ChatTone> = {
  offline: "neutral",
  killed: "neutral",
  stalled: "danger",
  limit: "warning",
  held: "warning",
  waiting: "warning",
  working: "success",
  returned: "accent",
  done: "neutral",
};

/** The dot's fill for a tone. `working` is the only one that pulses, and only
    on the focused surface (§5); reduced motion stills it through Tailwind. */
export const CHAT_TONE_DOT: Record<ChatTone, string> = {
  danger: "bg-danger",
  warning: "bg-warning",
  success: "bg-success",
  accent: "bg-accent",
  neutral: "bg-strong",
};

export const CHAT_TONE_TEXT: Record<ChatTone, string> = {
  danger: "text-danger",
  warning: "text-warning",
  success: "text-success",
  accent: "text-accent",
  neutral: "text-secondary",
};

export interface ChatStateOptions {
  /** The runtime lost the host: screen-level, outranks every entry signal. */
  offline?: boolean;
  nowMs?: number;
  /** A decision form of this project is open and the seat's own turn is over: what would read «done» reads «waiting». Working, limit and the rest keep their words. */
  decisionWaiting?: boolean;
  /** The seat is hosted and idle between turns with no form open: its finished turn reads «waiting», quietly. */
  seatWaiting?: boolean;
}

/**
 * The one state of a conversation: the board row's own (`mobileRowState`), so
 * the phone's bar, the switcher and the menu name a conversation the way the
 * desktop's header, tile and rail do. Only «offline» is the screen's.
 */
export function chatState(file: FileEntry, { offline = false, nowMs = Date.now(), decisionWaiting = false, seatWaiting = false }: ChatStateOptions = {}): ChatStateKey {
  if (offline) return "offline";
  return mobileRowState(file, nowMs / 1000, { decisionWaiting, seatWaiting }).key;
}

export interface ChatStateBits {
  key: ChatStateKey;
  tone: ChatTone;
  /** The full meta phrase, including the elapsed time or reset details when available. */
  phrase: string;
  /** The badge word for a row that needs the operator, or null. */
  badge: string | null;
}

/**
 * The state, its tone, its phrase and its badge — everything a surface needs
 * to render the conversation's status once. The phrase never truncates on any
 * surface: the model and the reasoning tier give way first (§3.2).
 */
export function chatStateBits(t: TFunction, file: FileEntry, options: ChatStateOptions = {}): ChatStateBits {
  const nowMs = options.nowMs ?? Date.now();
  if (options.offline) return { key: "offline", tone: TONES.offline, phrase: t("mobile2.chat.stateOffline"), badge: null };
  const now = nowMs / 1000;
  const row = mobileRowState(file, now, options);
  const { key } = row;
  const age = file.mtime > 0 ? Math.max(0, now - file.mtime) : null;
  const phrase = statePhrase(t, row, now, age);
  const quiet = key === "waiting" && row.badge === null;
  const tone = quiet ? "neutral" : TONES[key];
  const question = file.pendingQuestion || file.waitingInput || file.bridgeAsk;
  const badge = key === "waiting" && !quiet ? t(question ? "mobile2.chat.badgeQuestion" : "mobile2.chat.badgeWaiting")
    : key === "stalled" ? t("mobile2.chat.badgeStalled")
    : key === "limit" ? t("mobile2.chat.badgeLimit")
    : null;
  return { key, tone, phrase, badge };
}

/** Where a conversation sits in its pipeline, for the bar's `stage k/n` and
    the menu's first row (§4.2, P2-9). `current` is true only while the stage
    the conversation belongs to is the one the pipeline is on. */
export interface StagePosition {
  pipeline: Pipeline;
  stage: PipelineStage;
  /** 1-based position of the stage this conversation ran. */
  k: number;
  n: number;
  state: StageChipState;
  /** True only while this is the stage the pipeline's cursor sits on. */
  current: boolean;
}

/** The pipeline stage a transcript path — or a focused round deck's flow —
    belongs to, if any. A review-loop stage matches by flow id, since the board
    folds its reviewer transcript into the deck. */
export function stagePosition(pipelines: readonly Pipeline[], path: string | null, flowId: string | null = null): StagePosition | null {
  if (!path && !flowId) return null;
  for (const pipeline of pipelines) {
    if (pipeline.state === "closed") continue;
    const index = pipeline.stages.findIndex((stage) => {
      /* A cloud conversation names its own attempt, an earlier one too. */
      if (isCloudConversationPath(path)) return (pipeline.runs.find((run) => run.stageId === stage.id)?.attempts ?? []).some((entry) => cloudConversationPath(pipeline.id, stage.id, entry.n) === path);
      const attempt = latestAttempt(pipeline, stage.id);
      if (!attempt) return false;
      if (path && attempt.agentPath === path) return true;
      return Boolean(flowId && attempt.flowId === flowId);
    });
    if (index < 0) continue;
    const stage = pipeline.stages[index]!;
    return {
      pipeline,
      stage,
      k: index + 1,
      n: pipeline.stages.length,
      state: stageChipState(pipeline, stage),
      current: pipeline.state !== "completed" && pipeline.cursor?.stageId === stage.id,
    };
  }
  return null;
}
