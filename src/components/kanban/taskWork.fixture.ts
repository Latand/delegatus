import { translate, type TFunction } from "@/lib/i18n";
import type { Pipeline } from "@/lib/pipelines/types";
import type { FileEntry } from "@/lib/types";

import type { FaceWords } from "./cardFace";
import type { KanbanCard, KanbanMember } from "./kanbanModel";
import { summarizePipeline } from "./pipelineSummary";

/*
 * Records for the opened card's tests: pipelines written as the runs their
 * stages had, and conversations outside one. Minutes count back from WORK_NOW.
 */

export const WORK_NOW = new Date(2026, 11, 21, 16, 5).getTime();
export const ago = (minutes: number) => new Date(WORK_NOW - minutes * 60_000).toISOString();
const say = (locale: "en" | "uk"): TFunction => ((key: string, params?: Record<string, unknown>) => translate(locale, key as never, params as never)) as TFunction;
export const workWords = (locale: "en" | "uk" = "en"): FaceWords => ({ t: say(locale), locale, nowMs: WORK_NOW });

export interface RunSpec {
  stage: string;
  from: number | null;
  to?: number | null;
  state?: string;
  verdict?: "pass" | "fail";
  result?: string;
  /** Its run sends the work back to this stage, whose next run it activated. */
  activatedBy?: { stageId: string; attempt: number };
  over?: Record<string, unknown>;
}

export function lane(id: string, stages: string[], runs: RunSpec[], over: Partial<Pipeline> = {}): Pipeline {
  const byStage = new Map<string, unknown[]>();
  for (const run of runs) {
    const attempts = byStage.get(run.stage) ?? [];
    byStage.set(run.stage, attempts);
    const n = attempts.length + 1;
    attempts.push({
      n, state: run.state ?? (run.to == null ? "running" : "passed"), startedAt: run.from === null ? null : ago(run.from), completedAt: run.to == null ? null : ago(run.to),
      conversationId: `conversation_${id}-${run.stage}-${n}`, agentPath: `/fixture/${id}-${run.stage}-${n}.jsonl`, effectiveRole: { roleId: "builder", engine: "claude", model: "claude-opus-5-6", effort: "high", access: "read-write", promptScaffold: null },
      verdict: run.verdict ? { status: run.verdict, findings: [] } : null, report: run.result ? { result: run.result } : null,
      activatedBy: run.activatedBy ? { ...run.activatedBy, edge: "fail" } : null, ...run.over,
    });
  }
  const last = runs.at(-1);
  return {
    id, task: `Pipeline ${id}`, taskIds: ["t1"], project: "project-a", state: "running", stateDetail: null, createdAt: ago(600), closedAt: null, srcConversationId: null,
    cursor: last ? { stageId: last.stage, state: "running", input: null, activatedBy: null } : null,
    stages: stages.map((stage, index) => ({ id: stage, kind: "run", next: stages[index + 1] ?? null, onFail: null, prompt: "", effectiveRole: { roleId: "builder", engine: "claude", model: "claude-opus-5-6", effort: "high", access: "read-write", promptScaffold: null } })),
    runs: [...byStage].map(([stageId, attempts]) => ({ stageId, attempts })),
    ...over,
  } as unknown as Pipeline;
}

export interface TalkSpec { title?: string; from: number; to?: number | null; state?: KanbanMember["state"]; latest?: string; needsYou?: boolean; file?: Partial<FileEntry> }

export function member(id: string, { title = `Talk ${id}`, from, to = null, state = to === null ? "working" : "done", latest, needsYou = false, file }: TalkSpec): KanbanMember {
  return {
    key: id, state, working: state === "working", needsYou, need: null, latest: latest ?? null, stage: null,
    file: {
      path: `/fixture/${id}.jsonl`, conversationId: `conversation_${id}`, title, engine: "codex", model: "gpt-6.3-astra", project: "project-a", kind: "session",
      sessionStartedAt: ago(from), lastTurn: { startedAt: WORK_NOW - from * 60_000, endedAt: to === null ? null : WORK_NOW - to * 60_000 }, mtime: WORK_NOW / 1000, ...file,
    } as unknown as FileEntry,
  };
}

export function workCard(pipelines: Pipeline[], members: KanbanMember[] = [], over: Partial<KanbanCard> = {}): KanbanCard {
  return {
    id: "task:t1", project: "project-a", status: "assigned", title: "A task", members, folded: [], past: [], pipelines: pipelines.map((pipeline) => summarizePipeline(pipeline)),
    task: { id: "t1", text: "A task", status: "assigned", assignments: [] }, ...over,
  } as unknown as KanbanCard;
}

const TWENTY: RunSpec[] = Array.from({ length: 20 }, (_, index) => ({ stage: index % 2 ? "review" : "build", from: 600 - index * 28, to: index === 19 ? null : 600 - index * 28 - 20 }));
/** One pipeline whose Build and Review ran ten times each. */
export const longLane = () => lane("long", ["build", "review", "verify"], TWENTY);
