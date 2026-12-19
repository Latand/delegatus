/**
 * How far a task's due date may keep moving. Pure and client-safe, so the
 * writer, the MCP schema and the seat's wake name the same two bounds.
 *
 * A move is a later date for a task that has slipped before. `dueHistory.slips`
 * counts the ones made after the date passed. Once a task has slipped twice, an
 * agent's later date counts as well when it is written before the date passes,
 * so the bounds cannot be walked around a minute early. Only agents are bound;
 * the operator's dashboard moves any date.
 */

/** From this move on, a move has to name the step it buys. */
export const TASK_DUE_STEP_MOVE = 3;
/** From this move on, the date no longer moves: the task is finished or closed. */
export const TASK_DUE_LIMIT_MOVE = 5;

export const TASK_DUE_STEP_ACTIONS = ["launch", "merge", "close"] as const;
export type TaskDueStepAction = (typeof TASK_DUE_STEP_ACTIONS)[number];

/** The concrete step a late move commits to: a lane that was launched, a pull
    request or lane about to merge, or the intent to close the task. */
export interface TaskDueStep {
  action: TaskDueStepAction;
  pipelineId?: string;
  /** `#123`, `owner/repo#123` or the pull request's URL. */
  pr?: string;
}

const PIPELINE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const PULL_REQUEST = /^(?:#?[1-9]\d{0,9}|[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}#[1-9]\d{0,9}|https:\/\/github\.com\/[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}\/pull\/[1-9]\d{0,9})$/;

export const TASK_DUE_STEP_FORMS = 'dueStep: { action: "launch", pipelineId } | { action: "merge", pr } | { action: "merge", pipelineId } | { action: "close" }';

/** Reads a caller's `dueStep`, saying what is wrong with one that is not concrete. */
export function readDueStep(value: unknown): { ok: true; step: TaskDueStep } | { ok: false; error: string } {
  const refuse = (why: string) => ({ ok: false as const, error: `${why}; send ${TASK_DUE_STEP_FORMS}` });
  if (!value || typeof value !== "object" || Array.isArray(value)) return refuse("dueStep must be an object");
  const raw = value as Record<string, unknown>;
  const action = TASK_DUE_STEP_ACTIONS.find(candidate => candidate === raw.action);
  if (!action) return refuse("dueStep.action must be launch, merge or close");
  const pipelineId = typeof raw.pipelineId === "string" ? raw.pipelineId.trim() : raw.pipelineId;
  const pr = typeof raw.pr === "number" ? `#${raw.pr}` : typeof raw.pr === "string" ? raw.pr.trim() : raw.pr;
  if (pipelineId !== undefined && (typeof pipelineId !== "string" || !PIPELINE_ID.test(pipelineId))) return refuse("dueStep.pipelineId must be a pipeline id");
  if (pr !== undefined && (typeof pr !== "string" || !PULL_REQUEST.test(pr))) return refuse("dueStep.pr must be a pull request number, owner/repo#number or its URL");
  if (action === "launch" && !pipelineId) return refuse("a launch step needs the launched pipelineId");
  if (action === "merge" && !pr && !pipelineId) return refuse("a merge step needs the pr or the pipelineId that will merge");
  return { ok: true, step: { action, ...(pipelineId ? { pipelineId } : {}), ...(pr ? { pr } : {}) } };
}
